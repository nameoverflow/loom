import test from "node:test";
import assert from "node:assert/strict";
import { NodeRuntime } from "../ui/web/nodes.mjs";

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
