// SPDX-License-Identifier: GPL-3.0-only
// Run with node --test tests/stop-mirroring.test.js. No browser, server or device.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const vm = require("node:vm");

const web = (name) => readFileSync(join(__dirname, "../handset/web", name), "utf8");
const app = new vm.Script(web("app.js"), { filename: "app.js" });

function element() {
  const classes = new Set();
  return Object.assign(new EventTarget(), {
    dataset: {}, hidden: false, disabled: false,
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle(name, on = !classes.has(name)) {
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
    append() {}, replaceChildren() {},
    getAttribute(name) { return this[name]; },
    setAttribute(name, value) { this[name] = value; },
    click() {
      assert.ok(!this.hidden && !this.disabled, "expected an available button");
      this.dispatchEvent(new Event("click"));
    },
  });
}

// Exercise the application's real listeners against only the IDs in the page.
async function openPane(phase = "running") {
  const nodes = new Map();
  for (const [tag, id] of web("index.html").matchAll(/<[^>]+\sid="([^"]+)"[^>]*>/g)) {
    const node = element();
    node.hidden = /\shidden\b/.test(tag);
    nodes.set("#" + id, node);
  }
  const $ = selector => nodes.get(selector);
  const navigations = [];
  Object.defineProperty($("#screen-view"), "src", {
    get: () => navigations.at(-1),
    set: url => navigations.push(url),
  });
  const document = Object.assign(new EventTarget(), {
    querySelector: $, querySelectorAll: () => [], createElement: element,
    body: element(), documentElement: element(),
  });
  const intervals = new Set();
  const timers = new Set();
  const window = Object.assign(new EventTarget(), {
    location: { origin: "http://localhost" },
    HandsetKeys: { attach({ enabled }) { window.keysEnabled = enabled; return { releaseAll() {} }; } },
    setInterval: fn => { intervals.add(fn); return fn; },
    clearInterval: fn => intervals.delete(fn),
    setTimeout: fn => { timers.add(fn); return fn; },
    clearTimeout: fn => timers.delete(fn),
  });

  const state = { driver: { ready: true }, devices: [{ udid: "test-phone" }], screen: { phase } };
  const posts = [];
  const routes = {
    "GET /api/airplay/status": () => ({}),
    "GET /api/devices/test-phone": () => ({}),
    "GET /api/status": () => state,
    "GET /api/screen": () => state.screen,
    "POST /api/screen": () => (state.screen = { phase: "starting" }),
    "POST /api/screen/stop": () => (state.screen = { phase: "idle" }),
    "POST /api/screen/restart": () => ({ ok: true }),
  };
  async function fetch(url, { method = "GET", body } = {}) {
    if (method === "POST") posts.push([url, JSON.parse(body)]);
    const result = structuredClone(await routes[method + " " + url]());
    return { ok: true, json: async () => result };
  }

  app.runInNewContext({
    window, document, fetch, URLSearchParams, localStorage: { getItem() {}, setItem() {} },
    setInterval: window.setInterval, clearInterval: window.clearInterval,
    setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
    requestAnimationFrame: window.setTimeout,
  });
  await settle();
  const poll = async () => {
    for (const fn of [...intervals]) fn();
    await settle();
  };
  return { $, window, state, posts, routes, poll, navigations, timers };
}

test("STOP clears the live view, waits for teardown, and allows a fresh start", async () => {
  const { $, window, state, posts, routes, poll } = await openPane();
  const frame = $("#screen-view");
  const stop = $("#stop-mirroring");
  assert.match(frame.src, /^\/mirror\.html/);
  assert.equal(window.keysEnabled(), true);
  const shell = $("#phone-shell");
  shell.style = { setProperty() {} };
  shell.closest = () => null;
  window.PaneAppearance = require("../handset/web/appearance.js").createController({
    getElementById: id => $("#" + id),
    querySelector: () => ({ clientWidth: 900, clientHeight: 700 }),
  }, {
    addEventListener() {}, ResizeObserver: class { observe() {} }, requestAnimationFrame(fn) { fn(); },
  });
  frame.contentWindow = {};
  const rotate = () => window.dispatchEvent(Object.assign(new Event("message"), {
    source: frame.contentWindow, origin: window.location.origin,
    data: { source: "handset-mirror", landscape: true, width: 1920, height: 1080, side: "right" },
  }));
  rotate();
  assert.equal(shell.dataset.orientation, "right");

  routes["POST /api/screen/stop"] = () => (state.screen = { phase: "stopping" });
  stop.click();
  await settle();
  assert.deepEqual(posts, [["/api/screen/stop", {}]]);
  assert.equal(frame.hidden, true);
  assert.equal(frame.src, "about:blank");
  assert.equal(window.keysEnabled(), false);
  assert.equal(shell.dataset.orientation, "portrait");
  rotate();
  assert.equal(shell.dataset.orientation, "portrait", "ignore orientation from the stopped viewer");
  assert.ok(stop.disabled);
  assert.ok($("#show-screen").disabled);

  // The original device disconnected. Rediscovery should select the replacement.
  state.devices = [{ udid: "new-phone" }];
  routes["GET /api/devices/new-phone"] = () => ({});
  state.screen = { phase: "idle" };
  await poll();
  assert.equal($("#workspace").dataset.visualState, "ready");
  assert.ok(stop.hidden);
  $("#placeholder-action").click();
  await settle();
  assert.deepEqual(posts[1], ["/api/screen", { udid: "new-phone", transport: "usb" }]);
  state.screen = { phase: "running" };
  await poll();
  assert.equal(frame.hidden, false);
  assert.match(frame.src, /^\/mirror\.html/);
  assert.ok(!stop.hidden && !stop.disabled);
});

test("STOP during startup ignores a late running response from the previous poll", async () => {
  const { $, routes, poll, navigations } = await openPane("idle");
  $("#show-screen").click();
  await settle();
  let reply;
  routes["GET /api/screen"] = () => new Promise(resolve => { reply = resolve; });
  await poll();
  assert.equal(typeof reply, "function");
  $("#stop-mirroring").click();
  await settle();
  reply({ phase: "running" });
  await settle();
  // Even a temporary navigation would start a fresh stream request.
  assert.ok(navigations.every(url => url === "about:blank"));
  assert.equal($("#workspace").dataset.visualState, "ready");
  assert.ok(!$("#show-screen").disabled);
});

test("a pending Restart screen callback cannot reopen a stopped viewer", async () => {
  const { $, timers, posts, navigations } = await openPane();
  $("#restart-screen").click();
  await settle();
  assert.equal(posts[0][0], "/api/screen/restart");
  // Let the delay expire, leaving the iframe navigation queued for the next frame.
  for (const callback of [...timers]) {
    timers.delete(callback);
    callback();
  }
  await settle();
  assert.equal($("#screen-view").src, "about:blank");
  assert.ok(timers.size, "expected a queued restart callback");
  $("#stop-mirroring").click();
  await settle();
  const stoppedAt = navigations.length;
  for (const callback of [...timers]) callback();
  await settle();
  assert.ok(navigations.slice(stoppedAt).every(url => url === "about:blank"));
  assert.equal($("#workspace").dataset.visualState, "ready");
});

test("a failed stop and unreachable status leave STOP available to retry", async () => {
  const { $, routes } = await openPane();
  const saved = { ...routes };
  const offline = () => { throw new Error("offline"); };
  routes["POST /api/screen/stop"] = routes["GET /api/status"] = offline;
  $("#stop-mirroring").click();
  await settle();
  assert.equal($("#screen-view").src, "about:blank");
  assert.match($("#tool-note").textContent, /offline/);
  Object.assign(routes, saved);
  $("#stop-mirroring").click();
  await settle();
  assert.equal($("#workspace").dataset.visualState, "ready");
});

test("a fast Cancel waits for Start and blocks refresh from restoring the old view", async () => {
  const { $, window, routes, posts, navigations, state } = await openPane("idle");
  let reply;
  routes["POST /api/screen"] = () => new Promise(resolve => { reply = resolve; });
  $("#show-screen").click();
  $("#stop-mirroring").click();
  state.screen = { phase: "running" };
  await window.PaneActions.load();
  assert.equal(posts.length, 1);
  assert.ok(!navigations.some(url => url.startsWith("/mirror.html")));
  reply(state.screen);
  await settle();
  assert.equal(posts[1][0], "/api/screen/stop");
  assert.equal($("#workspace").dataset.visualState, "ready");
  assert.equal($("#screen-view").src, "about:blank");
});

test("a reported disconnect restores device scanning even if the phone is absent", async () => {
  const { $, state, poll } = await openPane();
  state.screen = { phase: "stopping" };
  await poll();
  assert.equal($("#screen-view").hidden, true);
  state.devices = [];
  state.screen = { phase: "idle" };
  await poll();
  assert.equal($("#workspace").dataset.visualState, "disconnected");
  assert.ok($("#show-screen").disabled);
  state.devices = [{ udid: "test-phone" }];
  $("#refresh").click();
  await settle();
  assert.ok(!$("#show-screen").disabled);
});

test("Stop requests a recording save, but a frozen iframe cannot prevent the reset", async () => {
  const { $, window, timers, posts } = await openPane();
  const messages = [];
  const source = { postMessage: message => messages.push(message.cmd) };
  $("#screen-view").contentWindow = source;
  window.dispatchEvent(Object.assign(new Event("message"), {
    source, origin: window.location.origin, data: { source: "handset-mirror", recording: true },
  }));
  $("#stop-mirroring").click();
  assert.deepEqual(messages, ["stop-recording"]);
  assert.equal(posts.length, 0);
  for (const callback of [...timers]) callback();
  await settle();
  assert.equal(posts[0][0], "/api/screen/stop");
  assert.equal($("#screen-view").src, "about:blank");
});
