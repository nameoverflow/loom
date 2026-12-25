import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { Miniflare } from "miniflare";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const workerSrc = fs.readFileSync(path.join(rootDir, "src/worker.mjs"), "utf8");
const glueSrc = fs.readFileSync(path.join(rootDir, "build/cf_signal.mjs"), "utf8");
const wasmBytes = fs.readFileSync(path.join(rootDir, "build/cf_signal.wasm"));
const wakeSrc = fs.readFileSync(path.join(__dirname, "wake.js"), "utf8");

const room = "i_" + "A".repeat(22);
const sid = "B".repeat(22);
const j = (o) => JSON.stringify(o, Object.keys(o).sort());

function baseModules(entrySrc, extra = []) {
  return [
    ...extra,
    { type: "ESModule", path: "worker.mjs", contents: workerSrc.replaceAll("../build/cf_signal.wasm", "./cf_signal.wasm").replaceAll("../build/cf_signal.mjs", "./cf_signal.mjs") },
    { type: "ESModule", path: "cf_signal.mjs", contents: glueSrc },
    { type: "CompiledWasm", path: "cf_signal.wasm", contents: wasmBytes },
  ];
}

async function deriveKeyId(prefix, rawEdPub) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", rawEdPub));
  let id = prefix;
  for (let i = 0; i < 256; i += 5) {
    id += "abcdefghijklmnopqrstuvwxyz234567"[
      (((hash[i >> 3] << 8) | (hash[(i >> 3) + 1] || 0)) >> (11 - (i % 8))) & 31
    ];
  }
  return id;
}

test("validFrame rejects extra fields, business, wrong stage and oversize", async (t) => {
  const wrapper = `
    import wasmMod from "./cf_signal.wasm";
    import * as glue from "./cf_signal.mjs";
    glue.instantiateSync(wasmMod);
    export default {
      async fetch(req) {
        const { frame, expected, room } = await req.json();
        return Response.json({ ok: glue.cf_valid_frame(JSON.stringify(frame), expected, room) });
      }
    };
  `;
  const mf = new Miniflare({
    modules: [
      { type: "ESModule", path: "entry.mjs", contents: wrapper },
      { type: "ESModule", path: "cf_signal.mjs", contents: glueSrc },
      { type: "CompiledWasm", path: "cf_signal.wasm", contents: wasmBytes },
    ],
    compatibilityDate: "2025-06-01",
  });
  t.after(() => mf.dispose());
  const check = async (frame, expected, rm = room) => {
    const r = await mf.dispatchFetch("https://signal.test/check", {
      method: "POST",
      body: JSON.stringify({ frame, expected, room: rm }),
    });
    return (await r.json()).ok;
  };
  for (const f of [
    { t: "req", id: 1 },
    { t: "pair.init", path: "/api/tasks" },
    { t: "answer", v: 1, sid, ct: "a".repeat(33000) },
  ]) {
    assert.equal(await check(f, "pair.init"), false);
  }
  const ed = "C".repeat(43);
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
  assert.equal(await check({ ...init, paths: ["dc"] }, "pair.init"), true);
  assert.equal(await check({ ...init, paths: ["quic"] }, "pair.init"), true);
  assert.equal(await check({ ...init, paths: ["relay"] }, "pair.init"), true);
  for (const paths of [["dc", "quic"], ["turn"], ["https"]]) {
    assert.equal(await check({ ...init, paths }, "pair.init"), false);
  }
});

test("hibernating Room restores bind, join and frame order across wakeups", { timeout: 15000 }, async (t) => {
  const mf = new Miniflare({
    modules: [
      { type: "ESModule", path: "wake.mjs", contents: wakeSrc },
      ...baseModules(workerSrc),
    ],
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
    compatibilityDate: "2025-06-01",
  });
  t.after(() => mf.dispose());
  const api = (p) => mf.dispatchFetch("https://signal.test" + p);
  assert.equal((await api("/api/state")).status, 404);
  assert.deepEqual(await (await api("/")).json(), await (await api("/v1/info")).json());
  assert.equal((await api("/v1/info")).status, 200);
  async function open(rm = room) {
    const { webSocket: ws } = await mf.dispatchFetch("https://signal.test/v1/ws?room=" + rm, {
      headers: { Upgrade: "websocket" },
    });
    ws.accept();
    const recv = async () => JSON.parse((await once(ws, "message"))[0].data);
    const { nonce, ws: id } = await recv();
    return { ws, recv, base: { nonce, ws: id, v: 1, room: rm } };
  }
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const ed = Buffer.from(rawPub).toString("base64url");
  const nodeId = await deriveKeyId("ln1_", rawPub);
  const devKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const devId = await deriveKeyId("ld1_", new Uint8Array(await crypto.subtle.exportKey("raw", devKeys.publicKey)));

  async function bind(rm = room) {
    const n = await open(rm);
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

  // Same verified node key re-binding MUST immediately evict the old host socket (code 4000).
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
  c.ws.send(j(init));
  assert.deepEqual(await rebind.recv(), init);

  // Full 4-step invite handshake completion closes device cleanly with 1000.
  const accept = {
    t: "pair.accept",
    sid,
    v: 1,
    ed,
    x: ed,
    rid: room.slice(2),
    node: nodeId,
    s: sid,
    prev: ed,
    exp: Math.floor(Date.now() / 1000) + 60,
    sig: "A".repeat(86),
    mac: ed,
    c: sid,
  };
  rebind.ws.send(j(accept));
  assert.deepEqual(await c.recv(), accept);
  const offer = {
    t: "offer",
    v: 1,
    sid,
    from: devId,
    to: nodeId,
    prev: ed,
    enc: ed,
    exp: Math.floor(Date.now() / 1000) + 60,
    ct: "x".repeat(32),
    sig: "A".repeat(86),
  };
  c.ws.send(j(offer));
  assert.deepEqual(await rebind.recv(), offer);
  const answer = {
    t: "answer",
    v: 1,
    sid,
    from: nodeId,
    to: devId,
    prev: ed,
    enc: ed,
    exp: Math.floor(Date.now() / 1000) + 60,
    ct: "y".repeat(32),
    sig: "A".repeat(86),
  };
  const cDone = once(c.ws, "close");
  rebind.ws.send(j(answer));
  assert.deepEqual(await c.recv(), answer);
  assert.equal((await cDone)[0].code, 1000);

  // Out-of-order duplicate pair.init closes with 1008.
  const sid2 = "E".repeat(22);
  const c2 = await open();
  c2.ws.send(j({ ...c2.base, t: "join", sid: sid2 }));
  assert.equal((await c2.recv()).t, "joined");
  const init2 = { ...init, sid: sid2 };
  c2.ws.send(j(init2));
  assert.deepEqual(await rebind.recv(), init2);
  c2.ws.send(j(init2));
  assert.equal((await once(c2.ws, "close"))[0].code, 1008);
  rebind.ws.close();

  // Node room (`ln1_...`) starts directly at offer (step 2) with prev="".
  const nr = await bind(nodeId);
  assert.equal((await nr.recv()).t, "bound");
  const nc = await open(nodeId);
  const sid3 = "F".repeat(22);
  nc.ws.send(j({ ...nc.base, t: "join", sid: sid3 }));
  assert.equal((await nc.recv()).t, "joined");
  const nOffer = { ...offer, sid: sid3, prev: "" };
  nc.ws.send(j(nOffer));
  assert.deepEqual(await nr.recv(), nOffer);
  const nAnswer = { ...answer, sid: sid3 };
  const ncDone = once(nc.ws, "close");
  nr.ws.send(j(nAnswer));
  assert.deepEqual(await nc.recv(), nAnswer);
  assert.equal((await ncDone)[0].code, 1000);
  nr.ws.close();
});

test("edge rate limit, origin and query allowlist before allocation", async (t) => {
  const wrapper = `
    import worker from "./worker.mjs";
    let rooms = 0;
    export default {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/__rooms") return Response.json({ rooms });
        const env = {
          ORIGINS: "https://client.test",
          ROOM: { idFromName() { rooms++; throw new Error("unexpected ROOM allocation"); } },
          UPGRADES: { limit: async () => ({ success: false }) },
        };
        return worker.fetch(req, env);
      }
    };
  `;
  const mf = new Miniflare({
    modules: [
      { type: "ESModule", path: "entry.mjs", contents: wrapper },
      ...baseModules(workerSrc),
    ],
    compatibilityDate: "2025-06-01",
  });
  t.after(() => mf.dispose());
  const call = (origin, suffix = "") =>
    mf.dispatchFetch("https://signal.test/v1/ws?room=" + room + suffix, {
      headers: { Upgrade: "websocket", Origin: origin },
    });
  assert.equal((await call("https://wrong.test")).status, 403);
  assert.equal((await call("https://client.test", "&other=1")).status, 404);
  const r = await call("https://client.test");
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("Retry-After"), "60");
  assert.equal((await (await mf.dispatchFetch("https://signal.test/__rooms")).json()).rooms, 0);
});

test("unbound socket expires and oversized or binary frames close", { timeout: 30000 }, async (t) => {
  const mf = new Miniflare({
    modules: baseModules(workerSrc),
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
    compatibilityDate: "2025-06-01",
  });
  t.after(() => mf.dispose());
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
  while (pending.readyState === WebSocket.OPEN && Date.now() - start < 15000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 9000 && elapsed < 15000, "challenge closed after " + elapsed + "ms");
  assert.equal((await expired)[0].code, 1008);
});

test("sleeping node has no repeating alarm and expires from runtime pong time", async (t) => {
  const wrapper = `
    import { Room } from "./worker.mjs";
    export default {
      async fetch() {
        const origNow = Date.now;
        let fakeNow = 100000;
        Date.now = () => fakeNow;
        try {
          const saved = { phase: "node", room: ${JSON.stringify(room)}, policy: {}, deadline: 90000 };
          let closed = false, alarms = 0, pairOk = false;
          const ws = { deserializeAttachment: () => saved, serializeAttachment() {}, close() { closed = true; } };
          const ctx = {
            storage: { async setAlarm() { alarms++; } },
            getWebSockets: () => [ws],
            getWebSocketAutoResponseTimestamp: () => new Date(95000),
            setWebSocketAutoResponse(pair) { pairOk = pair.request === '{"t":"ping"}' && pair.response === '{"t":"pong"}'; },
          };
          await new Room(ctx).alarm();
          const mid = { alarms, closed, pairOk };
          fakeNow = 185000;
          await new Room(ctx).alarm();
          return Response.json({ mid, afterClosed: closed });
        } finally {
          Date.now = origNow;
        }
      }
    };
  `;
  const mf = new Miniflare({
    modules: [
      { type: "ESModule", path: "entry.mjs", contents: wrapper },
      ...baseModules(workerSrc),
    ],
    compatibilityDate: "2025-06-01",
  });
  t.after(() => mf.dispose());
  const res = await (await mf.dispatchFetch("https://signal.test/")).json();
  assert.equal(res.mid.pairOk, true);
  assert.equal(res.mid.alarms, 0);
  assert.equal(res.mid.closed, false);
  assert.equal(res.afterClosed, true);
});
