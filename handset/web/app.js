// SPDX-License-Identifier: GPL-3.0-only
const statusList = document.querySelector("#status");
const statusNote = document.querySelector("#status-note");
const devicesEl = document.querySelector("#devices");
const detail = document.querySelector("#detail");
const refresh = document.querySelector("#refresh");
const screenNote = document.querySelector("#screen-note");
const showScreen = document.querySelector("#show-screen");
const stopScreen = document.querySelector("#stop-mirroring");
const resetHint = document.querySelector("#reset-hint");
const screenView = document.querySelector("#screen-view");
const phoneShell = document.querySelector("#phone-shell");
const placeholderHint = document.querySelector("#placeholder-hint");
const placeholderTitle = document.querySelector("#placeholder-title");
const placeholderAction = document.querySelector("#placeholder-action");
const appleDevicesStore = document.querySelector("#apple-devices-store");
const pillConnection = document.querySelector("#pill-connection");
const pillDevice = document.querySelector("#pill-device");
const toggleGuide = document.querySelector("#toggle-guide");
const runGuide = document.querySelector("#run-guide");
const workspace = document.querySelector("#workspace");
const remotePanel = document.querySelector("#remote-panel");
const restartScreen = document.querySelector("#restart-screen");
const phoneScreen = document.querySelector("#phone-screen");
const kbToggle = document.querySelector("#kb-toggle");
const wifiState = document.querySelector("#wifi-state");
const wifiPair = document.querySelector("#wifi-pair");
const MIRROR_PAGE = "/mirror.html";
const MIRROR_API = "/mirror";

function mirrorPageUrl(screen) {
  const params = new URLSearchParams();
  if (screen?.iosMajor != null && screen.iosMajor !== "") {
    params.set("iosMajor", String(screen.iosMajor));
  }
  const qs = params.toString();
  return qs ? `${MIRROR_PAGE}?${qs}` : MIRROR_PAGE;
}

let selectedUdid = null;
const knownProductTypes = new Map();
let screenTimer = 0;
let screenEpoch = 0;
let commandPending = false;
let startRequest = null;
let recording = false;
let recordingSaved = null;
let loadId = 0;
let phase = "idle";
let lastStatus = {};
let lastScreenIosMajor = null;
let transport = localStorage.getItem("handset-transport") === "wifi" ? "wifi" : "usb";
let wifiPaired = [];
let usbConnected = false;

document.querySelectorAll("[data-transport]").forEach((btn) => {
  btn.addEventListener("click", () => setTransport(btn.dataset.transport));
});
wifiPair.addEventListener("click", () => setUpWifi());
setTransport(transport, false);

function setTransport(value, reload = true) {
  transport = value === "wifi" ? "wifi" : "usb";
  localStorage.setItem("handset-transport", transport);
  document.querySelectorAll("[data-transport]").forEach((btn) => {
    const active = btn.dataset.transport === transport;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-checked", String(active));
  });
  if (reload) load();
}

function renderWifi() {
  const ready = selectedUdid ? wifiPaired.includes(selectedUdid) : wifiPaired.length > 0;
  wifiState.textContent = ready ? "✓ Wi‑Fi paired" : "Wi‑Fi not set up";
  wifiState.classList.toggle("ok", ready);
  wifiPair.hidden = ready;
  wifiPair.disabled = !usbConnected;
  wifiPair.title = usbConnected ? "One-time setup over the cable" : "Plug in the cable once to set up Wi‑Fi";
}

async function setUpWifi() {
  wifiPair.disabled = true;
  wifiPair.textContent = "Setting up…";
  try {
    const result = await postJson("/api/wifi/pair", { udid: selectedUdid });
    if (!result.ok) throw new Error(result.error || "Wi‑Fi setup failed.");
    screenNote.textContent = "Wi‑Fi is set up. You can unplug the cable and choose Wi‑Fi.";
    screenNote.className = "";
  } catch (error) {
    screenNote.textContent = error.message;
    screenNote.className = "warn";
  } finally {
    wifiPair.textContent = "Set up Wi‑Fi";
    load();
  }
}

refresh.addEventListener("click", () => load());
showScreen.addEventListener("click", () => showPhone());
placeholderAction.addEventListener("click", (event) => {
  event.stopPropagation();
  if (placeholderAction.dataset.mode === "start") showPhone();
  else document.querySelector("#connection-entry")?.click();
});
restartScreen.addEventListener("click", () => restartMirror());
stopScreen.addEventListener("click", () => stopMirror());
wireRemoteControls();

function toggleRunGuide() {
  const open = runGuide.hidden;
  runGuide.hidden = !open;
  toggleGuide.setAttribute("aria-expanded", String(open));
  if (open) runGuide.scrollIntoView({ behavior: "smooth", block: "start" });
}
toggleGuide.addEventListener("click", toggleRunGuide);

async function load() {
  if (commandPending) return;
  const id = ++loadId;
  refresh.disabled = true;
  detail.hidden = true;
  detail.replaceChildren();
  try {
    const state = await getJson("/api/status");
    if (id !== loadId) return;
    lastStatus = state;
    wifiPaired = state.wifi?.paired || [];
    usbConnected = (state.devices || []).length > 0;
    renderStatus(state);
    renderDevices(state.devices || []);
    renderWifi();
    updateScreen(state.screen);
  } catch (error) {
    if (id !== loadId) return;
    setPill(pillConnection, "Offline", "bad");
    workspace.dataset.visualState = "error";
    document.querySelector("#connection-entry")?.setAttribute("data-state", "error");
    updateIslandLabel();
    placeholderTitle.textContent = "Connection unavailable";
    placeholderHint.textContent = error.message;
    placeholderAction.textContent = "Connection options";
    placeholderAction.dataset.mode = "connect";
    placeholderAction.disabled = false;
    placeholderAction.hidden = false;
    appleDevicesStore.hidden = true;
    statusNote.textContent = error.message;
    statusNote.className = "warn";
  } finally {
    if (id === loadId) refresh.disabled = false;
  }
}

function renderPills(state) {
  const driver = state.driver || {};
  const connected = (state.devices || []).length > 0;
  const overWifi = transport === "wifi" && wifiPaired.length > 0;
  const phase = state.screen?.phase;
  const screenError = state.screen?.error || "";
  const noDeviceReminder = /^Connect the iPhone first(?:[.,]|$)/.test(screenError);
  const error = state.error || (noDeviceReminder ? "" : screenError);
  const setupRequired = !driver.ready || state.developerMode === false;
  const ready = (connected || overWifi) && !setupRequired && !error;
  const busy = phase === "starting" || phase === "stopping";
  showScreen.disabled = !(connected || overWifi) || setupRequired || busy || phase === "running";
  const visualState = phase === "running" ? "live" : busy ? "connecting" : error ? "error" : setupRequired ? "setup" : ready ? "ready" : "disconnected";
  workspace.dataset.visualState = visualState;
  appleDevicesStore.hidden = !((visualState === "error" || visualState === "setup") &&
    (state.usbServiceUnavailable || driver.ready === false));
  screenNote.hidden = noDeviceReminder && phase !== "running";
  document.querySelector("#connection-entry")?.setAttribute("data-state", visualState);
  if (phase !== "running") {
    placeholderTitle.textContent = busy ? (phase === "stopping" ? "Stopping…" : "Connecting…") : visualState === "error" ? "Connection needs attention" : visualState === "setup" ? "Finish setup" : ready ? "Ready to mirror" : "Your iPhone awaits.";
    placeholderHint.textContent = visualState === "connecting" ? (state.screen?.note || "Keep your iPhone unlocked.") : error || (ready ? "Your device is ready to show on this screen." : !driver.ready ? "Apple Devices is needed to connect." : state.developerMode === false ? "Turn on Developer Mode on your iPhone." : overWifi ? "Choose Wi‑Fi to begin." : "Mirror your screen here over USB or Wi‑Fi.");
    placeholderAction.textContent = ready ? "Start mirroring" : visualState === "error" || visualState === "setup" ? "Connection options" : "Connect iPhone";
    placeholderAction.dataset.mode = ready ? "start" : "connect";
    placeholderAction.disabled = visualState === "connecting";
    placeholderAction.hidden = visualState === "connecting";
  }
  if (state.screen?.phase === "running") {
    setPill(pillConnection, state.screen.transport === "wifi" ? "Mirroring · Wi‑Fi" : "Mirroring", "ok");
  } else if (phase === "stopping") {
    setPill(pillConnection, "Stopping…", "warn");
  } else if (error) {
    setPill(pillConnection, "Connection issue", "bad");
  } else if (phase === "starting") {
    setPill(pillConnection, "Connecting…", "warn");
  } else if (!driver.ready) {
    setPill(pillConnection, "Setup required", "warn");
  } else if (state.developerMode === false) {
    setPill(pillConnection, "Developer Mode off", "warn");
  } else if (overWifi) {
    setPill(pillConnection, "Wi‑Fi paired", "ok");
  } else if (!connected) {
    setPill(pillConnection, "Not connected", "");
  } else {
    setPill(pillConnection, "Ready to mirror", "ok");
  }

  if (!connected) {
    pillDevice.hidden = true;
    pillDevice.textContent = "Wi‑Fi";
    updateIslandLabel();
    return;
  }
  pillDevice.hidden = false;
  const count = state.devices.length;
  pillDevice.textContent = count === 1 ? "1 device · USB" : `${count} devices`;
  updateIslandLabel();
}

function updateIslandLabel() {
  const entry = document.querySelector("#connection-entry");
  if (entry) entry.setAttribute("aria-label", `${pillConnection.textContent}${pillDevice.hidden ? "" : `, ${pillDevice.textContent}`}. Open connection settings`);
}

function setPill(el, text, tone) {
  el.textContent = text;
  el.className = "pill" + (tone ? ` pill-${tone}` : "");
}

function renderStatus(state) {
  const library = state.library || {};
  const driver = state.driver || {};
  statusList.replaceChildren(
    ...row("Client", library.ready ? "ready" : "missing", library.ready),
    ...row("USB service", driver.ready ? "running" : "missing", driver.ready),
    ...row("Developer Mode", state.developerMode === false ? "off" : state.developerMode ? "on" : "—", state.developerMode !== false),
  );
  const connected = (state.devices || []).length > 0;
  if (state.developerMode === false) {
    statusNote.textContent =
      "Turn on Developer Mode on the iPhone (Settings → Privacy & Security), restart, then mirror again.";
    return;
  }
  statusNote.textContent =
    state.error ||
    (connected ? "Device connected. Press Start mirroring." : driver.detail) ||
    "";
  statusNote.className = state.error || !driver.ready ? "warn" : "";
  if (!connected && (state.wifi?.paired || []).length) {
    statusNote.textContent = "No cable. Choose Wi‑Fi, keep the iPhone unlocked on the same network, and press Start mirroring.";
    statusNote.className = "";
  }
}

function renderDevices(list) {
  devicesEl.replaceChildren();
  if (!list.length && transport === "wifi" && wifiPaired.length) {
    list = wifiPaired.map((udid) => ({ udid, connection: "Wi‑Fi", wifiOnly: true }));
  }
  if (!list.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "No iPhone detected.";
    devicesEl.append(item);
    selectedUdid = null;
    window.PaneAppearance?.setDevice(null);
    return;
  }
  if (list.length === 1) selectedUdid = list[0].udid;
  if (selectedUdid && !list.some((device) => device.udid === selectedUdid)) selectedUdid = null;
  window.PaneAppearance?.setDevice(knownProductTypes.get(selectedUdid) || null);

  for (const device of list) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.className = "device" + (device.udid === selectedUdid ? " selected" : "");
    button.type = "button";
    const name = document.createElement("span");
    name.className = "device-name";
    name.textContent = device.udid.slice(0, 8) + "…";
    const meta = document.createElement("span");
    meta.className = "device-meta";
    meta.textContent = device.connection || "USB";
    button.append(name, meta);
    button.addEventListener("click", () => {
      selectedUdid = device.udid;
      window.PaneAppearance?.setDevice(knownProductTypes.get(selectedUdid) || null);
      devicesEl.querySelectorAll(".device").forEach((el) => el.classList.remove("selected"));
      button.classList.add("selected");
      if (!device.wifiOnly) openDevice(device.udid);
      renderWifi();
    });
    item.append(button);
    devicesEl.append(item);
  }
  if (list.length === 1 && !list[0].wifiOnly) openDevice(list[0].udid);
}

async function openDevice(udid) {
  const id = loadId;
  detail.hidden = false;
  detail.textContent = "Reading device…";
  try {
    const device = await getJson(`/api/devices/${encodeURIComponent(udid)}`);
    if (id !== loadId || udid !== selectedUdid) return;
    renderDetail(device);
    window.PaneDock?.layout();
    if (device.info?.DeviceName) {
      pillDevice.hidden = false;
      pillDevice.textContent = device.info.DeviceName;
      updateIslandLabel();
    }
  } catch (error) {
    if (id === loadId && udid === selectedUdid) detail.textContent = error.message;
  }
}

function renderDetail(device) {
  detail.replaceChildren();
  if (device.udid && typeof device.info?.ProductType === "string") {
    knownProductTypes.set(device.udid, device.info.ProductType);
  }
  window.PaneAppearance?.setDevice(device.info?.ProductType);
  const title = document.createElement("h3");
  title.textContent = device.info?.DeviceName || "iPhone";
  detail.append(title);
  if (device.error) {
    const note = document.createElement("p");
    note.className = "warn";
    note.textContent = device.error;
    detail.append(note);
  }
  const list = document.createElement("dl");
  list.className = "kv";
  const labels = {
    ProductType: "Model",
    ProductVersion: "iOS",
    BuildVersion: "Build",
  };
  for (const [key, label] of Object.entries(labels)) {
    if (device.info && device.info[key] != null) list.append(...row(label, String(device.info[key]), true));
  }
  if (list.childElementCount) detail.append(list);
}

function updateScreen(screen, watch = true) {
  phase = screen.phase;
  renderScreen(screen);
  renderPills({ ...lastStatus, screen });
  window.clearInterval(screenTimer);
  if (watch && ["starting", "running", "stopping"].includes(phase)) watchScreen();
}

function renderScreen(screen) {
  const stopping = screen.phase === "stopping";
  const active = stopping || screen.phase === "starting" || screen.phase === "running";
  stopScreen.hidden = !active;
  stopScreen.disabled = stopping;
  stopScreen.textContent = stopping ? "Stopping…" : screen.phase === "starting" ? "Cancel connection" : "Stop mirroring";
  resetHint.hidden = screen.phase !== "running";
  showScreen.hidden = active;
  refresh.hidden = active;
  if (screen.iosMajor != null) lastScreenIosMajor = screen.iosMajor;
  const mirroring = screen.phase === "running";
  if (mirroring) {
    workspace.classList.add("is-live");
    phoneShell.classList.add("live");
    remotePanel.hidden = false;
    restartScreen.hidden = false;
    kbToggle.hidden = false;
    screenNote.textContent = "Mirroring — use Connection → Stop mirroring to reset a lost connection.";
    screenNote.className = "";
    showScreen.textContent = "Mirroring…";
    showScreen.disabled = true;
    const mirrorSrc = mirrorPageUrl(screen);
    const src = screenView.getAttribute("src") || "";
    if (!src.includes("/mirror.html")) {
      screenView.src = mirrorSrc;
    }
    screenView.hidden = false;
    const compactName = document.querySelector("#compact-device-name");
    if (compactName && screen.transport) {
      compactName.textContent = `iPhone (${screen.transport === "wifi" ? "Wi-Fi" : "Cable"})`;
    }
    return;
  }

  if (workspace.classList.contains("is-live")) {
    keyboard.releaseAll();
    recording = false;
    window.PaneDock?.setRecording(false);
    showToolNote("");
  }
  workspace.classList.remove("is-live");
  lastScreenIosMajor = null;
  restartScreen.disabled = false;
  phoneShell.classList.remove("live");
  window.PaneAppearance?.clearDisplay();
  remotePanel.hidden = true;
  restartScreen.hidden = true;
  kbToggle.hidden = true;
  screenView.hidden = true;
  if (screenView.getAttribute("src") !== "about:blank") screenView.src = "about:blank";
  showScreen.textContent = "Start mirroring";
  showScreen.disabled = false;

  if (stopping || screen.phase === "starting") {
    screenNote.textContent = screen.note || "Starting stream… keep the iPhone unlocked.";
    screenNote.className = "";
    showScreen.disabled = true;
    showScreen.textContent = "Connecting…";
    return;
  }
  if (screen.error) {
    screenNote.textContent = screen.error;
    screenNote.className = "warn";
    return;
  }
  screenNote.textContent = "";
  screenNote.className = "";
}

// Invalidate outstanding discovery, polling and soft-restart callbacks before
// changing sessions. A late reply must never restore the old iframe or input.
function beginScreenChange() {
  commandPending = true;
  ++loadId;
  refresh.disabled = false;
  window.clearInterval(screenTimer);
  return ++screenEpoch;
}

async function showPhone() {
  if (["starting", "running", "stopping"].includes(phase)) return;
  const epoch = beginScreenChange();
  updateScreen({ phase: "starting" }, false);
  try {
    startRequest = postJson("/api/screen", { udid: selectedUdid, transport }, window.AbortSignal?.timeout(8000));
    const screen = await startRequest;
    if (epoch === screenEpoch) updateScreen(screen);
  } catch (error) {
    if (epoch === screenEpoch) updateScreen({ phase: "error", error: error.message });
  } finally {
    startRequest = null;
    if (epoch === screenEpoch) commandPending = false;
  }
}

async function stopMirror() {
  if (phase === "stopping") return;
  const epoch = beginScreenChange();
  phase = "stopping";
  stopScreen.disabled = true;
  if (recording) {
    stopScreen.textContent = "Saving recording…";
    // Give the iframe time to download its clip. A frozen frame must not block Stop.
    await new Promise(resolve => {
      const timer = window.setTimeout(resolve, 2000);
      recordingSaved = () => { window.clearTimeout(timer); resolve(); };
      mirrorMessage("stop-recording");
    });
    recordingSaved = null;
  }
  updateScreen({ phase: "stopping", note: "Resetting the device connection…" }, false);
  try {
    // The Start handler reserves a worker immediately. Serialize a fast Cancel
    // behind that response so it cannot race ahead of the original POST.
    if (startRequest) await startRequest.catch(() => {});
    const screen = await postJson("/api/screen/stop", {}, window.AbortSignal?.timeout(8000));
    if (epoch !== screenEpoch) return;
    commandPending = false;
    updateScreen(screen);
    if (screen.phase === "idle") load();
  } catch (error) {
    if (epoch !== screenEpoch) return;
    commandPending = false;
    showToolNote("Could not stop mirroring. " + error.message);
    stopScreen.disabled = false;
    stopScreen.textContent = "Retry stop";
    phase = "unknown";
    load();
  }
}

function watchScreen() {
  let pending = false;
  const epoch = screenEpoch;
  const timer = window.setInterval(async () => {
    if (pending) return;
    pending = true;
    try {
      const screen = await getJson("/api/screen");
      if (epoch !== screenEpoch || timer !== screenTimer) return;
      if (screen.phase === phase && phase === "running") return;
      const changed = screen.phase !== phase;
      updateScreen(screen);
      if (changed && screen.phase !== "stopping") load();
    } catch (error) {
      if (epoch === screenEpoch && timer === screenTimer) screenNote.textContent = error.message;
    } finally {
      pending = false;
    }
  }, phase === "running" ? 2500 : 750);
  screenTimer = timer;
}

function row(label, value, ok) {
  const term = document.createElement("dt");
  term.textContent = label;
  const data = document.createElement("dd");
  data.textContent = value;
  if (ok === true) data.className = "ok";
  if (ok === false) data.className = "warn";
  return [term, data];
}

async function getJson(url) {
  const response = await fetch(url);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

async function postJson(url, payload, signal) {
  const response = await fetch(url, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function mirrorMessage(cmd, extra = {}) {
  if (!screenView.contentWindow || screenView.hidden) return;
  screenView.contentWindow.postMessage({ source: "handset", cmd, ...extra }, window.location.origin);
}

window.addEventListener("message", (e) => {
  if (screenView.hidden || e.source !== screenView.contentWindow || e.origin !== window.location.origin) return;
  if (e.data?.source !== "handset-mirror") return;
  if ("landscape" in e.data) {
    window.PaneAppearance?.setDisplay(e.data.width, e.data.height, e.data.side);
  }
  if ("recording" in e.data) {
    recording = Boolean(e.data.recording);
    window.PaneDock?.setRecording(recording);
    if (!recording) recordingSaved?.();
  }
  if (typeof e.data.note === "string") showToolNote(e.data.note);
});

let toolNoteTimer = 0;
function showToolNote(text) {
  const note = document.querySelector("#tool-note");
  if (!note) return;
  clearTimeout(toolNoteTimer);
  note.hidden = !text;
  note.textContent = text || "";
  if (text) toolNoteTimer = setTimeout(() => { note.hidden = true; }, 5000);
}

function reloadMirrorIframe() {
  if (screenView.hidden) return;
  const epoch = screenEpoch;
  const stamp = `t=${Date.now()}`;
  screenView.src = "about:blank";
  requestAnimationFrame(() => {
    if (screenView.hidden || epoch !== screenEpoch) return;
    const base = mirrorPageUrl({ iosMajor: lastScreenIosMajor });
    const sep = base.includes("?") ? "&" : "?";
    screenView.src = `${base}${sep}${stamp}`;
  });
}

async function restartMirror() {
  if (phase !== "running") return;
  const epoch = screenEpoch;
  restartScreen.disabled = true;
  screenNote.textContent = "Restarting screen… keep the iPhone unlocked.";
  screenNote.className = "";
  try {
    const result = await postJson("/api/screen/restart", { udid: selectedUdid });
    if (epoch !== screenEpoch || phase !== "running") return;
    if (result.error) throw new Error(result.error);
    if (result.phase && result.phase !== "running") {
      updateScreen(result);
      load();
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
    if (epoch !== screenEpoch || phase !== "running") return;
    reloadMirrorIframe();
    screenNote.textContent = "Restart sent — waiting for picture…";
    window.setTimeout(() => {
      if (epoch === screenEpoch && phase === "running") {
        screenNote.textContent = "Still no picture? Stop mirroring, then start again.";
      }
    }, 4000);
  } catch (error) {
    if (epoch === screenEpoch && phase === "running") {
      screenNote.textContent = error.message;
      screenNote.className = "warn";
    }
  } finally {
    if (epoch === screenEpoch) restartScreen.disabled = false;
  }
}

async function mirrorPost(path, payload) {
  if (phase !== "running") return;
  try {
    await fetch(`${MIRROR_API}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (_) {}
}

async function swipe(direction) {
  const yMid = 32768;
  const xStart = direction === "left" ? 60000 : 5000;
  const xEnd = direction === "left" ? 5000 : 60000;
  const steps = 10;
  const dt = 20;
  await mirrorPost("/touch", { type: "contact", x: xStart, y: yMid });
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(xStart + (xEnd - xStart) * (i / steps));
    await new Promise((r) => setTimeout(r, dt));
    await mirrorPost("/touch", { type: "contact", x, y: yMid });
  }
  await mirrorPost("/touch", { type: "release", x: xEnd, y: yMid });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Coordinates are HID units (0..65535). iOS only treats a swipe as a system
// gesture when the contact starts on the very edge of the screen.
const GESTURES = {
  notifications: { from: [16000, 0], to: [16000, 42000], steps: 12, dt: 16 },
  control: { from: [58000, 0], to: [58000, 42000], steps: 12, dt: 16 },
};

// A swipe-up injected over USB is too slow for iOS to treat as the Home
// gesture, so Home and the app switcher use the Home button instead.
async function pressHome(times) {
  for (let i = 0; i < times; i++) {
    if (i) await sleep(120);
    await mirrorPost("/button", { name: "home", state: "press" });
  }
}

async function gesture(name) {
  if (name === "home") return pressHome(1);
  if (name === "switcher") return pressHome(2);
  const g = GESTURES[name];
  if (!g) return;
  const [x0, y0] = g.from;
  const [x1, y1] = g.to;
  await mirrorPost("/touch", { type: "contact", x: x0, y: y0 });
  for (let i = 1; i <= g.steps; i++) {
    await sleep(g.dt);
    const t = i / g.steps;
    await mirrorPost("/touch", {
      type: "contact",
      x: Math.round(x0 + (x1 - x0) * t),
      y: Math.round(y0 + (y1 - y0) * t),
    });
  }
  if (g.hold) {
    await sleep(g.hold);
    await mirrorPost("/touch", { type: "contact", x: x1, y: y1 });
  }
  await mirrorPost("/touch", { type: "release", x: x1, y: y1 });
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
    return;
  }
  phoneScreen.requestFullscreen?.().catch(() => {});
}

window.handsetKeyboardOn = true;

function setKeyboard(on) {
  window.handsetKeyboardOn = on;
  kbToggle.setAttribute("aria-pressed", String(on));
  kbToggle.textContent = `⌨ Keyboard → iPhone: ${on ? "On" : "Off"}`;
  kbToggle.classList.toggle("is-on", on);
  if (!on) keyboard.releaseAll();
  window.PaneDock?.refresh();
}

const keyboard = window.HandsetKeys.attach({
  post: (payload) => mirrorPost("/key", payload),
  enabled: () => window.handsetKeyboardOn && workspace.classList.contains("is-live"),
});

const COMPACT_SIZE = { width: 440, height: 890 };
const STANDARD_SIZE = { width: 1280, height: 860 };

function postWindow(action, size = {}) {
  return fetch(`/api/window/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(size),
  }).catch(() => {});
}

function setCompact(enable) {
  const on = document.body.classList.toggle("is-compact", enable);
  document.documentElement.classList.toggle("is-compact", on);
  const toggleCompact = document.querySelector("#toggle-compact");
  const compactBtn = document.querySelector("#compact-btn");
  const compactBar = document.querySelector("#compact-bar");
  if (toggleCompact) {
    toggleCompact.textContent = on ? "Expanded" : "Compact";
    toggleCompact.title = on ? "Return to full layout" : "Compact window layout";
  }
  if (compactBtn) {
    compactBtn.textContent = on ? "Expanded" : "Compact";
  }
  if (compactBar) compactBar.hidden = !on;
  const size = on ? COMPACT_SIZE : STANDARD_SIZE;
  postWindow("resize", size);
  window.PaneDock?.layout();
}

// Pane Audio listens on the local network, so it starts only once the user
// opens its panel; Pane remembers that for later launches.
async function enableAirPlay() {
  try {
    await postJson("/api/airplay/enable", {});
  } catch (_) {}
}

async function refreshAirPlayUi() {
  const btn = document.querySelector("#compact-audio");
  const note = document.querySelector("#audio-popup-note");
  if (!btn) return;
  try {
    const data = await getJson("/api/airplay/status");
    window.PaneDock?.setAudio(Boolean(data.connected));
    btn.classList.toggle("is-connected", Boolean(data.connected));
    btn.classList.toggle("is-unavailable", !data.available);
    if (!data.available) {
      btn.title = "AirPlay receiver not installed";
      if (note) {
        note.hidden = false;
        note.textContent =
          "Pane Audio is not bundled in this build. Place Shairport4w at %LOCALAPPDATA%\\Pane\\bin\\shairport.exe (or handset/bin/shairport.exe when running from source) to enable it.";
      }
    } else if (data.connected) {
      btn.title = "Audio streaming via Pane Audio";
      if (note) note.hidden = true;
    } else {
      btn.title = "Set up AirPlay audio (click for steps)";
      if (note) note.hidden = true;
    }
  } catch (_) {}
}

function wireRemoteControls() {
  const toggleCompact = () => setCompact(!document.body.classList.contains("is-compact"));
  document.querySelector("#toggle-compact")?.addEventListener("click", toggleCompact);
  document.querySelector("#compact-close")?.addEventListener("click", () => setCompact(false));
  document.querySelector("#compact-min")?.addEventListener("click", () => postWindow("minimize"));
  document.querySelector("#compact-expand")?.addEventListener("click", toggleFullscreen);
  document.querySelector("#win-min")?.addEventListener("click", () => postWindow("minimize"));
  document.querySelector("#win-close")?.addEventListener("click", () => postWindow("close"));

  const audioPopup = document.querySelector("#audio-popup");
  const openAudio = async (e) => {
    e?.preventDefault?.();
    await enableAirPlay();
    await refreshAirPlayUi();
    if (audioPopup) audioPopup.hidden = false;
  };
  document.querySelector("#compact-audio")?.addEventListener("click", openAudio);
  const closeAudio = () => {
    if (audioPopup) audioPopup.hidden = true;
  };
  document.querySelector("#audio-popup-close")?.addEventListener("click", closeAudio);
  document.querySelector("#audio-popup-ok")?.addEventListener("click", closeAudio);
  document.addEventListener("click", (e) => {
    if (audioPopup && !audioPopup.hidden && !e.target.closest("#audio-popup, #compact-audio")) {
      closeAudio();
    }
  });
  setInterval(refreshAirPlayUi, 4000);
  refreshAirPlayUi();

  const startDrag = (el) => {
    if (!el) return;
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.target.closest("button, a, input, select, textarea")) return;
      postWindow("drag");
    });
  };
  startDrag(document.querySelector(".bar-drag"));

  setKeyboard(true);
  // A focused button would swallow Space and Enter instead of typing them.
  document.addEventListener("pointerup", (e) => {
    const btn = e.target.closest?.("button");
    if (btn) btn.blur();
  });
  document.querySelector("#fs-exit")?.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", () => {
    const btn = document.querySelector("#fullscreen");
    if (btn) btn.textContent = document.fullscreenElement ? "Exit" : "Full screen";
  });
  document.querySelectorAll(".iphone-key[data-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.dataset.btn;
      if (name) mirrorPost("/button", { name, state: "press" });
    });
  });
}

window.PaneActions = {
  gesture, swipe, mirrorMessage, mirrorPost, syncClipboard, setKeyboard,
  toggleFullscreen, setCompact, load, showPhone, restartMirror, stopMirror,
  refreshAirPlayUi, enableAirPlay, postWindow, toggleRunGuide,
};

async function syncClipboard(direction) {
  showToolNote("");
  try {
    const body = await postJson("/api/clipboard", { direction });
    if (!body.ok) {
      showToolNote(body.error || "Clipboard failed.");
      return;
    }
    showToolNote(direction === "to-device" ? "Copied to the iPhone." : "Copied to Windows.");
  } catch (error) {
    showToolNote(error.message || "Clipboard failed.");
  }
}

load();
