// 弹窗逻辑：监控控制、设置读写、历史渲染、旧自动创建流程
const $ = id => document.getElementById(id);
let pickedFile = null;

// 版本自证：排查「改了没生效」时，一眼看出加载的是哪个版本
try { $("ver").textContent = "v" + chrome.runtime.getManifest().version; } catch (e) {}

// ==================== 监控已有 STA ====================
$("monStart").addEventListener("click", () => {
  const id = $("taskId").value.trim();
  if (!id) { renderMonStatus("请先粘贴 localTaskId", "error"); return; }
  chrome.runtime.sendMessage({ type: "START_MONITOR", localTaskId: id }, res => {
    if (res && res.ok === false) renderMonStatus(res.error, "error");
  });
});

$("monStop").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "STOP_MONITOR" });
});

// ==================== 自动读取当前领星页面的 localTaskId ====================
// 触发时机：面板打开 / 切换标签页 / 领星页面跳转。只填空输入框或不覆盖手动输入的值。
let autoFilledId = "";
async function autoFillTaskId() {
  try {
    const tabs = await chrome.tabs.query({ url: "*://erp.lingxing.com/*" });
    const active = tabs.find(t => t.active && /localTaskId=(\d+)/.test(t.url || ""));
    const first = tabs.map(t => (t.url || "").match(/localTaskId=(\d+)/)).find(Boolean);
    const id = active ? active.url.match(/localTaskId=(\d+)/)[1] : (first ? first[1] : "");
    const input = $("taskId");
    if (id && (!input.value.trim() || input.value.trim() === autoFilledId)) {
      if (input.value.trim() !== id) {
        input.value = id;
        input.placeholder = "已自动读取页面任务 ID";
      }
      autoFilledId = id;
    }
  } catch (e) { /* 无领星标签页或权限异常时静默 */ }
}
autoFillTaskId();
chrome.tabs.onActivated.addListener(autoFillTaskId);
chrome.tabs.onUpdated.addListener((_tabId, info) => { if (info.url || info.status === "complete") autoFillTaskId(); });

function renderMonStatus(text, cls) {
  $("monStatus").textContent = text;
  $("monStatus").className = "status " + (cls || "");
}

let curMonitor = null;   // 供倒计时定时刷新用
let curSettings = { threshold: LX_CONFIG.threshold, retryMin: 10, retryMax: 20 };

function renderMonitor(m) {
  if (!m) { renderMonStatus("未在监控"); return; }
  curMonitor = m;
  const map = {
    starting: ["🚀 启动中，正在打开 STA 页面…", ""],
    probing: [`🔄 第 ${m.attempts} 次探测进行中…`, "probing"],
    waiting: [`⏳ 已探测 ${m.attempts} 次，最高命中 ${maxHit(m)} 个，${retryHint(m)}`, "waiting"],
    success: [`🎯 达标！命中 ${m.lastHitCount} 个好仓，已停止重试`, "success"],
    maxed: [`已达最大轮询次数（${m.attempts} 次），停止监控`, "maxed"],
    stopped: ["⏹ 已手动停止", ""],
    error: [m.active === false
      ? `⛔ 已停止：${m.lastError || ""}`
      : `⚠️ 出错（将自动重试）：${m.lastError || ""}`, "error"]
  };
  const [text, cls] = map[m.status] || [m.status, ""];
  renderMonStatus(`STA ${m.localTaskId} ｜ ${text}`, cls);
  renderNextProbe(m);

  if (m.status === "success" || m.lastCodes) {
    $("monResult").style.display = "block";
    // 达标结论由后台按「本轮读取到的阈值」算好并固化，改设置不会重算历史；
    // 把阈值显示出来，避免看起来像「设置没生效」
    const pass = m.lastPass;
    const th = m.lastThreshold || curSettings.threshold || LX_CONFIG.threshold;
    $("monBig").textContent = pass
      ? `🎯 命中 ${m.lastHitCount} 个好仓（阈值 ${th}，达标）`
      : `最近一轮命中 ${m.lastHitCount || 0} 个好仓（阈值 ${th}，未达标）`;
    $("monBig").className = "big " + (pass ? "ok" : "no");
    renderChips($("monChips"), m.lastDetails || [], m.lastHits || [], m.lastCodes || []);
  } else {
    // 新一轮刚开始（还没有任何结果）：必须把上一轮的结果清掉，
    // 否则旧数据会一直挂在面板上，看起来像"这一轮跑出了结果"
    $("monResult").style.display = "none";
    $("monBig").textContent = "";
    $("monChips").innerHTML = "";
  }
  $("monLog").value = (m.log || []).join("\n");
  renderHistory(m.history || []);
}

function maxHit(m) {
  const hs = (m.history || []).map(h => h.hitCount || 0);
  return Math.max(m.lastHitCount || 0, ...(hs.length ? hs : [0]));
}

// 下一次重摇的倒计时（间隔为随机值，只能按排定时间回算）
function retryHint(m) {
  const at = m.nextProbeAt || 0;
  if (!at) return "稍后自动重摇";
  const left = Math.round((at - Date.now()) / 60000);
  if (left <= 0) return "即将重摇…";
  return `约 ${left} 分钟后重摇`;
}

// 预计下一次触发轮询的具体时间（绝对时刻 + 剩余分钟 + 随机区间）
// 同时把「本轮实际探测的页面任务 ID」亮出来，串台时立刻可见
function renderNextProbe(m) {
  const box = $("monNext");
  const at = m.nextProbeAt || 0;
  const showNext = !!at && (m.status === "waiting" || m.status === "error");
  const probed = m.probedTaskId || "";
  const mismatch = !!probed && String(probed) !== String(m.localTaskId);
  if (!showNext && !mismatch) { box.style.display = "none"; return; }
  box.style.display = "block";

  let html = "";
  if (showNext) {
    const time = new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    const leftMs = at - Date.now();
    const range = (m.retryRange && m.retryRange.length === 2)
      ? `${m.retryRange[0]}–${m.retryRange[1]} 分钟随机`
      : `${curSettings.retryMin || 10}–${curSettings.retryMax || 20} 分钟随机`;
    const left = leftMs <= 0
      ? "即将触发"
      : leftMs < 60000 ? "不到 1 分钟后" : `约 ${Math.round(leftMs / 60000)} 分钟后`;
    html += `<div>🕒 下次轮询：${time}（${left}，${range}）</div>`;
  }
  if (mismatch) {
    html += `<div style="color:#dc2626;font-weight:600">⚠️ 本轮页面任务 ${probed} ≠ 监控任务 ${m.localTaskId}</div>`;
  }
  box.innerHTML = html;
}

// 等待期间每 30 秒刷新一次倒计时
setInterval(() => {
  if (curMonitor && curMonitor.status === "waiting") renderMonitor(curMonitor);
}, 30000);

function renderChips(box, details, hits, fallbackCodes) {
  const hitSet = new Set(hits || []);
  const items = (details && details.length)
    ? details.map(d => ({ code: d.code, region: d.region }))
    : (fallbackCodes || []).map(c => ({ code: c, region: "" }));
  box.innerHTML = items.length
    ? items.map(c => `<span class="chip ${hitSet.has(c.code) ? "hit" : "norm"}" title="${c.code}${hitSet.has(c.code) ? "（好仓）" : ""}">${c.region || ""}${c.code}</span>`).join("")
    : '<span class="chip norm">无</span>';
}

function renderHistory(history) {
  const box = $("history");
  if (!history.length) { box.innerHTML = '<div class="empty">暂无记录</div>'; return; }
  box.innerHTML = [...history].reverse().map(h => {
    const hitSet = new Set(h.hits || []);
    const items = (h.details && h.details.length)
      ? h.details.map(d => ({ code: d.code, region: d.region }))
      : (h.codes || []).map(c => ({ code: c, region: "" }));
    const chipHtml = items.map(c =>
      `<span class="chip ${hitSet.has(c.code) ? "hit" : "norm"}">${c.region || ""}${c.code}</span>`).join("");
    const time = new Date(h.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    return `<div class="h-item">
      <div class="h-head"><b>#${h.attempt}</b><span class="h-time">${time}</span>
      <span class="h-count ${h.pass ? "ok" : ""}">命中 ${h.hitCount}</span></div>
      <div class="h-chips">${chipHtml}</div></div>`;
  }).join("");
}

// ==================== 监控设置 ====================
function renderSettings(s) {
  curSettings = s;
  $("setThreshold").value = s.threshold;
  $("setMaxAttempts").value = s.maxAttempts;
  $("setRetryMin").value = s.retryMin || 10;
  $("setRetryMax").value = s.retryMax || 20;
  $("setWhitelist").value = (s.warehouses || []).join(", ");
  $("whCount").textContent = `当前 ${(s.warehouses || []).length} 个`;
}

$("saveSettings").addEventListener("click", () => {
  // 分隔符兼容：空格 / 中英文逗号 / 顿号 / 中英文分号
  const raw = $("setWhitelist").value.split(/[\s,，、;；]+/).map(x => x.trim().toUpperCase()).filter(Boolean);
  const warehouses = [...new Set(raw)];   // 去重：同一个仓写两遍不能算两个命中
  const showErr = msg => { $("setMsg").textContent = msg; $("setMsg").style.color = "#dc2626"; };
  if (!raw.length) { showErr("白名单不能为空"); return; }
  // 形态不对的条目（如带中文分号整条粘在一起、拼错的仓码）永远匹配不上，保存前就拦住并指出来
  const bad = warehouses.filter(w => !/^([A-Z]{2,4}\d|IUS[JQP])$/.test(w));
  if (bad.length) { showErr(`白名单格式不正确：${bad.slice(0, 5).join("、")}${bad.length > 5 ? " 等" : ""}（应为 SCK4 / IUSJ 这样的仓码，用逗号分隔）`); return; }
  if (warehouses.length !== raw.length) $("whCount").textContent = `当前 ${warehouses.length} 个（已自动去重）`;

  const t = parseInt($("setThreshold").value, 10);
  const threshold = (t >= 1) ? t : LX_CONFIG.threshold;   // 空/非法回落默认值，别写成固定的 5
  const maxAttempts = parseInt($("setMaxAttempts").value, 10) || 100;

  let retryMin = parseInt($("setRetryMin").value, 10);
  let retryMax = parseInt($("setRetryMax").value, 10);
  if (!retryMin || retryMin < 1) retryMin = 10;
  if (!retryMax || retryMax < 1) retryMax = 20;
  if (retryMax < retryMin) { const t = retryMin; retryMin = retryMax; retryMax = t; }

  const settings = { threshold, maxAttempts, warehouses, retryMin, retryMax };
  chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings }, res => {
    const saved = (res && res.settings) || settings;   // 以后台归一化后的值为准
    renderSettings(saved);
    const interval = saved.retryMin === saved.retryMax
      ? `固定 ${saved.retryMin} 分钟` : `${saved.retryMin}–${saved.retryMax} 分钟随机`;
    $("setMsg").textContent = `已保存 ✓（阈值 ${saved.threshold}，下一轮生效；${interval}）`;
    setTimeout(() => { $("setMsg").textContent = ""; }, 2500);
  });
});

chrome.runtime.sendMessage({ type: "GET_SETTINGS" }, s => { if (s) renderSettings(s); });

// ==================== 钉钉配置 ====================
function renderDing(cfg) {
  $("dingWebhook").value = cfg.webhook || "";
  $("dingSecret").value = cfg.secret || "";
}
$("dingSave").addEventListener("click", () => {
  chrome.runtime.sendMessage({
    type: "SAVE_DING",
    webhook: $("dingWebhook").value.trim(),
    secret: $("dingSecret").value.trim()
  }, () => {
    $("dingStatus").textContent = "已保存 ✓";
    setTimeout(() => { $("dingStatus").textContent = ""; }, 2000);
  });
});
$("dingTest").addEventListener("click", () => {
  chrome.runtime.sendMessage({
    type: "SAVE_DING",
    webhook: $("dingWebhook").value.trim(),
    secret: $("dingSecret").value.trim()
  }, () => {
    $("dingStatus").textContent = "发送中…";
    chrome.runtime.sendMessage({ type: "DING_TEST" }, res => {
      $("dingStatus").textContent = res && res.ok ? "测试消息已发出，请看钉钉群 ✓" : "失败：" + ((res && res.reason) || "未知");
    });
  });
});
chrome.runtime.sendMessage({ type: "GET_DING" }, cfg => { if (cfg) renderDing(cfg); });

// 用户正在编辑设置项时，后台写回 lx_settings 不能把输入框刷回旧值，
// 否则刚输入的阈值会被覆盖，点保存时提交的其实是旧值
function settingsEditing() {
  const el = document.activeElement;
  return !!el && /^set(Threshold|MaxAttempts|RetryMin|RetryMax|Whitelist)$/.test(el.id || "");
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if (changes.lx_monitor) renderMonitor(changes.lx_monitor.newValue);
    if (changes.lx_settings && !settingsEditing()) renderSettings(changes.lx_settings.newValue);
  }
});
chrome.runtime.sendMessage({ type: "GET_MONITOR" }, m => { if (m) renderMonitor(m); });

// ==================== 旧流程：自动创建 STA ====================
$("file").addEventListener("change", e => {
  const f = e.target.files[0];
  if (!f) return;
  pickedFile = f;
  const label = $("fileLabel");
  label.textContent = "✓ " + f.name;
  label.style.borderColor = "#16a34a";
  label.style.color = "#16a34a";
  label.style.borderStyle = "solid";
  $("start").disabled = false;
});

$("start").addEventListener("click", () => {
  if (!pickedFile) return;
  $("err").style.display = "none";
  $("result").style.display = "none";
  $("start").disabled = true;
  $("start").textContent = "运行中…（请勿关闭领星页面）";
  renderSteps([{ name: "启动", status: "doing", detail: "正在打开领星页面…" }]);

  const reader = new FileReader();
  reader.onload = () => {
    const b64 = String(reader.result).split(",")[1];
    chrome.runtime.sendMessage({
      type: "START",
      payload: { fileB64: b64, fileName: pickedFile.name }
    }, () => { if (chrome.runtime.lastError) showError(chrome.runtime.lastError.message); });
  };
  reader.onerror = () => showError("读取文件失败");
  reader.readAsDataURL(pickedFile);
});

function showError(msg) {
  $("err").textContent = "出错：" + msg;
  $("err").style.display = "block";
  $("start").disabled = false;
  $("start").textContent = "开 始";
}

function render(st) {
  if (!st) return;
  renderSteps(st.steps || []);
  if (st.status === "done") {
    $("start").disabled = false;
    $("start").textContent = "再跑一次";
    const pass = st.hitCount >= (st.threshold || curSettings.threshold || LX_CONFIG.threshold);
    $("result").style.display = "block";
    $("big").textContent = pass
      ? `🎯 命中 ${st.hitCount} 个好仓（达标）`
      : `最近一轮命中 ${st.hitCount} 个好仓`;
    $("big").className = "big " + (pass ? "ok" : "no");
    renderChips($("chips"), st.details || [], st.hits || [], st.allCodes || []);
    $("raw").value = st.rawText || "";
  } else if (st.status === "stopped") {
    $("start").disabled = false;
    $("start").textContent = "再跑一次";
  } else if (st.status === "error") {
    showError(st.error || "未知错误");
  }
}

function renderSteps(steps) {
  if (!steps || !steps.length) return;
  const map = { ok: "✓", doing: "…", warn: "!", fail: "✗", user: "✋", pending: "·" };
  $("steps").innerHTML = steps.map(s =>
    `<div style="display:flex;justify-content:space-between;padding:2px 0">` +
    `<span>${map[s.status] || "·"} ${escapeHtml(s.name)}</span>` +
    `<span style="color:${{ ok: "#16a34a", doing: "#2563eb", warn: "#d97706", fail: "#dc2626", user: "#d97706" }[s.status] || "#6b7280"}">` +
    `${escapeHtml(s.detail || "")}</span></div>`
  ).join("");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

$("copy").addEventListener("click", async () => {
  const st = await new Promise(r => chrome.runtime.sendMessage({ type: "GET_STATE" }, r));
  const logs = await new Promise(r => chrome.runtime.sendMessage({ type: "GET_LOGS" }, r));
  const text = JSON.stringify({ state: st, recentLogs: (logs || []).slice(0, 5) }, null, 2);
  navigator.clipboard.writeText(text).then(() => {
    $("copy").textContent = "已复制到剪贴板";
    setTimeout(() => { $("copy").textContent = "复制结果与调试日志"; }, 2000);
  });
});

chrome.runtime.sendMessage({ type: "GET_STATE" }, st => { if (st) render(st); });
