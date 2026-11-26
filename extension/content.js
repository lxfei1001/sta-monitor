// 内容脚本：在领星页面上执行界面自动化（选店铺→导入商品→创建→抓取编码）
// 设计原则：每一步先尝试全自动，失败则降级为「页面浮动条提示用户手动操作」，检测到完成自动继续
(() => {
  if (window.__LX_STA_HELPER__) return;
  window.__LX_STA_HELPER__ = true;

  const CFG = window.LX_CONFIG || {
    warehouses: [], threshold: 3,
    extraCodePattern: "\\b[A-Z]{4}\\b",
    staUrl: "https://erp.lingxing.com/erp/msupply/AddSendToAmazon",
    jitterMs: { beforeProbe: [3000, 15000], beforeClick: [1000, 5000], pollConfirm: [1200, 2600], beforeNext: [800, 3000] }
  };

  let running = false;
  let stopRequested = false;
  let userAction = null; // {type:'ok'|'create'|'stop'} 由浮动条按钮设置

  function report(step, status, detail) {
    try { chrome.runtime.sendMessage({ type: "PROGRESS", step, status, detail }); } catch (e) {}
  }
  // 调试日志环形缓冲：每次探测把完整 trace 返回给后台，写入监控日志
  const dbgRing = [];
  function dbg(line) {
    const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
    dbgRing.push(stamped);
    if (dbgRing.length > 300) dbgRing.shift();
    console.log("[好仓监控]", line);
    barLog(line);
    try { chrome.runtime.sendMessage({ type: "DEBUG", line }); } catch (e) {}
  }

  // ---------- 页面浮动条 ----------
  let bar = null, barText = null, barBtns = null;
  // 紧凑浮动条：已停用（侧边栏替代），保留函数避免调用点报错
  const BAR_ENABLED = false;
  function ensureBar() {
    if (!BAR_ENABLED) return;
    if (bar && document.body.contains(bar)) return;
    bar = document.createElement("div");
    bar.id = "__lx_sta_bar__";
    bar.style.cssText = "position:fixed;top:10px;right:10px;z-index:2147483647;width:270px;"
      + "background:rgba(17,24,39,.92);color:#f9fafb;border-radius:10px;overflow:hidden;"
      + "box-shadow:0 4px 16px rgba(0,0,0,.3);font-family:system-ui,sans-serif;font-size:12px;";
    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:center;gap:6px;padding:7px 10px;";
    const dot = document.createElement("span");
    dot.id = "__lx_bar_dot__";
    dot.style.cssText = "width:8px;height:8px;border-radius:50%;background:#3b82f6;flex-shrink:0;";
    barText = document.createElement("div");
    barText.style.cssText = "flex:1;line-height:1.4;min-width:0;";
    const minBtn = document.createElement("span");
    minBtn.textContent = "—";
    minBtn.title = "收起/展开日志";
    minBtn.style.cssText = "cursor:pointer;color:#9ca3af;padding:0 4px;flex-shrink:0;";
    minBtn.onclick = () => {
      const body = document.getElementById("__lx_bar_body__");
      if (body) body.style.display = body.style.display === "none" ? "block" : "none";
    };
    const stopBtn = document.createElement("span");
    stopBtn.textContent = "停止";
    stopBtn.title = "停止监控";
    stopBtn.style.cssText = "cursor:pointer;color:#f87171;padding:0 4px;flex-shrink:0;font-weight:600;";
    stopBtn.onclick = () => { stopRequested = true; userAction = { type: "stop" }; };
    head.appendChild(dot); head.appendChild(barText); head.appendChild(minBtn); head.appendChild(stopBtn);
    const logBody = document.createElement("div");
    logBody.id = "__lx_bar_body__";
    logBody.style.cssText = "max-height:120px;overflow-y:auto;padding:4px 10px 8px;"
      + "font-family:ui-monospace,monospace;font-size:10.5px;line-height:1.5;color:#d1d5db;";
    bar.appendChild(head); bar.appendChild(logBody);
    document.documentElement.appendChild(bar);
  }
  function barLog(line) {
    ensureBar();
    const body = document.getElementById("__lx_bar_body__");
    if (!body) return;
    const el = document.createElement("div");
    el.textContent = line;
    body.appendChild(el);
    while (body.children.length > 40) body.removeChild(body.firstChild);
    body.scrollTop = body.scrollHeight;
  }
  function setBarStatus(text, color) {
    ensureBar();
    if (!barText) return;
    barText.textContent = text;
    document.getElementById("__lx_bar_dot__").style.background = color || "#3b82f6";
  }
  function setBar(text, showStop = true) {
    setBarStatus("【好仓监控】" + text, showStop ? "#3b82f6" : "#22c55e");
  }
  function setBarWithButtons(text, buttons) {
    setBarStatus("【好仓监控】" + text, "#f59e0b");
    // 兼容旧接口：按钮行为转由日志区顶部按钮 + 弹窗停止完成
    buttons.forEach(b => { if (b.type === "stop") userAction = { type: "stop" }; });
  }
  function removeBar() { if (bar) bar.remove(); bar = null; }

  // ---------- 工具函数 ----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // 拟人化随机停顿：风控不只盯「多久轮询一次」，动作节奏每次完全一致同样可疑。
  // 每次点击前在 [lo, hi] 毫秒内随机等一下，并把实际停顿写进 trace 便于复盘。
  // range 取自 config.js 的 jitterMs，缺失时用 fallback。
  function jitter(range, label) {
    const r = Array.isArray(range) ? range : [];
    const lo = Number(r[0]) || 0;
    const hi = Number(r[1]) || lo;
    const ms = Math.round(lo + Math.random() * Math.max(0, hi - lo));
    if (label) dbg(`${label}：随机停顿 ${(ms / 1000).toFixed(1)}s（拟人节奏）`);
    return sleep(ms);
  }
  const J = key => (CFG.jitterMs && CFG.jitterMs[key]) || null;

  async function waitUserAction(timeoutMs) {
    const t0 = Date.now();
    while (!userAction && Date.now() - t0 < timeoutMs) await sleep(500);
    const a = userAction; userAction = null;
    return a || { type: "timeout" };
  }

  function visibleText(el) {
    try {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (e) { return false; }
  }

  // 在全页面找包含指定文本的可点击元素（按钮/链接/span）
  function findClickable(texts, root = document) {
    const sel = "button, a, .ant-btn, [role=button], span, div";
    const els = root.querySelectorAll(sel);
    for (const el of els) {
      if (!visibleText(el)) continue;
      const t = (el.textContent || "").trim();
      if (!t || t.length > 20) continue;
      for (const want of texts) {
        if (t === want || (t.includes(want) && t.length <= want.length + 4)) {
          // 取最内层可点击元素
          let target = el;
          while (target.children.length === 1 && target.children[0].tagName === "SPAN") target = target.children[0];
          return target;
        }
      }
    }
    return null;
  }

  // 轮询等待某文本出现在页面上
  async function waitForText(pattern, timeoutMs, pollMs = 800) {
    const re = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (stopRequested) return { found: false, stopped: true };
      if (userAction && userAction.type === "stop") { userAction = null; return { found: false, stopped: true }; }
      const m = (document.body.innerText || "").match(re);
      if (m) return { found: true };
      await sleep(pollMs);
    }
    return { found: false };
  }

  function b64ToUint8(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  // ---------- 第1步：选择店铺（带校验：没真正选上绝不放行） ----------
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  // 找「店铺」label 元素（精确定位：文本就是「店铺」或「店铺*」）
  function findShopLabel() {
    return [...document.querySelectorAll("label, span, div, dt")].find(el => {
      if (!visibleText(el)) return false;
      const t = (el.textContent || "").trim();
      return /^店铺\*?$/.test(t);
    });
  }

  // 找「店铺」输入框：按 placeholder 或相邻 label 文本定位
  function findShopInput() {
    const inputs = [...document.querySelectorAll("input")].filter(visibleText);
    for (const inp of inputs) {
      if (/店铺/.test(inp.placeholder || "")) return inp;
      let p = inp.closest(".ant-form-item, .el-form-item, [class*=form-item], .ant-row, .el-row, div");
      for (let i = 0; i < 4 && p; i++) {
        const lab = p.querySelector("label, .ant-form-item-label, [class*=label], [class*=label]");
        if (lab && /店铺/.test(lab.textContent || "")) return inp;
        p = p.parentElement;
      }
    }
    // 兜底：店铺 label 同行的 input
    const lab = findShopLabel();
    if (lab) {
      let row = lab.parentElement;
      for (let i = 0; i < 4 && row; i++) {
        const inp = row.querySelector("input");
        if (inp && visibleText(inp)) return inp;
        row = row.parentElement;
      }
    }
    return null;
  }

  // 店铺控件区域（自定义下拉组件，值显示在 span/div 里而非 input）
  function findShopControl() {
    const lab = findShopLabel();
    if (!lab) return null;
    let row = lab.parentElement;
    for (let i = 0; i < 5 && row; i++) {
      const t = (row.textContent || "").replace(/\s+/g, "");
      if (t.includes("店铺") && t.length > 3 && t.length < 150) {
        const ctrl = row.querySelector("[class*=select], [class*=picker], [class*=cascader], [class*=combobox], [class*=dropdown]");
        if (ctrl && visibleText(ctrl)) return ctrl;
      }
      row = row.parentElement;
    }
    return null;
  }

  // 读取店铺当前选中值：先读 input.value，读不到再解析控件显示文本
  function shopSelectedValue(shopRe) {
    const inp = findShopInput();
    if (inp && (inp.value || "").trim()) return inp.value.trim();
    // 文本路径：在店铺 label 所在行找匹配的显示文本
    const lab = findShopLabel();
    if (!lab) return null;
    let row = lab.parentElement;
    for (let i = 0; i < 5 && row; i++) {
      const rowText = (row.textContent || "").replace(/\s+/g, "");
      if (rowText.length > 3 && rowText.length < 200 && rowText.includes("店铺")) {
        const cands = [...row.querySelectorAll("span, div, em, b, p")]
          .map(e => (e.textContent || "").trim())
          .filter(t => t && t.length >= 2 && t.length <= 40 && !/^店铺\*?$/.test(t) && !/^(名称|备注|分仓方式|发货地址|自动)/.test(t));
        if (shopRe) {
          const hit = cands.find(t => shopRe.test(t));
          if (hit) return hit;
        } else if (cands.length) {
          return cands.sort((a, b) => b.length - a.length)[0];
        }
      }
      row = row.parentElement;
    }
    return null;
  }

  // 在全页面浮层里找匹配 shopKey 的下拉选项并点击
  function pickAnyDropdownItem(shopRe) {
    const els = document.querySelectorAll("li, span, div, p, td, [class*=option], [class*=item]");
    for (const el of els) {
      if (!visibleText(el)) continue;
      if (el.querySelector("input")) continue;          // 跳过容器
      const t = (el.textContent || "").trim();
      if (!t || t.length > 40) continue;                 // 选项文本不会太长
      if (!shopRe.test(t)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 10) continue;
      // 点击最内层匹配节点
      let target = el;
      while (target.children.length === 1) target = target.children[0];
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      target.click();
      return t;
    }
    return null;
  }

  // 原生 <select> 下拉：直接找含目标店铺的 option
  function findShopSelect(shopRe) {
    for (const s of document.querySelectorAll("select")) {
      for (const o of s.options) {
        if (shopRe.test(o.text || "")) return { select: s, option: o };
      }
    }
    return null;
  }

  // 自动选店铺失败时收集控件信息（随调试日志带回，用于精准修复）
  function collectShopDiag() {
    dbg("---- 店铺控件诊断开始 ----");
    let n = 0;
    document.querySelectorAll("input").forEach(inp => {
      if (n > 12) return;
      const r = inp.getBoundingClientRect();
      if (r.width === 0) return;
      n++;
      dbg(`DIAG input type=${inp.type} ph="${(inp.placeholder || "").slice(0, 20)}" class="${(inp.className || "").slice(0, 60)}" value="${(inp.value || "").slice(0, 30)}"`);
    });
    document.querySelectorAll("select").forEach((s, i) => {
      if (i > 6) return;
      const opts = [...s.options].slice(0, 5).map(o => o.text).join("|");
      dbg(`DIAG select#${i} 选项数=${s.options.length} [${opts}]`);
    });
    dbg("---- 店铺控件诊断结束 ----");
  }

  async function selectShop(shopKey) {
    report("选择店铺", "doing", shopKey);
    const shopRe = new RegExp(escapeRe(shopKey), "i");

    // 已选中则直接放行（含自定义组件显示文本检测）
    const cur = shopSelectedValue(shopRe);
    if (cur && shopRe.test(cur)) {
      report("选择店铺", "ok", "已选中：" + cur);
      return true;
    }

    // 方式1：原生 <select> 下拉
    const ns = findShopSelect(shopRe);
    if (ns) {
      dbg("命中原生 select 下拉");
      ns.select.value = ns.option.value;
      ns.select.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(1200);
      report("选择店铺", "ok", "自动选中（原生下拉）：" + ns.option.text);
      return true;
    }

    // 方式1.5：点击型自定义下拉（无输入框，值显示在组件文本里）——点击展开再选项
    const ctrl = findShopControl();
    if (ctrl) {
      dbg("找到店铺自定义下拉控件，点击展开");
      try {
        ctrl.scrollIntoView({ block: "center" });
        ctrl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        ctrl.click();
        let picked = null;
        for (let t = 0; t < 5 && !picked; t++) {
          await sleep(1000);
          picked = pickAnyDropdownItem(shopRe);
        }
        dbg("自定义下拉匹配: " + (picked || "未命中"));
        if (picked) {
          await sleep(1200);
          report("选择店铺", "ok", "自动选中（自定义下拉）：" + picked);
          return true;
        }
        pressEscape();
      } catch (e) { dbg("自定义下拉选择异常: " + e.message); }
    }

    // 方式2：搜索型输入框 → 点开 → 输入关键字 → 轮询点击下拉选项
    const inp = findShopInput();
    if (inp) {
      dbg("找到店铺输入框，尝试自动搜索选择");
      try {
        inp.scrollIntoView({ block: "center" });
        inp.focus();
        inp.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        inp.click();
        await sleep(800);
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(inp, "");
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(400);
        setter.call(inp, shopKey);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
        // 轮询等下拉选项出现并点击（最长约6秒）
        let picked = null;
        for (let t = 0; t < 6 && !picked; t++) {
          await sleep(1000);
          picked = pickAnyDropdownItem(shopRe);
        }
        dbg("下拉匹配结果: " + (picked || "未命中"));
        if (!picked) {
          // 试回车触发搜索/选中
          inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
          await sleep(1200);
          picked = pickAnyDropdownItem(shopRe);
          dbg("回车后匹配: " + (picked || "仍未命中"));
        }
        if (picked) {
          await sleep(1200);
          report("选择店铺", "ok", "自动选中：" + picked);
          return true;
        }
        const v = shopSelectedValue(shopRe);
        if (v && shopRe.test(v)) {
          report("选择店铺", "ok", "自动选中：" + v);
          return true;
        }
        pressEscape();
      } catch (e) { dbg("自动选店铺异常: " + e.message); }
    } else {
      dbg("未定位到店铺输入框");
    }

    // 自动失败：收集诊断信息后转手动兜底
    collectShopDiag();
    setBar(`请在页面选择店铺「${shopKey}」（自动选择未成功），选好后我自动检测`, true);
    report("选择店铺", "user", "等待手动选择店铺（自动检测输入框）");
    const t0 = Date.now();
    while (Date.now() - t0 < 300000) {
      if (stopRequested) return { stopped: true };
      if (userAction && userAction.type === "stop") { userAction = null; return { stopped: true }; }
      const v = shopSelectedValue(shopRe);
      if (v && shopRe.test(v)) {
        setBar("店铺已选：" + v, false);
        report("选择店铺", "ok", "检测到已选：" + v);
        await sleep(600);
        return true;
      }
      await sleep(1000);
    }
    return { stopped: true };
  }

  function pressEscape() {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true }));
  }

  // ---------- 第2步：导入商品（导入前强制校验店铺已选） ----------
  async function importProducts(fileB64, fileName, shopKey) {
    // 前置校验：店铺没选好绝不开导入（否则上传请求缺 sid 会报错）
    const re = new RegExp(escapeRe(shopKey), "i");
    let v = shopSelectedValue(re);
    if (!v || !re.test(v)) {
      report("导入商品", "warn", "店铺未选好，先回到选店铺环节");
      const r = await selectShop(shopKey);
      if (r && r.stopped) return { stopped: true };
      v = shopSelectedValue(re);
      if (!v || !re.test(v)) {
        setBar("店铺仍未选好，流程停止。请重跑并先完成店铺选择", false);
        return { stopped: true };
      }
    }
    dbg("导入前校验通过，店铺=" + v);
    report("导入商品", "doing", fileName);
    const before = document.body.innerText.length;
    let btn = findClickable(["导入商品", "导入"]);
    if (!btn) { await sleep(2000); btn = findClickable(["导入商品", "导入"]); }
    if (!btn) {
      setBarWithButtons("未找到「导入商品」按钮，请手动点击导入商品并选择文件，完成后自动继续",
        [{ label: "我已导入完成", type: "ok", color: "#16a34a" }]);
      report("导入商品", "user", "等待手动导入");
      const a1 = await waitUserAction(300000);
      if (a1.type === "stop") return { stopped: true };
      return { manual: true };
    }
    btn.click();
    dbg("已点击导入商品按钮");
    await sleep(1200);

    // 找到「导入商品」对话框容器——只在它内部找上传框，避免误触页面其他上传控件
    let dlg = null;
    let fileInput = null;
    for (let round = 0; round < 3 && !fileInput; round++) {
      await sleep(1200);
      dlg = findImportDialog();
      if (dlg) {
        fileInput = dlg.querySelector('input[type=file]');
        if (!fileInput) {
          // 对话框内没有 input，点一下「导入文件」按钮激活
          const upBtn = [...dlg.querySelectorAll("button, a, span, div")].find(el => {
            const t = (el.textContent || "").trim();
            return visibleText(el) && /^导入文件$/.test(t);
          });
          if (upBtn) { upBtn.click(); dbg("已点击对话框内「导入文件」按钮"); }
          await sleep(1500);
          fileInput = dlg.querySelector('input[type=file]');
        }
        dbg(`对话框内 input[type=file]: ${fileInput ? "找到" : "无"}`);
      } else {
        dbg("未定位到导入商品对话框容器");
      }
    }
    if (fileInput) {
      setBar("正在自动填入文件 " + fileName + " …", false);
      try {
        const bytes = b64ToUint8(fileB64);
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], fileName, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        dbg("已通过 DataTransfer 填入文件");
      } catch (e) {
        dbg("DataTransfer 填文件失败: " + e.message);
        // 降级：高亮输入框让用户手动选
        fileInput.style.outline = "3px solid #f59e0b";
        setBarWithButtons("自动填入失败，请点击页面中高亮的文件框手动选择 " + fileName,
          [{ label: "我已选好文件", type: "ok", color: "#16a34a" }]);
        report("导入商品", "user", "等待手动选择文件");
        const a2 = await waitUserAction(300000);
        if (a2.type === "stop") return { stopped: true };
      }
    } else {
      // 找不到对话框内的上传框：不再借用页面其他 input（上次 sid 报错的教训），直接转手动
      setBarWithButtons("未在导入弹窗内找到上传控件，请手动点「导入文件」选择 " + fileName + "，完成后自动继续",
        [{ label: "我已选择文件", type: "ok", color: "#16a34a" }]);
      report("导入商品", "user", "等待手动选择文件");
      const a3 = await waitUserAction(300000);
      if (a3.type === "stop") return { stopped: true };
    }

    // 点击确认按钮（确定/上传/导入/下一步），直到对话框关闭
    for (let i = 0; i < 3; i++) {
      await sleep(1200);
      const confirmBtn = findClickable(["确定", "上 传", "上传", "导 入", "导入", "下一步", "确认"]);
      if (confirmBtn) { confirmBtn.click(); dbg("点击确认按钮 x" + (i + 1)); await sleep(1500); }
      // 对话框关闭（或页面出现成功提示）则跳出
      const txt = document.body.innerText || "";
      if (/导入成功|成功导入|解析成功/.test(txt)) { dbg("检测到导入成功提示"); break; }
    }
    // 等待商品列表出现（页面文本量明显增长作为信号）
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      if ((document.body.innerText || "").length > before + 100) break;
      await sleep(1000);
    }
    report("导入商品", "ok", "导入流程已执行");
    return true;
  }

  // 定位「导入商品」对话框容器
  function findImportDialog() {
    const modals = document.querySelectorAll(".ant-modal, [class*=modal], [class*=dialog], [class*=popup], [class*=drawer]");
    for (const m of modals) {
      if (!visibleText(m)) continue;
      const t = m.textContent || "";
      if (/导入文件|下载导入模板/.test(t) && t.length < 5000) return m;
    }
    return null;
  }


  // ---------- 第3步：创建（生成入库配置） ----------
  // 实测流程：点「创建」→ 可能弹「自动提交装箱数据」确认框 → 点「确认」→ 进入步骤③显示入库配置
  // 注意：只到这一步为止，绝不点击「申报货件并提交配送服务」（那才是真正发货）
  async function createSta() {
    report("创建STA", "doing", "点击「创建」生成入库配置");
    const b = [...document.querySelectorAll("button")].find(x =>
      (x.textContent || "").trim() === "创建" && x.getBoundingClientRect().width > 0);
    if (b) {
      b.click();
      dbg("已点击创建");
    } else {
      setBarWithButtons("未找到「创建」按钮，请手动点击后自动继续",
        [{ label: "我已点击", type: "ok", color: "#16a34a" }]);
      report("创建STA", "user", "等待手动点击创建");
      const a0 = await waitUserAction(180000);
      if (a0.type === "stop") return { stopped: true };
    }
    // 处理中间确认弹窗（如「自动提交装箱数据」），最长约20秒
    for (let t = 0; t < 12; t++) {
      await sleep(1600);
      if (stopRequested) return { stopped: true };
      if (/入库配置选项/.test(document.body.innerText || "")) break;
      const confirmBtn = [...document.querySelectorAll("button")].find(x =>
        (x.textContent || "").trim() === "确认" && x.getBoundingClientRect().width > 0);
      if (confirmBtn) {
        confirmBtn.click();
        dbg("已点击中间确认弹窗（自动提交装箱数据）");
        report("创建STA", "ok", "已确认装箱弹窗，等待亚马逊返回仓库分配…");
        break;
      }
    }
    return true;
  }

  // ---------- 第4步：提取物流中心编码（步骤③页面） ----------
  // 只统计「当前选中方案」实际分配给货件的仓码。
  // 旧版把「入库配置选项」之后的整页文本全扫一遍，会把备选方案卡片、地址、说明文字里
  // 出现的好仓码（如「西部GEU2」）也算成本轮命中，命中数虚高，阈值 2 时会在只有
  // 1 个真实好仓的情况下提前停止。
  //
  // 实测（2026-11）第③步是渐进渲染的：先出「生成入库配置选项中 xx%」→ 再出方案卡片
  // （.placement-option-item-container，选中的带 is-selected）→ 几秒后才出货件明细卡片。
  // 所以来源分三级，谁先到且可靠就用谁：
  //   shipment    货件明细渲染完整（物流中心编码 + 配送地址）
  //   option-card 明细还没出齐，用「选中方案卡片」上的仓码清单（它就是当前方案的全部分仓）
  //   page-fallback 两者都读不到才整页兜底——可能混入备选方案仓码，后台不会据此判达标
  const SPECIAL_CODES = ["IUSJ", "IUSQ", "IUSP"];   // 无数字的 4 字母仓码
  const CODE_TOKEN = "[A-Z]{2,4}\\d|IUS[JQP]";

  // 「地区+仓码」成对解析：方案卡片上每个仓都带地区前缀（西部SCK4东部TEB9中部FTW1…）→ { 仓码: 地区 }
  // 不能用 \b 收尾：页面文本去掉空白后「中部FTW1」会和下一行「1个货件」粘成
  // 「中部FTW11」，\b 会失效导致地区标签丢失。只要后面不再跟大写字母即可。
  function parseRegionCodes(t) {
    const regionOf = {};
    const re = new RegExp("(东部|南部|西部|中部|北部)(" + CODE_TOKEN + ")(?![A-Z])", "g");
    let m;
    while ((m = re.exec(t)) !== null) {
      if (!regionOf[m[2]]) regionOf[m[2]] = m[1];
    }
    return regionOf;
  }

  // 货件明细里的仓码：「配送地址」前缀固定是 CODE-数字（CLT2-10240 / MCC1-3300），
  // 「物流中心编码」字段后也紧跟一个独立 CODE。两处都读并取并集——
  // 旧版只要地址里读到一个就不再读字段，门牌号不足 3 位的货件（XXX1-99 Main St）会被漏掉。
  function readShipmentCodes(t) {
    const found = new Set();
    let m;
    const addrRe = new RegExp("\\b(" + CODE_TOKEN + ")-\\d{3,}\\b", "g");
    while ((m = addrRe.exec(t)) !== null) found.add(m[1]);
    const labRe = new RegExp("物流中心编码[^A-Z]{0,12}(" + CODE_TOKEN + ")\\b", "g");
    while ((m = labRe.exec(t)) !== null) found.add(m[1]);
    return [...found];
  }

  const squashed = el => ((el && el.innerText) || "").replace(/\s+/g, "");

  // 当前选中的方案卡片。类名万一被领星改掉，再退一步按「placement-option + selected/active」找
  function selectedOptionCard() {
    try {
      const sel = document.querySelector(".placement-option-item-container.is-selected");
      if (sel) return sel;
      return [...document.querySelectorAll("[class*=placement-option][class*=selected], [class*=placement-option][class*=active], [aria-selected=true], [aria-checked=true]")]
        .find(visibleText) || null;
    } catch (e) { return null; }
  }
  function otherOptionCards() {
    try {
      return [...document.querySelectorAll(".placement-option-item-container:not(.is-selected)")].filter(visibleText);
    } catch (e) { return []; }
  }

  function scanCodes() {
    const full = (document.body.innerText || "").replace(/\s+/g, "");
    const idx = full.indexOf("入库配置选项");
    // 只扫入库配置之后的文本：向导标题「创建STA」+步骤序号会被拼成 STA1 之类的假编码
    const t = idx >= 0 ? full.slice(idx) : "";
    const none = source => ({ codes: [], details: [], source, otherCodes: [] });
    if (!t) return none("empty");
    // 加载中一律视为没结果，继续等：半截页面不能拿来判定
    // （「生成入库配置选项中 20%」：t 是从「入库配置选项」起切的，看不到前面的「生成」，所以要在 full 上判断）
    if (/入库配置选项中\d{0,3}%/.test(full)) return none("loading");

    // ① 货件明细：渲染了几个「物流中心编码」块，和选中卡片声明的「N个货件」对得上才算出齐
    const detailCodes = readShipmentCodes(t);
    const detailCount = (t.match(/物流中心编码/g) || []).length;
    // ② 选中方案卡片
    const cardText = squashed(selectedOptionCard());
    const cardCodes = Object.keys(parseRegionCodes(cardText));
    const declared = (cardText.match(/(\d+)个货件/) || [])[1];

    const detailsReady = detailCodes.length > 0 && (!declared || detailCount >= Number(declared));
    let codes, source;
    if (detailsReady) { codes = detailCodes; source = "shipment"; }
    else if (cardCodes.length) { codes = cardCodes; source = "option-card"; }
    else if (detailCodes.length) { codes = detailCodes; source = "shipment"; }
    else {
      // ③ 兜底：只用于对照与留痕，不作为达标依据（见后台 runProbeCycle）
      codes = [...pageCodes(t)]; source = "page-fallback";
    }

    // 地区标签只认「东/南/西/中/北部」，别再把「物流中心编码FTW1」抓成 region=编码
    const regionOf = parseRegionCodes(t);
    const details = codes.map(c => ({ region: regionOf[c] || "", code: c }));

    // 页面上其它方案里的仓码：只写进日志供人核对，绝不参与判定。
    // 优先读未选中的方案卡片（准确）；页面结构对不上时退回整页文本里出现过的其它仓码
    const altCodes = [...new Set(otherOptionCards().reduce((acc, c) => acc.concat(Object.keys(parseRegionCodes(squashed(c)))), []))];
    const otherCodes = (altCodes.length ? altCodes : [...pageCodes(t)]).filter(c => !codes.includes(c));
    return { codes, details, source, otherCodes };
  }

  // 整页文本里出现过的仓码（\b 版；「ABQ21个货件」这类粘连会漏，所以只用于日志对照）
  function pageCodes(t) {
    const pageSet = new Set();
    (t.match(/\b[A-Z]{2,4}\d\b/g) || []).forEach(c => pageSet.add(c));
    SPECIAL_CODES.forEach(c => { if (t.includes(c)) pageSet.add(c); });
    return pageSet;
  }

  async function extractCodes(nudge) {
    report("提取物流中心编码", "doing", "等待亚马逊返回仓库分配（最长90秒）…");
    let codes = [], details = [], source = "empty", otherCodes = [];
    const t0 = Date.now();
    let nudged = false;
    let fallbackSince = 0;   // 第一次只读到兜底结果的时刻：再多等一会，看明细/卡片会不会渲染出来
    while (Date.now() - t0 < 90000) {
      if (stopRequested) return { stopped: true };
      const r = scanCodes();
      if (r.codes.length) {
        // 兜底结果不可靠：最多再等 30 秒，争取换成「货件明细 / 选中卡片」这种可靠来源
        if (r.source === "page-fallback" && !fallbackSince) fallbackSince = Date.now();
        if (r.source !== "page-fallback" || Date.now() - fallbackSince > 30000) {
          codes = r.codes; details = r.details; source = r.source; otherCodes = r.otherCodes;
          break;
        }
      }
      // 有些任务提交装箱后不自动跳转，停在②步等「下一步」——20秒无编码就点它进第③步
      if (nudge && !nudged && Date.now() - t0 > 20000) {
        const next = [...document.querySelectorAll("button")].find(b =>
          (b.textContent || "").replace(/\s/g, "") === "下一步" && b.getBoundingClientRect().width > 0);
        if (next) {
          await jitter(J("beforeNext") || [800, 3000], "点「下一步」前");
          next.click();
          nudged = true;
          dbg("20秒未见编码，已点「下一步」进入配送服务步骤");
          report("提取物流中心编码", "doing", "已点下一步进入第③步…");
        }
      }
      await sleep(2000);
    }
    if (!codes.length) {
      setBarWithButtons("未自动提取到仓库编码，若结果已显示请点重试",
        [{ label: "重试提取", type: "ok", color: "#2563eb" }]);
      report("提取物流中心编码", "user", "等待手动确认后重试");
      const a = await waitUserAction(120000);
      if (a.type === "stop") return { stopped: true };
      const r = scanCodes();
      codes = r.codes; details = r.details; source = r.source; otherCodes = r.otherCodes;
    }
    dbg("提取到编码: " + codes.join(",") + " 明细:" + JSON.stringify(details));
    if (source === "option-card") dbg("仓码取自选中的方案卡片（货件明细尚未渲染完整，以卡片清单为准）");
    if (source === "page-fallback") {
      dbg("⚠️ 未读到货件明细和选中方案卡片，退回整页扫描：可能混入备选方案仓码，本轮命中不计达标");
    }
    if (otherCodes.length) dbg("页面其他仓码(未计入判定): " + otherCodes.join(","));
    return {
      allCodes: codes, details, source, otherCodes,
      rawText: (document.body.innerText || "").slice(0, 6000)
    };
  }

  // ---------- 主流程 ----------
  async function runFlow(msg) {
    if (running) return { error: "已有任务在运行" };
    running = true; stopRequested = false; userAction = null;
    const { shopKey, fileB64, fileName } = msg;
    try {
      setBar("开始执行：选择店铺 " + shopKey, true);

      const s1 = await selectShop(shopKey);
      if (s1 && s1.stopped) return finish("选择店铺");

      const s2 = await importProducts(fileB64, fileName, shopKey);
      if (s2 && s2.stopped) return finish("导入商品");

      const s3 = await createSta();
      if (s3 && s3.stopped) return finish("创建STA");

      const s4 = await extractCodes();
      if (s4 && s4.stopped) return finish("提取结果");

      setBar("完成！结果见插件弹窗", false);
      setTimeout(removeBar, 8000);
      return {
        allCodes: s4.allCodes, details: s4.details, source: s4.source,
        otherCodes: s4.otherCodes, rawText: s4.rawText
      };
    } catch (e) {
      dbg("FLOW ERROR: " + (e && e.message));
      setBar("出错：" + (e && e.message), false);
      return { error: (e && e.message) || "未知错误" };
    } finally {
      running = false;
    }

    function finish(step) {
      setBar("已停止（" + step + "）", false);
      setTimeout(removeBar, 5000);
      return { stoppedAt: step, allCodes: [], rawText: "" };
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.cmd === "RUN_FLOW") {
      runFlow(msg).then(sendResponse);
      return true;
    }
    if (msg.cmd === "RUN_PROBE") {
      runProbe(msg).then(sendResponse);
      return true;
    }
    if (msg.cmd === "STOP_PROBE") {
      stopRequested = true;
      userAction = { type: "stop" };
      setBar("已停止", false);
      sendResponse({ ok: true });
      return true;
    }
    if (msg.cmd === "PING") { sendResponse({ pong: true }); return true; }
  });

  // ============ 监控模式：单次探测 ============
  // 铁律：只允许点击「上一步」「提交装箱并继续」「创建」「确认」，
  //       绝不点击「申报货件并提交配送服务」（那才会真实申报货件）
  // 收集当前所有可见按钮文本（诊断用）
  function dumpButtons() {
    const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return [...document.querySelectorAll("button")]
      .filter(vis).map(b => (b.textContent || "").replace(/\s+/g, " ").trim())
      .filter(t => t && t.length <= 15);
  }

  // 等待领星登录态恢复（登录页消失即视为已登录）
  async function ensureLoggedIn() {
    if (!/账号登录/.test(document.body.innerText || "")) return true;
    dbg("检测到登录页，等待用户登录…");
    setBar("领星登录已过期，请在页面登录（扫码/账密），登录后自动继续", true);
    report("登录检测", "user", "等待登录…");
    const t0 = Date.now();
    while (Date.now() - t0 < 600000) {
      if (stopRequested) return false;
      if (userAction && userAction.type === "stop") { userAction = null; return false; }
      if (!/账号登录/.test(document.body.innerText || "")) {
        dbg("登录完成");
        await sleep(4000); // 等登录后跳转渲染
        return true;
      }
      await sleep(2000);
    }
    return false;
  }

  // 任务可用性自检：返回字符串 = 原因（任务不存在/无权限/页面不对），null = 正常
  // strict=true 时额外判定「页面压根不是 STA 向导页」（用于连提交按钮都找不到的场景）
  // 注意两条红线：
  //  ① 提示词只收「明确指向任务无效」的，不收「操作失败/加载失败」这类常规 toast，
  //     否则正常重摇失败一次就会把整场监控错停
  //  ② 向导页判定词只选 STA 向导特有的，不能用「货件」这种全局导航里就有的字样
  function detectInvalidTask(strict) {
    const raw = document.body.innerText || "";
    const txt = raw.replace(/\s+/g, "");
    const hit = txt.match(/任务不存在|数据不存在|货件不存在|记录不存在|页面不存在|已被删除|无权限|没有权限|无权访问|参数错误/);
    if (hit) return `任务不可用：页面提示「${hit[0]}」，请核对 localTaskId 是否正确 / 是否已被删除`;
    if (!strict) return null;
    const hasWizard = /入库配置|提交装箱|创建STA|编辑STA|SendToAmazon/.test(txt);
    if (!hasWizard) {
      return "当前页面不是 STA 向导页（没有「提交装箱/创建」，也没有向导页特有文案），任务可能不存在，请核对 localTaskId";
    }
    return null;
  }

  async function runProbe(msg) {
    if (running) return { error: "已有任务在运行" };
    running = true; stopRequested = false; userAction = null;
    const traceStart = dbgRing.length;
    const t0 = Date.now();
    try {
      setBar(`监控探测中（${msg.isFirst ? "首次提交" : "重试"}）…`, true);
      dbg(`── 探测开始（${msg.isFirst ? "首次提交" : "重试"}）`);

      // 前置：登录态检查（未登录会导致找不到任何 STA 按钮）
      if (!await ensureLoggedIn()) return { stopped: true };

      // 动手前先随机停一下（模拟人工打开页面看两眼），避免每轮动作时间轴完全对齐
      await jitter(J("beforeProbe") || [3000, 15000], "探测前");
      if (stopRequested) return { stopped: true };

      // 自检：页面明确提示任务不存在/无权限 → 直接报错，不再走后续点击与轮询
      const bad = detectInvalidTask(false);
      if (bad) {
        dbg("任务不可用：" + bad);
        report("任务自检", "fail", bad);
        return { error: bad, invalidTask: true };
      }

      // 按当前所在步骤决定怎么回到装箱步（只看可见按钮）：
      //   ③ 配送服务：有「申报货件并提交配送服务」或页面已有入库配置 → 点「上一步」
      //   ② 商品装箱：有「提交装箱并继续」→ 什么都不点，直接提交
      //   ① 选择发货商品：只有「下一步」（实测这一步没有「上一步」）→ 点「下一步」
      //   ④ 及以后：有「上一步」但没上面这些 → 点「上一步」往回走
      // 旧逻辑只要是非首轮就无条件点「上一步」。但第③步的页面一刷新/重开就会停在第②步，
      // 再点「上一步」会退到第①步，那里没有「提交装箱」按钮：每轮空等约 9 分钟读到 0 个编码，
      // 连续两轮后监控以「读不到仓库分配」永久停止。
      const wizardBtn = text => [...document.querySelectorAll("button")].find(b =>
        (b.textContent || "").replace(/\s/g, "") === text && b.getBoundingClientRect().width > 0);
      const hasFinalBtn = () => [...document.querySelectorAll("button")].some(b =>
        (b.textContent || "").replace(/\s/g, "").includes("申报货件并提交配送服务") && b.getBoundingClientRect().width > 0);
      const hasConfig = () => /入库配置选项/.test(document.body.innerText || "");
      if (hasFinalBtn()) dbg("检测到第③步（申报货件按钮在场），需先回上一步");

      // 页面刚加载时向导按钮可能还没渲染出来：先等任一相关按钮出现（最长约8秒），再判断步骤
      for (let t = 0; t < 8 && !wizardBtn("提交装箱并继续") && !wizardBtn("上一步") && !wizardBtn("下一步") && !hasFinalBtn(); t++) {
        await sleep(1000);
      }
      if (stopRequested) return { stopped: true };

      let moves = 0;
      while (!wizardBtn("提交装箱并继续") && moves < 4) {
        if (stopRequested) return { stopped: true };
        let btn, label;
        if (hasFinalBtn() || hasConfig()) { btn = wizardBtn("上一步"); label = "上一步"; }
        else if (wizardBtn("上一步")) { btn = wizardBtn("上一步"); label = "上一步"; }
        else if (wizardBtn("下一步")) { btn = wizardBtn("下一步"); label = "下一步"; }
        else break;
        if (!btn) {
          dbg(`已在第③步但未找到「上一步」按钮`);
          break;
        }
        moves++;
        await jitter(J("beforeClick") || [1000, 5000], `点「${label}」前`);
        if (stopRequested) return { stopped: true };
        btn.click();
        dbg(`已点击${label}（第 ${moves} 次，回到装箱步骤）`);
        report("返回装箱步骤", "doing", `已点${label}`);
        // 等「提交装箱并继续」出现（最长10秒），别固定傻等
        let ready = false;
        for (let t = 0; t < 10; t++) {
          await sleep(1000);
          if (stopRequested) return { stopped: true };
          if (wizardBtn("提交装箱并继续")) { ready = true; break; }
        }
        if (ready) { dbg("已回到装箱步骤"); break; }
      }
      if (!wizardBtn("提交装箱并继续")) dbg("尚未回到装箱步骤（继续尝试匹配提交按钮）");

      // 找提交按钮：精确匹配 → 模糊包含 → 「创建」
      // 找不到时的恢复顺序：点「编辑」（拆分确认页，里面通常有提交装箱）→ 点「上一步」（回装箱步骤）→ 等人工
      const findSubmit = () => {
        let b = [...document.querySelectorAll("button")].find(x =>
          (x.textContent || "").replace(/\s/g, "") === "提交装箱并继续" && x.getBoundingClientRect().width > 0);
        if (b) return { btn: b, used: "提交装箱并继续" };
        b = [...document.querySelectorAll("button")].find(x =>
          (x.textContent || "").replace(/\s/g, "").includes("提交装箱") && x.getBoundingClientRect().width > 0);
        if (b) return { btn: b, used: (b.textContent || "").replace(/\s+/g, " ").trim() };
        b = [...document.querySelectorAll("button")].find(x =>
          (x.textContent || "").trim() === "创建" && x.getBoundingClientRect().width > 0);
        return b ? { btn: b, used: "创建" } : null;
      };
      let pick = findSubmit();
      if (!pick) {
        // 拆分确认页（货件1/货件2 待申报，只有 编辑/上一步）：点「编辑」进去找提交装箱
        const editBtn = [...document.querySelectorAll("button")].find(x =>
          (x.textContent || "").trim() === "编辑" && x.getBoundingClientRect().width > 0);
        if (editBtn) {
          editBtn.click();
          dbg("未找到提交按钮，检测到「编辑」（拆分确认页），已点击进入");
          report("提交装箱", "doing", "已点「编辑」进入拆分确认页");
          for (let t = 0; t < 15 && !pick; t++) { await sleep(1000); pick = findSubmit(); }
        }
      }
      if (!pick) {
        // 兜底：有「上一步」就点，回装箱步骤再找
        const backBtn = [...document.querySelectorAll("button")].find(x =>
          (x.textContent || "").replace(/\s/g, "") === "上一步" && x.getBoundingClientRect().width > 0);
        if (backBtn) {
          backBtn.click();
          dbg("仍未找到提交按钮，已点击「上一步」探查");
          report("返回装箱步骤", "doing", "已点上一步探查");
          for (let t = 0; t < 10 && !pick; t++) { await sleep(1000); pick = findSubmit(); }
        }
      }
      if (pick) {
        await jitter(J("beforeClick") || [1000, 5000], "点「" + pick.used + "」前");
        pick.btn.click();
        dbg("已点击 " + pick.used);
        report("提交装箱", "doing", "已点击「" + pick.used + "」");
      } else {
        // 一个提交/创建/上一步按钮都没有：先做严格自检，任务不存在就直接报错，
        // 不再挂 5 分钟等人手点（任务不存在时这 5 分钟纯属浪费，还会一直重试）
        const badStrict = detectInvalidTask(true);
        if (badStrict) {
          dbg("页面自检失败：" + badStrict);
          report("任务自检", "fail", badStrict);
          return { error: badStrict, invalidTask: true };
        }
        const btnTexts = dumpButtons();
        dbg("未找到提交按钮，页面可见按钮: " + JSON.stringify(btnTexts));
        setBarWithButtons("未找到提交按钮（页面按钮: " + btnTexts.slice(0, 5).join("、") + "），请手动点击后自动继续",
          [{ label: "我已点击", type: "ok", color: "#16a34a" }]);
        report("提交装箱", "user", "等待手动点击");
        const a = await waitUserAction(300000);
        if (a.type === "stop") return { stopped: true };
      }

      // 处理中间确认弹窗（自动提交装箱数据等）
      for (let t = 0; t < 12; t++) {
        await jitter(J("pollConfirm") || [1200, 2600]);
        if (stopRequested) return { stopped: true };
        if (/入库配置选项/.test(document.body.innerText || "")) break;
        const confirmBtn = [...document.querySelectorAll("button")].find(x =>
          (x.textContent || "").trim() === "确认" && x.getBoundingClientRect().width > 0);
        if (confirmBtn) {
          confirmBtn.click();
          dbg("已点确认弹窗（自动提交装箱数据）");
          report("提交装箱", "ok", "已确认弹窗，等待仓库分配…");
          break;
        }
      }

      // 等待并提取仓库编码（监控模式允许自动点「下一步」）
      const r = await extractCodes(true);
      r.elapsedSec = Math.round((Date.now() - t0) / 1000);
      r.trace = dbgRing.slice(traceStart);
      dbg(`── 探测完成，编码: ${(r.allCodes || []).join(",") || "无"}，耗时 ${r.elapsedSec}s`);
      setBar(`本次探测完成：${(r.allCodes || []).join("、") || "未提取到编码"}`, false);
      setTimeout(removeBar, 10000);
      return r;
    } catch (e) {
      dbg("PROBE ERROR: " + (e && e.message));
      return { error: (e && e.message) || "未知错误", trace: dbgRing.slice(traceStart) };
    } finally {
      running = false;
    }
  }
})();
