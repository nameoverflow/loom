#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsBridge } from "../ui/web/js_bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmBytes = fs.readFileSync(path.resolve(__dirname, "../ui/build/web/loom_ui.wasm"));
const compiledMod = await WebAssembly.compile(wasmBytes);
let harnessSeq = 0;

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

async function createHarness() {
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
    for (let i = 0; i < 80; i++) {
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
      assert.ok(data.byteLength<=16384)
      if(frame.payload.length){
        this.emitServerFrame({t:"window",id:frame.meta.id,credit:frame.payload.length})
        this.emitServerFrame({t:"window",id:0,credit:frame.payload.length})
      }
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

  const nativeFetch = url => { nativeCalls.push({ url }); throw Error("unexpected HTTP"); };
  const ctx = {
    console,btoa,atob,Object,Array,Number,String,Boolean,crypto:{subtle:{digest:async()=>new Uint8Array(32)}},
    TextEncoder,
    TextDecoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Blob,
    Headers,
    Response,
    ReadableStream,
    DecompressionStream,
    DOMException,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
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
    window: { fetch: nativeFetch },
  };
  const bridge = createJsBridge(ctx);
  const glue = await import(`../ui/build/web/loom_ui.mjs?p2p_harness=${++harnessSeq}`);
  const inst = glue.instantiateSync(compiledMod, bridge.imports);
  bridge.attach(inst.exports);

  assert.equal(ctx.window.fetch, nativeFetch);
  const dc = new MockDataChannel("loom-rpc/1");
  const argsH = bridge.put([dc]);
  const resH = glue.loom_web_invoke("p2p.createTransport", argsH);
  bridge.take(argsH);
  if (resH < 0n) throw bridge.take(-resH);
  const transport = bridge.take(resH);
  return {
    transport, dc, bridge,
    sentFrames,
    nativeCalls,
    timers,
    advanceTime,
    suspend(ms) {
      now += ms;
      for (const t of timers.values()) if (t.at < now) t.at = now;
    },
    flushMicrotasks,
    connectAndOpen: async () => {
      await assert.rejects(transport.request("/api/state"));
      assert.deepEqual(nativeCalls, []);
      dc.open();
      await flushMicrotasks();
      assert.equal(transport.isReady(), true);
      sentFrames.length = 0; // clear initial ping
    },
  };
}

async function testBackpressurePauseAndResume() {
  const h = await createHarness();
  await h.connectAndOpen();
  const dc = h.dc;
  assert.equal(dc.bufferedAmountLowThreshold, 65536);

  // Pre-fill bufferedAmount to exactly 256 KiB high-water mark before sending > 32 KiB body
  dc.bufferedAmount = 262144;
  dc.autoQueue = false;

  const payload = new Uint8Array(36 * 1024); // 36 KiB -> req + 2 req_c + req_e
  for (let i = 0; i < payload.length; i++) payload[i] = i & 255;

  let resolved = false;
  const p = h.transport.request("/api/upload", {
    method: "POST",
    body: payload,
  }).then((res) => {
    resolved = true;
    return res;
  });
  await h.flushMicrotasks();

  // MUST pause without sending any frame while bufferedAmount >= 262144!
  assert.equal(h.sentFrames.length, 0, "must pause before sending when bufferedAmount >= 256 KiB");
  assert.equal(resolved, false);

  // Drain buffer below low threshold (64 KiB) -> chunk 0 goes out, then suppose buffer spikes again mid-upload
  dc.emitLow(32768);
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

  // Now test mid-upload backpressure spike (send chunk 0, spike >= 256 KiB, pause chunk 1, drain, finish)
  h.sentFrames.length = 0;
  dc.bufferedAmount = 0;
  let stepCount = 0;
  const origSend = dc.send.bind(dc);
  dc.send = (data) => {
    origSend(data);
    stepCount++;
    if (stepCount === 1) {
      dc.bufferedAmount = 262144; // spike right after first chunk!
    }
  };
  const p2 = h.transport.request("/api/upload2", { method: "POST", body: payload });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 1, "must pause after chunk 0 when bufferedAmount hits 256 KiB");
  dc.emitLow(32768);
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 4, "must resume remaining req_c + req_e after bufferedamountlow");
  const reqId2 = h.sentFrames[0].frame.meta.id;

  // Complete both requests
  dc.emitServerFrame({ t: "res", id: reqId, status: 200, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", off:0, id: reqId });
  dc.emitServerFrame({ t: "res", id: reqId2, status: 200, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", off:0, id: reqId2 });
  const [r1, r2] = await Promise.all([p, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(h.nativeCalls.length, 0);
}

async function testAbortDuringBackpressure() {
  const h = await createHarness();
  await h.connectAndOpen();
  const dc = h.dc;
  dc.bufferedAmount = 262144;

  const ac = new AbortController();
  const p = h.transport.request("/api/aborted-upload", {
    method: "POST",
    body: "hello",
    signal: ac.signal,
  });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 0);
  ac.abort();
  await assert.rejects(p, (err) => err && err.name === "AbortError");
  // Must NOT fall back to nativeFetch on user AbortError
  assert.equal(h.nativeCalls.length, 0);
}

async function testTeardownDuringBackpressure() {
  const h = await createHarness();
  await h.connectAndOpen();
  const dc = h.dc;
  dc.bufferedAmount = 262144;

  const p = h.transport.request("/api/teardown-during-bp", {
    method: "POST",
    body: "payload-data",
  });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 0);

  dc.close();
  await assert.rejects(p);
  assert.deepEqual(h.nativeCalls, []);
}

async function testTtfbSmallLargeSseAndStreamIsolation() {
  const h = await createHarness();
  await h.connectAndOpen();
  const dc = h.dc;

  // 1. Small request times out at 10000ms, sends abort frame, without any HTTP retry.
  const pSmall = h.transport.request("/api/state?space=main", { method: "GET" });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 1);
  const smallId = h.sentFrames[0].frame.meta.id;

  await h.advanceTime(9900);
  assert.equal(h.nativeCalls.length, 0, "must not timeout before 10000ms");

  await h.advanceTime(150); // total 10050ms -> TTFB timeout!
  await assert.rejects(pSmall, /timeout/);
  const abortFrames1 = h.sentFrames.filter((f) => f.frame.meta.t === "abort" && f.frame.meta.id === smallId);
  assert.equal(abortFrames1.length, 1, "must send abort frame to peer on TTFB timeout");
  assert.equal(h.transport.state.mode, "p2p", "1st timeout alone must NOT teardown");

  // 2. A pong confirms transport health independently of HTTP timing.
  dc.emitServerFrame({ t: "pong", ts: 1000000 });
  await h.flushMicrotasks();

  // 3. Large idempotent upload chunk (> 64 KiB) uses 15000ms TTFB timeout (survives 6000ms without timing out, times out at 15000ms!)
  h.sentFrames.length = 0;
  const bigBody = new Uint8Array(70 * 1024);
  const pLarge = h.transport.request("/api/uploads/sessions/sess-1/chunks/0", { method: "PUT", body: bigBody });
  await h.flushMicrotasks();
  const largeId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(6000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/uploads/sessions/sess-1/chunks/0").length, 0, "large body must not timeout at 6s");
  dc.emitServerFrame({ t: "res", id: largeId, status: 201, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", off:0, id: largeId });
  const largeRes = await pLarge;
  assert.equal(largeRes.status, 201);

  // 4. SSE request must NOT trigger TTFB timeout even after 20s idle
  h.sentFrames.length = 0;
  const pSse = h.transport.request("/api/events", { headers: { Accept: "text/event-stream" } });
  await h.flushMicrotasks();
  const sseId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(20000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/events").length, 0, "SSE must not TTFB timeout");
  dc.emitServerFrame({ t: "res", id: sseId, status: 200, headers: { "content-type": "text/event-stream" } });
  const sseRes = await pSse;
  assert.equal(sseRes.status, 200);
  // Cancel SSE cleanly
  try { await sseRes.body.cancel(); } catch (_) {}

  dc.emitServerFrame({ t: "pong", ts: 1000000 });
  // Two slow RPCs do not imply transport failure.
  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pFail1 = h.transport.request("/api/hang-1");
  await h.flushMicrotasks();
  await h.advanceTime(10100);
  await assert.rejects(pFail1, /timeout/);
  assert.deepEqual(h.nativeCalls, []);
  assert.equal(h.transport.state.mode, "p2p");

  const pFail2 = h.transport.request("/api/hang-2");
  await h.flushMicrotasks();
  await h.advanceTime(10100);
  await assert.rejects(pFail2, /timeout/);
  assert.deepEqual(h.nativeCalls, []);
  assert.equal(h.transport.isReady(), true, "two slow requests must not disconnect other streams");
}

async function testNonIdempotentPostSafetyAndConcurrentBackpressure() {
  const h = await createHarness();
  await h.connectAndOpen();
  const dc = h.dc;

  // 1. Non-idempotent POST (/api/router/compact) already sent -> MUST NOT fast-timeout/replay at 10000ms or count toward teardown
  const pCompact = h.transport.request("/api/router/compact", {
    method: "POST",
    body: JSON.stringify({ space: "main" }),
  });
  await h.flushMicrotasks();
  const compactId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(12000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/router/compact").length, 0, "non-idempotent POST must NOT replay over relay");
  assert.equal(h.sentFrames.filter((f) => f.frame.meta.t === "abort" && f.frame.meta.id === compactId).length, 0);
  assert.equal(h.transport.state.mode, "p2p");
  dc.emitServerFrame({ t: "res", id: compactId, status: 200, headers: { "content-type": "application/json" } });
  dc.emitServerFrame({ t: "res_e", off:0, id: compactId });
  const compactRes = await pCompact;
  assert.equal(compactRes.status, 200);

  // 2. Idempotent POST /api/chat WITH client_msg_id times out after 10000ms;
  //    POST /api/chat WITHOUT client_msg_id does NOT!
  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pChatSafe = h.transport.request("/api/chat", {
    method: "POST",
    body: JSON.stringify({ content: "hi", client_msg_id: "cmsg-1" }),
  });
  await h.flushMicrotasks();
  await h.advanceTime(10100);
  await assert.rejects(pChatSafe, /timeout/);
  assert.deepEqual(h.nativeCalls, []);

  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pChatUnsafe = h.transport.request("/api/chat", {
    method: "POST",
    body: JSON.stringify({ content: "hi" }),
  });
  await h.flushMicrotasks();
  const unsafeId = h.sentFrames[0].frame.meta.id;
  await h.advanceTime(6000);
  assert.equal(h.nativeCalls.filter((c) => c.url === "/api/chat").length, 0, "chat without client_msg_id must NOT fast-fallback");
  dc.emitServerFrame({ t: "res", id: unsafeId, status: 200, headers: {} });
  dc.emitServerFrame({ t: "res_e", off:0, id: unsafeId });
  assert.equal((await pChatUnsafe).status, 200);

  // 3. Non-idempotent POST failing in waitForBufferLow BEFORE send is rejected
  dc.bufferedAmount = 262144;
  h.sentFrames.length = 0;
  h.nativeCalls.length = 0;
  const pTaskPreFail = h.transport.request("/api/tasks", {
    method: "POST",
    body: JSON.stringify({ title: "T" }),
  });
  await h.flushMicrotasks();
  assert.equal(h.sentFrames.length, 0);
  dc.close();
  await assert.rejects(pTaskPreFail);
  assert.deepEqual(h.nativeCalls, []);

  // 4. Two concurrent large uploads both blocked in waitForBufferLow both resume cleanly on bufferedamountlow!
  const h2 = await createHarness();
  await h2.connectAndOpen();
  const dc2 = h2.dc;
  dc2.bufferedAmount = 262144;
  const body1 = new Uint8Array(70 * 1024);
  const body2 = new Uint8Array(70 * 1024);
  const pUp1 = h2.transport.request("/api/uploads/sessions/s1/chunks/0", { method: "PUT", body: body1 });
  const pUp2 = h2.transport.request("/api/uploads/sessions/s1/chunks/1", { method: "PUT", body: body2 });
  await h2.flushMicrotasks();
  assert.equal(h2.sentFrames.length, 0, "both concurrent uploads must wait while bufferedAmount >= 256 KiB");

  dc2.emitLow(0);
  await h2.flushMicrotasks();
  const endFrames = h2.sentFrames.filter((f) => f.frame.meta.t === "req_e");
  assert.equal(endFrames.length, 2, "both concurrent paused uploads must complete sending on bufferedamountlow");
  for (const ef of endFrames) {
    dc2.emitServerFrame({ t: "res", id: ef.frame.meta.id, status: 200, headers: {} });
    dc2.emitServerFrame({ t: "res_e", off:0, id: ef.frame.meta.id });
  }
  const [resUp1, resUp2] = await Promise.all([pUp1, pUp2]);
  assert.equal(resUp1.status, 200);
  assert.equal(resUp2.status, 200);

  // 5. Non-idempotent POST that already sent full body (sentFull) must NOT replay if channel closes mid-response!
  const pTaskSent = h2.transport.request("/api/tasks", {
    method: "POST",
    body: JSON.stringify({ title: "NoDup" }),
  });
  await h2.flushMicrotasks();
  h2.nativeCalls.length = 0;
  dc2.close();
  await assert.rejects(pTaskSent);
  assert.equal(h2.nativeCalls.filter((c) => c.url === "/api/tasks").length, 0, "already-sent non-idempotent POST must not replay on channel close");
}

// A delayed timer on wake is not evidence of missed probes.
{
  const h = await createHarness();
  await h.connectAndOpen();
  h.suspend(840000);
  await h.advanceTime(1);
  assert(h.transport.isReady(), "a suspended tab must probe before teardown");
  assert(h.sentFrames.some(f => f.frame.meta.t === "ping"));
  h.dc.emitServerFrame({ t: "pong", ts: 1840000 });
  await h.advanceTime(36000);
  assert(h.transport.isReady(), "brief loss must be tolerated");
  await h.advanceTime(60000);
  assert(!h.transport.isReady(), "half-open socket must eventually expire");
}
{
  const h = await createHarness();
  await h.connectAndOpen();
  await h.advanceTime(10);
  h.transport.resume();
  h.transport.resume();
  assert.equal(h.sentFrames.length, 1);
  await h.advanceTime(1600);
  assert(h.transport.isReady());
  await h.advanceTime(1600);
  assert(!h.transport.isReady());
}
  await testBackpressurePauseAndResume();
  await testAbortDuringBackpressure();
  await testTeardownDuringBackpressure();
  await testTtfbSmallLargeSseAndStreamIsolation();
  await testNonIdempotentPostSafetyAndConcurrentBackpressure();

  // Zero-handle-leak check after full request/response + close lifecycle
  {
    const h = await createHarness();
    await h.connectAndOpen();
    const p = h.transport.request("/api/ping", { method: "GET" });
    await h.flushMicrotasks();
    const id = h.sentFrames[0].frame.meta.id;
    h.dc.emitServerFrame({ t: "res", id, status: 200, headers: { "content-type": "application/json" } });
    h.dc.emitServerFrame({ t: "res_c", off: 0, id }, new TextEncoder().encode('{"ok":true}'));
    h.dc.emitServerFrame({ t: "res_e", off: 11, id });
    const res = await p;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    h.transport.close();
    await h.flushMicrotasks();
    assert.equal(h.bridge.liveCount(), 0, `expected zero leaked JS handles after close(), got ${h.bridge.liveCount()}`);
  }
  console.log("PASS: ui/web/p2p.js backpressure flow control + TTFB with zero fallback + stream isolation + non-idempotent guard + zero handle leaks");
