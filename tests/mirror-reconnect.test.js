// SPDX-License-Identifier: GPL-3.0-only
// Simulate a broken stream after the viewer has already received HTTP 200.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { setImmediate: settle } = require("node:timers/promises");
const vm = require("node:vm");

const viewer = new vm.Script(readFileSync(join(__dirname, "../handset/web/mirror.js"), "utf8"));

async function openViewer(...outcomes) {
  const timers = new Set();
  const window = Object.assign(new EventTarget(), {
    HandsetKeys: { attach() {} }, location: { search: "", origin: "http://localhost" },
    setInterval() {}, clearInterval() {},
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  window.parent = window;
  const status = {};
  const canvas = { getContext: () => ({ save() {}, translate() {}, drawImage() {}, restore() {} }) };
  const document = Object.assign(new EventTarget(), {
    body: new EventTarget(), getElementById: id => id === "c" ? canvas : status,
  });
  const requests = [], decoded = [], closed = [], cancelled = [];
  class VideoDecoder {
    static async isConfigSupported() { return { supported: true }; }
    constructor({ output }) { this.output = output; }
    configure(config) { this.state = "configured"; this.codec = config.codec; }
    close() { this.state = "closed"; closed.push(this.codec); }
    decode({ data }) {
      decoded.push([this.codec, data[0]]);
      this.output({ displayWidth: 1, displayHeight: 1, close() {} });
    }
  }
  let session = 0;
  async function fetch(url) {
    requests.push(url);
    if (url === "/mirror/codec") {
      const codec = "codec" + ++session;
      return { ok: true, json: async () => ({ codec, description: "AQ==" }) };
    }
    if (url !== "/mirror/stream.bin") throw Error("Unexpected request " + url);
    const id = session;
    const outcome = outcomes.shift();
    let first = true, finish;
    const reader = {
      async read() {
        if (first) {
          first = false;
          // One keyframe and a partial next header, which must not cross a reconnect.
          return { value: Uint8Array.of(0, 0, 0, 2, 0, id, 0, 0), done: false };
        }
        if (outcome === "eof") return { done: true };
        if (outcome === "reset") throw Error("connection reset");
        return new Promise(resolve => { finish = resolve; });
      },
      async cancel() { cancelled.push(id); finish?.({ done: true }); },
    };
    return { ok: true, body: { getReader: () => reader } };
  }
  viewer.runInNewContext({
    window, document, fetch, URLSearchParams, AbortController, atob, performance,
    VideoDecoder, EncodedVideoChunk: class { constructor({ data }) { this.data = data; } },
    requestAnimationFrame: fn => fn(), setTimeout: window.setTimeout,
  });
  await settle();
  async function retry() {
    assert.equal(timers.size, 1);
    const [next] = timers;
    timers.delete(next);
    next();
    await settle();
  }
  return { window, status, timers, requests, decoded, closed, cancelled, retry };
}

for (const failure of ["eof", "reset"]) {
  test("a mid-stream " + failure + " reopens video with fresh codec and framing", async () => {
    const v = await openViewer(failure);
    assert.match(v.status.textContent, /Reconnecting/);
    assert.deepEqual(v.closed, ["codec1"]);
    assert.deepEqual(v.cancelled, [1]);
    await v.retry();
    assert.deepEqual(v.requests, ["/mirror/codec", "/mirror/stream.bin", "/mirror/codec", "/mirror/stream.bin"]);
    assert.deepEqual(v.decoded, [["codec1", 1], ["codec2", 2]]);
    assert.equal(v.status.textContent, "Live");
    v.window.dispatchEvent(new Event("pagehide"));
    await settle();
    assert.deepEqual(v.closed, ["codec1", "codec2"]);
    assert.deepEqual(v.cancelled, [1, 2]);
    assert.equal(v.timers.size, 0);
  });
}

test("repeated short streams exhaust a bounded retry budget", async () => {
  const v = await openViewer("eof", "reset", "eof", "reset");
  for (let i = 0; i < 3; i++) await v.retry();
  assert.equal(v.timers.size, 0);
  assert.equal(v.closed.length, 4);
  assert.match(v.status.textContent, /Stop mirroring/);
});

test("an old retry callback cannot reopen a stopped viewer", async () => {
  const v = await openViewer("eof");
  const [stale] = v.timers;
  v.window.dispatchEvent(new Event("pagehide"));
  assert.equal(v.timers.size, 0);
  stale();
  await settle();
  assert.equal(v.requests.length, 2);
});
