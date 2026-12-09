#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const p2pPath = path.resolve(__dirname, "../ui/web/p2p.js");
const p2pCode = fs.readFileSync(p2pPath, "utf8");

function encodeFrame(meta, payloadBytes) {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const plen = payloadBytes ? payloadBytes.byteLength : 0;
  const out = new Uint8Array(4 + metaBytes.byteLength + plen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, metaBytes.byteLength, false);
  out.set(metaBytes, 4);
  if (plen > 0) out.set(payloadBytes, 4 + metaBytes.byteLength);
  return out;
}

function decodeFrame(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const mlen = new DataView(u8.buffer, u8.byteOffset, 4).getUint32(0, false);
  const meta = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + mlen)));
  const payload = u8.subarray(4 + mlen);
  return { meta, payload };
}

function createHarness() {
  let now = 1000000;
  let nextTimerId = 1;
  const timers = new Map();

  const vSetTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { id, at: now + Math.max(0, delay), interval: null, fn });
    return id;
  };
  const vClearTimeout = (id) => {
    timers.delete(id);
  };
  const vSetInterval = (fn, delay = 10) => {
    const id = nextTimerId++;
    const step = Math.max(1, delay);
    timers.set(id, { id, at: now + step, interval: step, fn });
    return id;
  };
  const vClearInterval = (id) => {
    timers.delete(id);
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 12; i++) {
      await Promise.resolve();
    }
  };
  const advanceTime = async (ms) => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) {
          next = t;
        }
      }
      if (!next) break;
      now = next.at;
      if (next.interval !== null) {
        next.at = now + next.interval;
      } else {
        timers.delete(next.id);
      }
      next.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  const sentFrames = [];
  const nativeCalls = [];
  let activeDc = null;
  let activePc = null;
  let nativeResponseFactory = (input, init) =>
    new Response(JSON.stringify({ via: "relay", url: String(input) }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  class MockDataChannel {
    constructor(label) {
      this.label = label;
      this.binaryType = "arraybuffer";
      this.readyState = "connecting";
      this.bufferedAmount = 0;
      this.bufferedAmountLowThreshold = 0;
      this.listeners = new Map();
      this.onopen = null;
      this.onclose = null;
      this.onerror = null;
      this.onmessage = null;
      this.onbufferedamountlow = null;
      this.autoQueue = false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      const s = this.listeners.get(type);
      if (s) s.delete(fn);
    }
    dispatch(type, ev = {}) {
      const prop = this["on" + type];
      if (typeof prop === "function") prop(ev);
      const s = this.listeners.get(type);
      if (s) {
        for (const fn of Array.from(s)) fn(ev);
      }
    }
    send(data) {
      if (this.readyState !== "open") throw new Error("dc not open");
      const frame = decodeFrame(data);
      sentFrames.push({ dc: this, frame, rawLen: data.byteLength });
      if (this.autoQueue && frame.meta.t !== "abort" && frame.meta.t !== "ping") {
        this.bufferedAmount += data.byteLength;
      }
    }
    close() {
      if (this.readyState === "closed") return;
      this.readyState = "closed";
      this.dispatch("close", {});
    }
    open() {
      this.readyState = "open";
      this.dispatch("open", {});
    }
    emitLow(nextBuffered) {
      this.bufferedAmount = nextBuffered;
      this.dispatch("bufferedamountlow", {});
    }
    emitServerFrame(meta, payloadBytes) {
      const buf = encodeFrame(meta, payloadBytes);
      this.dispatch("message", { data: buf });
    }
  }

  class MockRTCPeerConnection {
    constructor() {
      this.iceGatheringState = "complete";
      this.iceConnectionState = "new";
      this.localDescription = { sdp: "v=0-offer" };
      this.listeners = new Map();
      activePc = this;
    }
    createDataChannel(label) {
      activeDc = new MockDataChannel(label);
      return activeDc;
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0-offer" };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription() {}
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      const s = this.listeners.get(type);
      if (s) s.delete(fn);
    }
    close() {
      this.iceConnectionState = "closed";
    }
  }

  const nativeFetch = async (input, init) => {
    const u = String(input);
    nativeCalls.push({ url: u, init });
    if (u === "/api/p2p/signal") {
      return new Response(JSON.stringify({ sdp: "v=0-answer", peerId: "peer1", srflx: "1.2.3.4:5555" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return nativeResponseFactory(input, init);
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const ctx = {
    console,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Headers,
    Response,
    ReadableStream,
    DOMException,
    URL,
    URLSearchParams,
    AbortController,
    Map,
    Set,
    Promise,
    Error,
    Math,
    JSON,
    Date: { now: () => now },
    performance: { now: () => now },
    setTimeout: vSetTimeout,
    clearTimeout: vClearTimeout,
    setInterval: vSetInterval,
    clearInterval: vClearInterval,
    location: {
      href: "https://loom.example.test/",
      origin: "https://loom.example.test",
      hostname: "loom.example.test",
      search: "",
    },
    document: {
      hidden: false,
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, new Set());
        docListeners.get(t).add(fn);
      },
    },
    window: null,
    RTCPeerConnection: MockRTCPeerConnection,
  };
  ctx.window = {
    fetch: nativeFetch,
    RTCPeerConnection: MockRTCPeerConnection,
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
  };
  ctx.globalThis = ctx;

  vm.runInNewContext(p2pCode, ctx, { filename: "p2p.js" });

  return {
    ctx,
    get dc() { return activeDc; },
    get pc() { return activePc; },
    sentFrames,
    nativeCalls,
    timers,
    advanceTime,
    flushMicrotasks,
    setNativeResponseFactory: (fn) => { nativeResponseFactory = fn; },
    connectAndOpen: async () => {
      await advanceTime(200);
      assert.ok(activeDc, "expected DataChannel to be created");
      activeDc.open();
      await flushMicrotasks();
      assert.equal(ctx.window.__loomP2P.isReady(), true);
      sentFrames.length = 0; // clear initial ping
    },
  };
}

async function testBackpressurePauseAndResume() {
  const h = createHarness();
  await h.connectAndOpen();
  const dc = h.dc;
  assert.equal(dc.bufferedAmountLowThreshold, 262144);

  // Pre-fill bufferedAmount to exactly 1 MiB high-water mark before sending > 32 KiB body
  dc.bufferedAmount = 1048576;
  dc.autoQueue = false;

  const payload = new Uint8Array(96 * 1024); // 96 KiB -> req + 2 req_c + req_e
  for (let i = 0; i < payload.length; i++) payload[i] = i & 255;

  let resolved = false;
  const p = h.ctx.window.fetch("/api/upload", {
    method: "POST",
    body: payload,
  }).then((res) => {
    resolved = true;
    return res;
  });
  await h.flushMicrotasks();

  // MUST pause without sending any frame while bufferedAmount >= 1048576!
  assert.equal(h.sentFrames.length, 0, "must pause before sending when bufferedAmount >= 1 MiB");
  assert.equal(resolved, false);

  // Drain buffer below low threshold (256 KiB) -> chunk 0 goes out, then suppose buffer spikes again mid-upload
  dc.emitLow(131072);
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 3 + 1, "all 3 data chunks + req_e sent when buffer stayed low");
  assert.equal(h.sentFrames[0].frame.meta.t, "req");
  assert.equal(h.sentFrames[1].frame.meta.t, "req_c");
  assert.equal(h.sentFrames[2].frame.meta.t, "req_c");
  assert.equal(h.sentFrames[3].frame.meta.t, "req_e");

  // Reconstruct uploaded bytes and verify exact integrity
  const reqId = h.sentFrames[0].frame.meta.id;
  const got = Buffer.concat([
    Buffer.from(h.sentFrames[0].frame.payload),
    Buffer.from(h.sentFrames[1].frame.payload),
    Buffer.from(h.sentFrames[2].frame.payload),
  ]);
  assert.equal(got.length, payload.length);
  assert.ok(got.equals(Buffer.from(payload)));

  // Now test mid-upload backpressure spike (send chunk 0, spike >= 1 MiB, pause chunk 1, drain, finish)
  h.sentFrames.length = 0;
  dc.bufferedAmount = 0;
  let stepCount = 0;
  const origSend = dc.send.bind(dc);
  dc.send = (data) => {
    origSend(data);
    stepCount++;
    if (stepCount === 1) {
      dc.bufferedAmount = 1048576; // spike right after first chunk!
    }
  };
  const p2 = h.ctx.window.fetch("/api/upload2", { method: "POST", body: payload });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 1, "must pause after chunk 0 when bufferedAmount hits 1 MiB");
  dc.emitLow(200000);
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 4, "must resume remaining req_c + req_e after bufferedamountlow");
  const reqId2 = h.sentFrames[0].frame.meta.id;

  // Complete both requests
  dc.emitServerFrame({ t: "res", id: reqId, status: 200, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", id: reqId });
  dc.emitServerFrame({ t: "res", id: reqId2, status: 200, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", id: reqId2 });
  const [r1, r2] = await Promise.all([p, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(h.nativeCalls.filter((c) => c.url !== "/api/p2p/signal").length, 0);
}

async function testAbortDuringBackpressure() {
  const h = createHarness();
  await h.connectAndOpen();
  const dc = h.dc;
  dc.bufferedAmount = 1048576;

  const ac = new AbortController();
  const p = h.ctx.window.fetch("/api/aborted-upload", {
    method: "POST",
    body: "hello",
    signal: ac.signal,
  });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 0);
  ac.abort();
  await assert.rejects(p, (err) => err && err.name === "AbortError");
  // Must NOT fall back to nativeFetch on user AbortError
  assert.equal(h.nativeCalls.filter((c) => c.url !== "/api/p2p/signal").length, 0);
}

async function testTeardownDuringBackpressureFallback() {
  const h = createHarness();
  await h.connectAndOpen();
  const dc = h.dc;
  dc.bufferedAmount = 1048576;

  const p = h.ctx.window.fetch("/api/teardown-during-bp", {
    method: "POST",
    body: "payload-data",
  });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 0);

  // Close DataChannel while paused in waitForBufferLow -> must fall back immediately to nativeFetch
  dc.close();
  const res = await p;
  const json = await res.json();
  assert.equal(json.via, "relay");
}

async function testTtfbSmallLargeSseAndConsecutiveTeardown() {
  const h = createHarness();
  await h.connectAndOpen();
  const dc = h.dc;

  // 1. Small request times out at 4500ms, sends abort frame, and seamlessly falls back to CF Tunnel!
  const pSmall = h.ctx.window.fetch("/api/state?space=main", { method: "GET" });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 1);
  const smallId = h.sentFrames[0].frame.meta.id;

  await h.advanceTime(4400);
  assert.equal(h.nativeCalls.filter((c) => c.url !== "/api/p2p/signal").length, 0, "must not timeout before 4500ms");

  await h.advanceTime(150); // total 4550ms -> TTFB timeout!
  const smallRes = await pSmall;
  const smallJson = await smallRes.json();
  assert.equal(smallJson.via, "relay", "timed-out P2P request must immediately fall back to relay");
  const abortFrames1 = h.sentFrames.filter((f) => f.frame.meta.t === "abort" && f.frame.meta.id === smallId);
  assert.equal(abortFrames1.length, 1, "must send abort frame to peer on TTFB timeout");
  assert.equal(h.ctx.window.__loomP2P.state.mode, "p2p", "1st timeout alone must NOT teardown");

  // 2. Receiving a pong (or valid res) resets consecutive TTFB timeout counter!
  dc.emitServerFrame({ t: "pong", ts: 1000000 });
  await h.flushMicrotasks();

  // 3. Large idempotent upload chunk (> 64 KiB) uses 15000ms TTFB timeout (survives 6000ms without timing out, times out at 15000ms!)
  h.sentFrames.length = 0;
  const bigBody = new Uint8Array(70 * 1024);
  const pLarge = h.ctx.window.fetch("/api/uploads/sessions/sess-1/chunks/0", { method: "PUT", body: bigBody });
  await h.flushMicrotasks();
  const largeId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(6000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/uploads/sessions/sess-1/chunks/0").length, 0, "large body must not timeout at 6s");
  dc.emitServerFrame({ t: "res", id: largeId, status: 201, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", id: largeId });
  const largeRes = await pLarge;
  assert.equal(largeRes.status, 201);

  // 4. SSE request must NOT trigger TTFB timeout even after 20s idle
  h.sentFrames.length = 0;
  const pSse = h.ctx.window.fetch("/api/events", { headers: { Accept: "text/event-stream" } });
  await h.flushMicrotasks();
  const sseId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(20000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/events").length, 0, "SSE must not TTFB timeout");
  dc.emitServerFrame({ t: "res", id: sseId, status: 200, headers: { "content-type": "text/event-stream" } });
  const sseRes = await pSse;
  assert.equal(sseRes.status, 200);
  // Cancel SSE cleanly
  try { await sseRes.body.cancel(); } catch (_) {}

  // 5. Two consecutive TTFB timeouts trigger teardown("p2p ttfb timeout", true)!
  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pFail1 = h.ctx.window.fetch("/api/hang-1");
  await h.flushMicrotasks();
  await h.advanceTime(4600);
  const rFail1 = await pFail1;
  assert.equal((await rFail1.json()).via, "relay");
  assert.equal(h.ctx.window.__loomP2P.state.mode, "p2p");

  const pFail2 = h.ctx.window.fetch("/api/hang-2");
  await h.flushMicrotasks();
  await h.advanceTime(4600);
  const rFail2 = await pFail2;
  assert.equal((await rFail2.json()).via, "relay");
  assert.equal(h.ctx.window.__loomP2P.state.mode, "relay", "2 consecutive TTFB timeouts must trigger teardown");
  assert.equal(h.ctx.window.__loomP2P.state.lastError, "p2p ttfb timeout");
  assert.equal(h.ctx.window.__loomP2P.isReady(), false);
}

async function testNonIdempotentPostSafetyAndConcurrentBackpressure() {
  const h = createHarness();
  await h.connectAndOpen();
  const dc = h.dc;

  // 1. Non-idempotent POST (/api/router/compact) already sent -> MUST NOT fast-timeout/replay at 4500ms or count toward teardown
  const pCompact = h.ctx.window.fetch("/api/router/compact", {
    method: "POST",
    body: JSON.stringify({ space: "main" }),
  });
  await h.flushMicrotasks();
  const compactId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(12000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/router/compact").length, 0, "non-idempotent POST must NOT replay over relay");
  assert.equal(h.sentFrames.filter((f) => f.frame.meta.t === "abort" && f.frame.meta.id === compactId).length, 0);
  assert.equal(h.ctx.window.__loomP2P.state.mode, "p2p");
  dc.emitServerFrame({ t: "res", id: compactId, status: 200, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", id: compactId });
  const compactRes = await pCompact;
  assert.equal(compactRes.status, 200);

  // 2. Idempotent POST /api/chat WITH client_msg_id DOES fast fallback after 4500ms;
  //    POST /api/chat WITHOUT client_msg_id does NOT!
  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pChatSafe = h.ctx.window.fetch("/api/chat", {
    method: "POST",
    body: JSON.stringify({ content: "hi", client_msg_id: "cmsg-1" }),
  });
  await h.flushMicrotasks();
  await h.advanceTime(4600);
  const rChatSafe = await pChatSafe;
  assert.equal((await rChatSafe.json()).via, "relay", "chat with client_msg_id must fast-fallback");
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/chat").length, 1);

  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pChatUnsafe = h.ctx.window.fetch("/api/chat", {
    method: "POST",
    body: JSON.stringify({ content: "hi" }),
  });
  await h.flushMicrotasks();
  const unsafeId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(6000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/chat").length, 0, "chat without client_msg_id must NOT fast-fallback");
  dc.emitServerFrame({ t: "res", id: unsafeId, status: 200, headers: {} });
  dc.emitServerFrame({ t: "res_e", id: unsafeId });
  assert.equal((await pChatUnsafe).status, 200);

  // 3. Non-idempotent POST failing in waitForBufferLow BEFORE send DOES fall back cleanly to relay
  dc.bufferedAmount = 1048576;
  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pTaskPreFail = h.ctx.window.fetch("/api/tasks", {
    method: "POST",
    body: JSON.stringify({ title: "T" }),
  });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 0);
  dc.close();
  const rTaskPreFail = await pTaskPreFail;
  assert.equal((await rTaskPreFail.json()).via, "relay", "unsent non-idempotent POST can fall back to relay");

  // 4. Two concurrent large uploads both blocked in waitForBufferLow both resume cleanly on bufferedamountlow!
  const h2 = createHarness();
  await h2.connectAndOpen();
  const dc2 = h2.dc;
  dc2.bufferedAmount = 1048576;
  const body1 = new Uint8Array(70 * 1024);
  const body2 = new Uint8Array(70 * 1024);
  const pUp1 = h2.ctx.window.fetch("/api/uploads/sessions/s1/chunks/0", { method: "PUT", body: body1 });
  const pUp2 = h2.ctx.window.fetch("/api/uploads/sessions/s1/chunks/1", { method: "PUT", body: body2 });
  await h2.flushMicrotasks();
  assert.equal(h2.sentFrames.length, 0, "both concurrent uploads must wait while bufferedAmount >= 1 MiB");

  dc2.emitLow(0);
  await h2.flushMicrotasks();
  const endFrames = h2.sentFrames.filter((f) => f.frame.meta.t === "req_e");
  assert.equal(endFrames.length, 2, "both concurrent paused uploads must complete sending on bufferedamountlow");
  for (const ef of endFrames) {
    dc2.emitServerFrame({ t: "res", id: ef.frame.meta.id, status: 200, headers: {} });
    dc2.emitServerFrame({ t: "res_e", id: ef.frame.meta.id });
  }
  const [resUp1, resUp2] = await Promise.all([pUp1, pUp2]);
  assert.equal(resUp1.status, 200);
  assert.equal(resUp2.status, 200);

  // 5. Non-idempotent POST that already sent full body (sentFull) must NOT replay if channel closes mid-response!
  const pTaskSent = h2.ctx.window.fetch("/api/tasks", {
    method: "POST",
    body: JSON.stringify({ title: "NoDup" }),
  });
  await h2.flushMicrotasks();
  h2.nativeCalls.length = 0;
  dc2.close();
  await assert.rejects(pTaskSent);
  assert.equal(h2.nativeCalls.filter((c) => c.url === "/api/tasks").length, 0, "already-sent non-idempotent POST must not replay on channel close");
}

await testBackpressurePauseAndResume();
await testAbortDuringBackpressure();
await testTeardownDuringBackpressureFallback();
await testTtfbSmallLargeSseAndConsecutiveTeardown();
await testNonIdempotentPostSafetyAndConcurrentBackpressure();
console.log("PASS: ui/web/p2p.js backpressure flow control + TTFB fast fallback + consecutive teardown + non-idempotent guard");
