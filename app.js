"use strict";
const P = window.BMSProto;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- state ----------
let device = null, kind = "", info = {}, last = null, lastTs = 0;
let statusText = "Not connected", manualStop = false, reconnecting = false, demoTimer = null;
let jkLastFrame = 0, jkChar = null, watchdog = null;
const LOG_KEY = "bmsLog", LOG_MAX = 60000;
let log = [];
try { log = JSON.parse(localStorage.getItem(LOG_KEY) || "[]"); } catch { log = []; }
let lastLogged = 0, lastSaved = 0;

function setStatus(t) { statusText = t; render(); }

// ---------- Bluetooth ----------
const VERSION = "1.2";
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
function showError(html) { const el = $("support"); el.innerHTML = html; el.className = "small err"; }

if (!navigator.bluetooth) {
  $("btnConnect").disabled = true;
  showError(isIOS
    ? "Этот браузер не умеет Bluetooth (Safari и Chrome на iPhone не поддерживают Web Bluetooth).<br>" +
      "Установите бесплатное приложение <b>Bluefy</b> из App Store и откройте этот адрес в нём:<br><b>" + location.href + "</b>"
    : "Этот браузер не умеет Bluetooth. Откройте страницу в Chrome или Edge.");
} else {
  $("support").textContent = "v" + VERSION;
  navigator.bluetooth.getAvailability?.().then(ok => {
    if (!ok) showError("Bluetooth выключен или браузеру не дали доступ.<br>Включите Bluetooth и разрешите его для Bluefy: " +
                       "Настройки iPhone → Bluefy → Bluetooth.");
  }).catch(() => {});
}

// requestDevice variants, tried in order until one is accepted (browsers differ in what they can parse)
const OPT = [P.JK.SERVICE, P.JBD.SERVICE];
const NAME_PREFIXES = [..."0123456789", "JK", "JBD", "SP", "xiaoxiang"];
const REQUESTS = [
  { acceptAllDevices: true, optionalServices: OPT },
  { filters: NAME_PREFIXES.map(namePrefix => ({ namePrefix })), optionalServices: OPT },
  { filters: [{ services: [P.JK.SERVICE] }, { services: [P.JBD.SERVICE] }] },
  { acceptAllDevices: true },
];
const errText = e => (e && (e.name || e.message)) ? `${e.name || "Error"}: ${e.message || ""}` : String(e);

async function write(ch, data) {
  if (ch.writeValueWithoutResponse) return ch.writeValueWithoutResponse(data);
  return ch.writeValue(data);
}

async function connect() {
  $("support").className = "small"; $("support").textContent = "Поиск устройств…";
  const tried = [];
  device = null;
  for (const req of REQUESTS) {
    try { device = await navigator.bluetooth.requestDevice(req); break; }
    catch (e) {
      tried.push(errText(e));
      // user closed the chooser / no device / no permission: other variants will not help
      if (e && ["NotFoundError", "SecurityError", "NotAllowedError", "AbortError"].includes(e.name)) break;
    }
  }
  if (!device) {
    const last = tried[tried.length - 1] || "";
    const msg = /NotFound/.test(last) ? "Устройство не выбрано или не найдено. Подойдите ближе к плате, закройте приложение JK и ПК-программу (плата принимает одно подключение) и попробуйте снова."
              : /NotAllowed|Security/.test(last) ? "Доступ к Bluetooth запрещён. Настройки iPhone → Bluefy → Bluetooth."
              : "Ошибка Bluetooth";
    showError(`${msg}<br><small>${tried.map((t, i) => `${i + 1}) ${t}`).join("<br>")}</small>`);
    return;
  }
  $("support").textContent = "v" + VERSION;
  device.addEventListener("gattserverdisconnected", onDisconnected);
  manualStop = false;
  $("connect").classList.add("hidden");
  keepAwake();
  try { await openGatt(); } catch (e) { onDisconnected(); }
}

async function openGatt() {
  setStatus(`Connecting to ${device.name || "BMS"}…`);
  const server = await device.gatt.connect();
  let svc;
  try { svc = await server.getPrimaryService(P.JK.SERVICE); kind = "JK"; }
  catch { svc = await server.getPrimaryService(P.JBD.SERVICE); kind = "JBD"; }
  if (kind === "JK") await startJK(svc); else startJBD(svc);
  setStatus(`Connected ${device.name || ""} (${kind})`);
}

const bytesOf = e => new Uint8Array(e.target.value.buffer, e.target.value.byteOffset, e.target.value.byteLength);

async function startJK(svc) {
  jkChar = await svc.getCharacteristic(P.JK.CHAR);
  const asm = new P.JKAssembler(onJKFrame);
  jkChar.addEventListener("characteristicvaluechanged", e => asm.push(bytesOf(e)));
  await jkChar.startNotifications();
  await write(jkChar, P.jkCmd(P.JK.CMD_INFO));
  await sleep(1000);
  await write(jkChar, P.jkCmd(P.JK.CMD_CELLS));
  jkLastFrame = Date.now();
  clearInterval(watchdog);
  watchdog = setInterval(async () => {          // BMS stopped streaming? ask again, then reconnect
    if (!device?.gatt.connected) return;
    const quiet = Date.now() - jkLastFrame;
    try {
      if (quiet > 20000) device.gatt.disconnect();
      else if (quiet > 8000) await write(jkChar, P.jkCmd(P.JK.CMD_CELLS));
    } catch {}
  }, 4000);
}

function onJKFrame(fr) {
  jkLastFrame = Date.now();
  if (fr[4] === 3) { info = { ...P.parseJKInfo(fr), at: Date.now() }; return; }
  if (fr[4] !== 2) return;
  const s = P.parseJKCells(fr);
  s.name = info.model || "JK BMS";
  if (info.uptime_s) s.uptime_s = info.uptime_s + (Date.now() - info.at) / 1000;
  onSample(s);
}

async function startJBD(svc) {
  const nt = await svc.getCharacteristic(P.JBD.NOTIFY), wr = await svc.getCharacteristic(P.JBD.WRITE);
  let waiter = null;
  const asm = new P.JBDAssembler(f => { if (waiter && f.reg === waiter.reg) { waiter.resolve(f); waiter = null; } });
  nt.addEventListener("characteristicvaluechanged", e => asm.push(bytesOf(e)));
  await nt.startNotifications();
  const ask = reg => new Promise((resolve, reject) => {
    waiter = { reg, resolve };
    write(wr, P.jbdReq(reg)).catch(reject);
    setTimeout(() => reject(new Error("timeout")), 3000);
  });
  info = { model: "JBD BMS" };
  (async () => {
    while (device?.gatt.connected) {
      try {
        const b = await ask(0x03), c = await ask(0x04);
        onSample({ ...P.parseJBDBasic(b.data), cells_V: P.parseJBDCells(c.data), name: "JBD BMS" });
      } catch {}
      await sleep(1000);
    }
  })();
}

async function onDisconnected() {
  clearInterval(watchdog);
  if (manualStop || reconnecting || !device) return;
  reconnecting = true;
  for (let i = 1; !manualStop; i++) {
    setStatus(`Disconnected, reconnecting (try ${i})…`);
    await sleep(2500);
    try { await openGatt(); break; } catch {}
  }
  reconnecting = false;
}

function disconnect() {
  manualStop = true; clearInterval(watchdog); clearInterval(demoTimer);
  if (device?.gatt.connected) device.gatt.disconnect();
  device = null; last = null; info = {};
  statusText = "Not connected";
  $("connect").classList.remove("hidden");
  $("hint").textContent = "JK BMS / JBD via Bluetooth";
}

async function keepAwake() {
  try { await navigator.wakeLock?.request("screen"); } catch {}
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && (device || demoTimer)) keepAwake(); });

// ---------- samples & log ----------
function onSample(s) {
  last = s; lastTs = Date.now();
  if (lastTs - lastLogged >= 5000) {
    lastLogged = lastTs;
    const cv = s.cells_V;
    log.push([new Date().toISOString().slice(0, 19), s.voltage_V, s.current_A, +(s.voltage_V * s.current_A).toFixed(1),
              s.soc_pct, s.remain_Ah, s.full_Ah, s.cycles, s.temps_C.join("/"),
              Math.round((Math.max(...cv) - Math.min(...cv)) * 1000), s.protection, cv.join(" ")]);
    if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
    if (lastTs - lastSaved > 30000) saveLog();
  }
  render();
}
function saveLog() {
  lastSaved = Date.now();
  try { localStorage.setItem(LOG_KEY, JSON.stringify(log)); } catch { log.splice(0, log.length / 2); }
}
window.addEventListener("pagehide", saveLog);

async function exportCsv() {
  saveLog();
  const head = "time,V,A,W,SOC%,remain_Ah,full_Ah,cycles,temps_C,delta_mV,protection,cells_V\n";
  const csv = head + log.map(r => r.map(x => /[,"]/.test(String(x)) ? `"${String(x).replace(/"/g, '""')}"` : x).join(",")).join("\n");
  const name = `bms_${new Date().toISOString().slice(0, 10)}.csv`;
  const file = new File([csv], name, { type: "text/csv" });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e.name === "AbortError") return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove();
}

// ---------- demo ----------
function startDemo() {
  $("connect").classList.add("hidden");
  manualStop = false; kind = "DEMO"; statusText = "DEMO data";
  const t0 = Date.now(); let soc = 80;
  clearInterval(demoTimer);
  demoTimer = setInterval(() => {
    const t = (Date.now() - t0) / 1000, cur = 12 * Math.sin(t / 15);
    soc = Math.max(5, Math.min(100, soc + cur * 0.005));
    const cells = [0, 1, 2, 3].map(() => +(3.25 + soc * 0.003 + (Math.random() - 0.5) * 0.012).toFixed(3));
    onSample({ voltage_V: cells.reduce((a, b) => a + b, 0), current_A: +cur.toFixed(2), soc_pct: Math.round(soc),
               remain_Ah: soc * 3.14, full_Ah: 314, cycles: 11, temps_C: [24 + Math.abs(cur) / 10, 24.3, 28.2],
               cells_V: cells, protection: "ok", charge_fet: true, discharge_fet: true, bal_current_A: 0,
               bal_on: false, name: "DEMO", uptime_s: 30083700 + t });
  }, 1000);
}

// ---------- UI ----------
const ARC_LEN = 2 * Math.PI * 120 * 0.75 + 1;
document.querySelector(".track").style.strokeDasharray = `${ARC_LEN} 999`;
$("arc").style.strokeDasharray = "0 999";
const CELL_TYPES = ["LFP", "NMC", "LTO"];
let cellType = localStorage.getItem("cellType") || "LFP";
$("ctype").textContent = cellType;
$("ctype").onclick = () => {
  cellType = CELL_TYPES[(CELL_TYPES.indexOf(cellType) + 1) % CELL_TYPES.length];
  localStorage.setItem("cellType", cellType); $("ctype").textContent = cellType;
};

const f = (x, d = 2) => (x == null || isNaN(x) ? "—" : Number(x).toFixed(d));
function uptime(s) {             // JK app style: 11M18D4H26M32S, 30-day months
  s = Math.floor(s);
  const M = Math.floor(s / 2592000); s %= 2592000;
  const D = Math.floor(s / 86400); s %= 86400;
  const H = Math.floor(s / 3600); s %= 3600;
  return `${M}M${D}D${H}H${Math.floor(s / 60)}M${s % 60}S`;
}
function ind(el, on) {
  el.textContent = "● " + (on == null ? "—" : on ? "ON" : "OFF");
  el.className = "ind " + (on == null ? "" : on ? "on" : "off");
}

function render() {
  const age = last ? Math.round((Date.now() - lastTs) / 1000) : null;
  $("status").textContent = statusText + (last ? ` · updated ${age} s ago` : "");
  const ok = statusText.startsWith("Connected") || statusText.startsWith("DEMO");
  $("link").className = "link " + (ok ? "ok" : device ? "wait" : "");
  const b = last;
  if (!b) return;
  document.body.classList.toggle("stale", age > 15);

  const cv = b.cells_V, hi = Math.max(...cv), lo = Math.min(...cv);
  const avg = cv.reduce((s, x) => s + x, 0) / cv.length;
  const a = b.current_A, p = b.voltage_V * a, idle = Math.abs(a) < 0.05;

  $("title").textContent = b.uptime_s ? uptime(b.uptime_s + age) : (b.name || "BMS");
  ind($("chg"), b.charge_fet); ind($("dsg"), b.discharge_fet);
  ind($("bal"), !!(b.bal_on || Math.abs(b.bal_current_A || 0) > 0));

  const soc = Math.max(0, Math.min(100, b.soc_pct));
  $("arc").style.strokeDasharray = `${ARC_LEN * soc / 100} 999`;
  $("soc").textContent = soc + "%";
  $("volt").textContent = f(b.voltage_V) + "V";
  $("amp").textContent = f(a) + "A";
  $("banner").hidden = b.protection === "ok"; $("banner").textContent = b.protection;

  $("hi").textContent = f(hi, 3); $("lo").textContent = f(lo, 3);
  $("diff").textContent = f(hi - lo, 3); $("balc").textContent = f(b.bal_current_A || 0, 3);
  $("cap").textContent = f(b.full_Ah, 1); $("rem").textContent = f(b.remain_Ah, 1);
  $("temp").textContent = b.temps_C.length ? f(Math.max(...b.temps_C), 1) : "—";

  const cls = idle ? "idle" : a > 0 ? "chg" : "dsg";
  $("cur").textContent = f(a); $("cur").className = cls;
  $("pow").textContent = f(p, 1); $("pow").className = cls;
  $("state").textContent = idle ? "Idle" : a > 0 ? "Charging" : "Discharging"; $("state").className = cls;
  const frac = Math.min(Math.abs(a) / 100, 1) * 50, bar = $("bar");
  bar.style.background = a > 0 ? "var(--blue)" : "var(--orange)";
  bar.style.left = a > 0 ? "50%" : `${50 - frac}%`; bar.style.width = idle ? "0" : `${frac}%`;

  $("avg").textContent = f(avg, 3);
  $("delta").textContent = Math.round((hi - lo) * 1000);
  $("cyc").textContent = b.cycles;
  const tn = ["T1", "T2", "MOS"];
  $("temps").innerHTML = b.temps_C.map((t, i) => `<span>${tn[i] || "T" + (i + 1)} <b>${f(t, 1)}°C</b></span>`).join("");

  const grid = $("cells");
  if (grid.children.length !== cv.length) {
    grid.innerHTML = cv.map((_, i) => `<div class="cell"><span class="tag"></span><div class="n">Cell ${i + 1}</div>
      <div class="v">—</div><div class="d">—</div><div class="lvl"><i></i></div></div>`).join("");
  }
  const span = Math.max(hi - lo, 0.001);
  cv.forEach((v, i) => {
    const el = grid.children[i], dmv = Math.round((v - avg) * 1000);
    const isMax = v === hi && hi !== lo, isMin = v === lo && hi !== lo;
    el.className = "cell" + (isMax ? " max" : isMin ? " min" : "");
    el.querySelector(".tag").textContent = isMax ? "MAX" : isMin ? "MIN" : "";
    el.querySelector(".v").textContent = f(v, 3);
    const d = el.querySelector(".d");
    d.textContent = `${dmv} mV`; d.className = "d" + (dmv > 0 ? " plus" : "");
    el.querySelector(".lvl i").style.width = `${20 + 80 * (v - lo) / span}%`;
  });
}
setInterval(render, 1000);

// ---------- buttons ----------
$("btnConnect").onclick = connect;
$("btnDemo").onclick = startDemo;
$("btnMenu").onclick = () => {
  $("devinfo").innerHTML = [
    info.model && `Model <b>${info.model}</b>`, info.hw && `HW ${info.hw} · FW ${info.sw}`,
    device?.name && `Device ${device.name}`, kind && `Protocol ${kind}`, `Log: ${log.length} rows (every 5 s)`,
  ].filter(Boolean).join("<br>");
  $("sheet").hidden = false;
};
$("btnClose").onclick = () => { $("sheet").hidden = true; };
$("sheet").onclick = e => { if (e.target.id === "sheet") $("sheet").hidden = true; };
$("btnCsv").onclick = exportCsv;
$("btnClear").onclick = () => { if (confirm("Delete the whole log?")) { log = []; saveLog(); $("sheet").hidden = true; } };
$("btnDisconnect").onclick = () => { $("sheet").hidden = true; disconnect(); };
if (new URLSearchParams(location.search).has("demo")) startDemo();
