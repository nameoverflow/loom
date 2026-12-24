import test from "node:test";
import assert from "node:assert/strict";
import { validFrame } from "../room.js";
import { Miniflare } from "miniflare";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
const room = "i_" + "A".repeat(22);
const sid = "B".repeat(22);
const j = (o) => JSON.stringify(o, Object.keys(o).sort());
test("reject extra fields, business, wrong stage and oversize", () => {
  for (const f of [
    { t: "req", id: 1 },
    { t: "pair.init", path: "/api/tasks" },
    { t: "answer", v: 1, sid, ct: "a".repeat(33000) },
  ])
    assert.equal(validFrame(f, "pair.init", room), false);
});
test("hibernating Room restores bind, join and frame order across wakeups", { timeout: 8000 }, async (t) => {
  const mf = new Miniflare({
    workers: [
      {
        name: "signal",
        modules: true,
        modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
        scriptPath: fileURLToPath(new URL("./wake.js", import.meta.url)),
        durableObjects: { ROOM: { className: "Room", useSQLite: true } },
        compatibilityDate: "2025-06-01",
      },
    ],
  });
  t.after(() => mf.dispose());
  const api = (p) => mf.dispatchFetch("https://signal.test" + p);
  assert.equal((await api("/api/state")).status, 404);
  assert.deepEqual(await (await api("/")).json(), await (await api("/v1/info")).json());
  assert.equal((await api("/v1/info")).status, 200);
  async function open() {
    const { webSocket: ws } = await mf.dispatchFetch("https://signal.test/v1/ws?room=" + room, {
      headers: { Upgrade: "websocket" },
    });
    ws.accept();
    const recv = async () => JSON.parse((await once(ws, "message"))[0].data);
    const { nonce, ws: id } = await recv();
    return { ws, recv, base: { nonce, ws: id, v: 1, room } };
  }
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const ed = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
  async function bind() {
    const n = await open();
    const m = { ...n.base, t: "bind", role: "node", ed };
    const sig = Buffer.from(
      await crypto.subtle.sign("Ed25519", keys.privateKey, Buffer.from("loom/signal/1/bind\0" + j(m))),
    ).toString("base64url");
    n.ws.send(j({ ...m, sig }));
    return n;
  }
  const n = await bind();
  assert.equal((await n.recv()).t, "bound");
  n.ws.send(j({ t: "ping" }));
  assert.equal((await n.recv()).t, "pong");
  // Different Ed25519 key attempting to hijack an already-bound room MUST be rejected (1008).
  const otherKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const otherEd = Buffer.from(await crypto.subtle.exportKey("raw", otherKeys.publicKey)).toString("base64url");
  const hijack = await open();
  const hm = { ...hijack.base, t: "bind", role: "node", ed: otherEd };
  const hsig = Buffer.from(
    await crypto.subtle.sign("Ed25519", otherKeys.privateKey, Buffer.from("loom/signal/1/bind\0" + j(hm))),
  ).toString("base64url");
  hijack.ws.send(j({ ...hm, sig: hsig }));
  assert.equal((await once(hijack.ws, "close"))[0].code, 1008);
  // Same verified node key re-binding MUST immediately evict the old host socket (code 4000)
  // instead of locking the reconnecting daemon out for 90s.
  const oldClosed = once(n.ws, "close");
  const rebind = await bind();
  assert.equal((await rebind.recv()).t, "bound");
  assert.equal((await oldClosed)[0].code, 4000);
  const c = await open();
  c.ws.send(j({ ...c.base, t: "join", sid }));
  assert.equal((await c.recv()).t, "joined");
  const init = {
    t: "pair.init",
    sid,
    v: 1,
    ed,
    x: ed,
    paths: ["dc"],
    versions: [1],
    rid: room.slice(2),
    r: "wss://test.example/path",
    sig: "A".repeat(86),
    mac: ed,
    c: sid,
  };
  assert.equal(validFrame({ ...init, paths: ["quic"] }, "pair.init", room), true);
  assert.equal(validFrame({ ...init, paths: ["relay"] }, "pair.init", room), true);
  for (const paths of [["dc", "quic"], ["turn"], ["https"]])
    assert.equal(validFrame({ ...init, paths }, "pair.init", room), false);
  c.ws.send(j(init));
  assert.deepEqual(await rebind.recv(), init);
  c.ws.send(j(init));
  assert.equal((await once(c.ws, "close"))[0].code, 1008);
  rebind.ws.close();
});
test("edge rate limit, origin and query allowlist before allocation", async () => {
  const worker = (await import("../worker.js")).default;
  let rooms = 0;
  const env = {
    ORIGINS: "https://client.test",
    ROOM: {
      idFromName() {
        rooms++;
      },
    },
    UPGRADES: { limit: async () => ({ success: false }) },
  };
  const call = (origin, suffix = "") =>
    worker.fetch(
      new Request("https://signal.test/v1/ws?room=" + room + suffix, {
        headers: { Upgrade: "websocket", Origin: origin },
      }),
      env,
    );
  assert.equal((await call("https://wrong.test")).status, 403);
  assert.equal((await call("https://client.test", "&other=1")).status, 404);
  const r = await call("https://client.test");
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("Retry-After"), "60");
  assert.equal(rooms, 0);
});
test("unbound socket expires and oversized or binary frames close", { timeout: 30000 }, async (t) => {
  const mf = new Miniflare({
    modules: true,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    scriptPath: fileURLToPath(new URL("../worker.js", import.meta.url)),
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
    compatibilityDate: "2025-06-01",
  });
  t.after(() => mf.dispose());
  // Exercise the wire close frame directly, without the dispatchFetch socket proxy.
  const url = new URL("/v1/ws?room=" + room, await mf.ready);
  url.protocol = "ws:";
  const open = async () => {
    const ws = new WebSocket(url);
    await once(ws, "message");
    return ws;
  };
  const pending = await open();
  const start = Date.now();
  const expired = once(pending, "close");
  for (const [body, code] of [
    ["A".repeat(32769), 1009],
    [new Uint8Array([1]), 1008],
    ['{"t":"data"}', 1008],
  ]) {
    const ws = await open();
    const close = once(ws, "close");
    ws.send(body);
    assert.equal((await close)[0].code, code);
  }
  // The close frame changes readyState at 10s. Local workerd may keep the TCP
  // connection around for another 10s before Node dispatches the close event.
  while (pending.readyState === WebSocket.OPEN && Date.now() - start < 15000)
    await new Promise(resolve => setTimeout(resolve, 100));
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 9000 && elapsed < 15000, "challenge closed after " + elapsed + "ms");
  assert.equal((await expired)[0].code, 1008);
});

test("sleeping node has no repeating alarm and expires from runtime pong time", async t => {
  const { Room } = await import("../room.js");
  t.mock.timers.enable({apis: ["Date"], now: 100000});
  const saved = { phase: "node", room, policy: {}, deadline: 90000 };
  let closed = false, alarms = 0;
  const ws = { deserializeAttachment: () => saved, serializeAttachment() {}, close() { closed = true; } };
  const ctx = {
    storage: { async setAlarm() { alarms++; } },
    getWebSockets: () => [ws],
    getWebSocketAutoResponseTimestamp: () => new Date(95000),
    setWebSocketAutoResponse(pair) { assert.deepEqual([...pair], ['{"t":"ping"}', '{"t":"pong"}']); },
  };
  globalThis.WebSocketRequestResponsePair = Array;
  t.after(() => delete globalThis.WebSocketRequestResponsePair);
  await new Room(ctx).alarm();
  assert.equal(alarms, 0);
  assert.equal(closed, false);
  t.mock.timers.tick(85000);
  new Room(ctx).expire();
  assert.equal(closed, true);
});
