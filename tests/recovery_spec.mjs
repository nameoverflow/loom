import test from "node:test";
import assert from "node:assert/strict";
import { loadLoomWeb } from "../ui/web/js_bridge.mjs";
const { NodeRuntime, selectColdStartNode, directProfile, effectiveFallbackUrl } = await loadLoomWeb();

const profile = { mode: "paired", node_id: "ln1_" + "a".repeat(52),
  device_id: "ld1_" + "b".repeat(52), policy: "direct_only" };
function mount(t) {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  const rt = new NodeRuntime(profile, 1, { shell: "https://shell.example" });
  const dc = { readyState: "open", send() {}, close() { this.readyState = "closed"; } };
  const peer = { auth: { caps: { boot_id: "boot" } }, path: { type: "lan-webrtc", rtt: 1 },
    dc, pc: { getStats: async () => new Map() }, close() { dc.close(); } };
  t.after(() => { rt.close(); delete globalThis.window; delete globalThis.document; });
  return {rt, peer, dc};
}
test("hidden tab parks retries, visible and pageshow share one dial, offline only after grace", async t => {
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const {rt, peer, dc} = mount(t);
  await rt.connect({}, peer);
  let attempts = 0;
  rt.attach = async () => { attempts++; throw Error("unavailable"); };
  document.hidden = true;
  dc.onclose();
  assert.equal(rt.status, "connecting");
  t.mock.timers.tick(2500);
  await Promise.resolve();
  assert.equal(attempts, 0);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pageshow"));
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(rt.status, "connecting");
  t.mock.timers.tick(16000);
  await Promise.resolve();
  assert.equal(rt.status, "offline");
  window.dispatchEvent(new Event("online"));
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(attempts, 3);
  rt.close();
  t.mock.timers.tick(600000);
  assert.equal(attempts, 3);
});
test("a single failed read does not mark a healthy peer offline or replay a write", async t => {
  const {rt,peer} = mount(t);
  let calls = 0;
  peer.send = async () => { calls++; throw Error("slow"); };
  await rt.connect({},peer);
  await assert.rejects(rt.request("/api/state"));
  assert.equal(rt.status, "lan-webrtc");
  const before = calls;
  await assert.rejects(rt.request("/api/tasks", {method:"POST"}), {code:"RESULT_UNCONFIRMED"});
  assert.equal(calls, before + 1);
});
test("same-mount immutable media coalesces, explicit reload bypasses and SSE headers survive", async t => {
  const {rt,peer} = mount(t);
  let calls = 0;
  peer.send = async (path,init) => {
    if (path.startsWith("/api/events")) {
      assert.equal(new Headers(init.headers).get("Last-Event-ID"), "123");
      return new Response("");
    }
    calls++;
    return new Response("abc",{headers:{"cache-control":"private, immutable"}});
  };
  await rt.connect({}, peer);
  const key = "/api/artifacts/upload_photo.jpg";
  await Promise.all([rt.resource(key), rt.resource(key)]);
  await rt.resource(key);
  assert.equal(calls,1);
  await rt.resource(key + "?_r=2");
  assert.equal(calls,2);
  await rt.subscribe("/api/events", {headers:{"Last-Event-ID":"123"}});
});

test("selectColdStartNode skips picker for last active or single node and opens picker when empty or revoked", () => {
  const p1 = { mode: "paired", node_id: "ln1_" + "a".repeat(52), device_id: "ld1_" + "a".repeat(52), policy: "direct_only" };
  const p2 = { mode: "paired", node_id: "ln1_" + "b".repeat(52), device_id: "ld1_" + "b".repeat(52), policy: "direct_only" };
  const legAuth = { ...directProfile("https://lan.example", "LAN", "https://shell.example"), auth_required: true };
  const legOpen = { ...directProfile("https://open.example", "Open", "https://shell.example"), auth_required: false };
  const emb = directProfile("https://local.example", "Local", "https://local.example", true);

  // Zero saved nodes -> picker
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: "", rows: [] }), null);
  // Single paired node on cold start (sessionSelected=null, no durableSelected) -> direct entry
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: "", rows: [p1] }), p1);
  // Multiple paired nodes with durable last active node -> direct entry to last active
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: p2.node_id, rows: [p1, p2] }), p2);
  // Multiple paired nodes with no last active -> picker
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: "", rows: [p1, p2] }), null);
  // Explicit same-tab logout (sessionSelected="") -> picker
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: "", durableSelected: p1.node_id, rows: [p1] }), null);
  // Revoked / missing paired keys -> picker
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: p1.node_id, rows: [p1], hasPairedKeys: () => false }), null);
  // Legacy requiring ephemeral token -> picker; tokenless legacy -> direct entry
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: legAuth.node_id, rows: [legAuth] }), null);
  assert.equal(selectColdStartNode({ mode: "standalone", embedded: false, sessionSelected: null, durableSelected: "", rows: [legOpen] }), legOpen);
  // Embedded local node -> direct entry
  assert.equal(selectColdStartNode({ mode: "embedded", embedded: true, sessionSelected: null, durableSelected: "", rows: [emb] }), emb);
});

test("connectBackground and connectBackgroundHttp mount immediately, tolerate cold offline, and recover via retryNow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  // 1. Paired background cold start: starts connecting immediately, flips offline after 12s grace, retries >6 times, recovers on retryNow
  const rt = new NodeRuntime(profile, 1, { shell: "https://shell.example" });
  const statuses = [];
  rt.onStatus = (s) => statuses.push(s);
  let attempts = 0;
  let shouldSucceed = false;
  let connectedCaps = null;
  rt.onConnected = (caps) => { connectedCaps = caps; };
  const fakeKeys = { signing: { type: "private" }, decrypt: { type: "private" } };
  const origAttach = rt.attach.bind(rt);
  rt.attach = async (keys) => {
    attempts++;
    if (!shouldSucceed) throw Object.assign(new Error("offline"), { code: "OFFLINE" });
    const dc = { readyState: "open", send() {}, close() { this.readyState = "closed"; } };
    const peer = { auth: { caps: { boot_id: "b2", direct_url: "" } }, path: { type: "p2p-webrtc", rtt: 12 }, dc, pc: { getStats: async () => new Map() }, close() { dc.close(); } };
    return origAttach(keys, peer);
  };
  rt.connectBackground(fakeKeys);
  assert.equal(rt.status, "connecting");
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(rt.status, "connecting");
  t.mock.timers.tick(12500);
  await Promise.resolve();
  assert.equal(rt.status, "offline");
  shouldSucceed = true;
  rt.retryNow();
  t.mock.timers.tick(1);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(rt.status, "p2p-webrtc");
  assert.equal(connectedCaps?.boot_id, "b2");
  rt.close();

  // 2. Embedded/legacy background HTTP cold start: transient error stays connecting/offline without throwing, recovers when node comes back
  let httpUp = false;
  const embProfile = directProfile("http://127.0.0.1:7420", "Local", "http://127.0.0.1:7420", true);
  const httpRt = new NodeRuntime(embProfile, 2, {
    shell: "http://127.0.0.1:7420",
    embedded: true,
    fetchImpl: async (url) => {
      if (!httpUp) throw new TypeError("connection refused");
      if (url.endsWith("/capabilities")) return new Response(null, { status: 404 });
      if (url.endsWith("/auth/status")) return Response.json({ required: false, authenticated: true });
      return Response.json({ version: 1, tasks: [] });
    },
  });
  httpRt.connectBackgroundHttp("");
  assert.equal(httpRt.status, "connecting");
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(httpRt.status, "connecting");
  t.mock.timers.tick(12500);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(httpRt.status, "offline");
  httpUp = true;
  httpRt.retryNow();
  t.mock.timers.tick(1);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(httpRt.status, "direct");

  // Cold-start watchers must continue to supervise an already-mounted node.
  window.dispatchEvent(new Event("offline"));
  assert.equal(httpRt.status, "connecting");
  window.dispatchEvent(new Event("online"));
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(httpRt.status, "direct");

  // A broken request without navigator events also needs a recovery read.
  httpUp = false;
  await assert.rejects(httpRt.request("/api/uploads/sessions", { method: "POST" }),
    { code: "RESULT_UNCONFIRMED" });
  assert.equal(httpRt.status, "connecting");
  httpUp = true;
  t.mock.timers.tick(1500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(httpRt.status, "direct");
  httpRt.close();
});

test("clearing the active fallback retires it before another request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const origin = "https://old.example";
  const rt = new NodeRuntime({ ...profile, fallback_url: origin }, 1, { shell: "https://shell.example" });
  t.after(() => rt.close());
  let closed = 0;
  const peer = {
    path: { type: "fallback-https", rtt: 9 },
    auth: { caps: { boot_id: "a", fallback_url: origin } },
    send: async () => Response.json({ version: 1 }),
    close: () => closed++,
  };
  await rt.connect({}, peer);
  rt.setFallbackUrl("");
  assert.equal(closed, 1);
  assert.equal(rt.profile.fallback_url, "");
  assert.equal(effectiveFallbackUrl(rt.profile, peer.auth.caps), "");
  assert.equal(effectiveFallbackUrl(profile, peer.auth.caps), origin);
  assert.equal(rt.status, "connecting");
  await assert.rejects(rt.request("/api/state"), { code: "OFFLINE" });
});
