import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const workerSrc = fs.readFileSync(path.join(rootDir, "src/worker.mjs"), "utf8");
const glueSrc = fs.readFileSync(path.join(rootDir, "build/cf_signal.mjs"), "utf8");
const wasmBytes = fs.readFileSync(path.join(rootDir, "build/cf_signal.wasm"));

const enc = new TextEncoder();
const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const b64urlDecode = (s) => {
  const pad = s.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((s.length + 3) % 4);
  return new Uint8Array(Buffer.from(pad, "base64"));
};

function canonicalJson(v) {
  if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return "[" + v.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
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

async function genEndpoint(prefix) {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const id = await deriveKeyId(prefix, rawPub);
  const ed = b64url(rawPub);
  const sign = async (domain, obj) => {
    const sig = await crypto.subtle.sign(
      "Ed25519",
      pair.privateKey,
      enc.encode(domain + "\0" + canonicalJson(obj)),
    );
    return b64url(sig);
  };
  return { id, ed, rawPub, privateKey: pair.privateKey, publicKey: pair.publicKey, sign };
}

function makeMiniflare(bindings, opts = {}) {
  const modules = [
    { type: "ESModule", path: "worker.mjs", contents: workerSrc.replaceAll("../build/cf_signal.wasm", "./cf_signal.wasm").replaceAll("../build/cf_signal.mjs", "./cf_signal.mjs") },
    { type: "ESModule", path: "cf_signal.mjs", contents: glueSrc },
    { type: "CompiledWasm", path: "cf_signal.wasm", contents: wasmBytes },
  ];
  if (opts.fakeNowSec !== undefined) {
    const wrapper = `
      import worker from "./worker.mjs";
      export default {
        async fetch(req, env) {
          const origNow = Date.now;
          Date.now = () => ${opts.fakeNowSec * 1000};
          try { return await worker.fetch(req, env); }
          finally { Date.now = origNow; }
        }
      };
    `;
    modules.unshift({ type: "ESModule", path: "entry.mjs", contents: wrapper });
  }
  return new Miniflare({
    modules,
    bindings,
    compatibilityDate: "2025-06-01",
  });
}

test("pure signaling default disables /relay/ticket and omits relay_urls from /v1/info", async (t) => {
  const mf = makeMiniflare({
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_URLS: "wss://relay.loomd.dev/v1/relay",
    RELAY_ALLOW_OWNERS: "ln1_dummy",
    RELAY_TICKET_SECRET: "super-secret-relay-hmac-key-32-bytes",
  });
  t.after(() => mf.dispose());

  const info = await (await mf.dispatchFetch("https://signal.loomd.dev/v1/info")).json();
  assert.equal("relay_urls" in info, false);
  for (const p of ["/relay/ticket", "/v1/relay/ticket"]) {
    const r = await mf.dispatchFetch("https://signal.loomd.dev" + p, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(r.status, 410);
    assert.equal((await r.json()).error, "RELAY_TICKETS_MOVED");
  }
});

test("/relay/ticket issues HMAC-SHA256 ticket for whitelisted node-signed request and enforces TTL clamp", async (t) => {
  const node = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = Math.floor(Date.now() / 1000);
  const base = {
    v: 1,
    src_node_id: dev.id,
    dst_node_id: node.id,
    signer: "dst",
    ed: node.ed,
    sid,
    ts: nowSec,
    ttl_s: 9999,
  };
  const sig = await node.sign("loom/relay/1/ticket_req", base);
  const secret = "super-secret-relay-hmac-key-32-bytes";
  const mf = makeMiniflare({
    LEGACY_RELAY_TICKETS: "true",
    RELAY_ALLOW_OWNERS: node.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: secret,
  });
  t.after(() => mf.dispose());

  const resp = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...base, sig }),
  });
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.relay_url, "wss://relay.loomd.dev/v1/relay");
  assert.equal(data.tier, "owner");
  assert.equal(data.alg, "hs256");
  assert.ok(data.exp >= nowSec + 595 && data.exp <= nowSec + 605);

  const parts = data.ticket.split(".");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "lrt1");
  const payloadStr = new TextDecoder().decode(b64urlDecode(parts[1]));
  const payload = JSON.parse(payloadStr);
  assert.equal(canonicalJson(payload), payloadStr);
  assert.equal(Object.keys(payload).sort().join(" "), "alg dst_node_id exp jti owner_id relay_url sid src_node_id tier v");
  assert.equal(payload.src_node_id, dev.id);
  assert.equal(payload.dst_node_id, node.id);
  assert.equal(payload.sid, sid);
  assert.equal(payload.tier, "owner");
  const hKey = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    "HMAC",
    hKey,
    b64urlDecode(parts[2]),
    enc.encode("loom/relay/1/ticket\0" + payloadStr),
  );
  assert.equal(ok, true);
});

test("/v1/relay/ticket rejects non-whitelisted node with 403 RELAY_NOT_WHITELISTED", async (t) => {
  const node = await genEndpoint("ln1_");
  const other = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = Math.floor(Date.now() / 1000);
  const base = {
    v: 1,
    src_node_id: dev.id,
    dst_node_id: node.id,
    signer: "dst",
    ed: node.ed,
    sid,
    ts: nowSec,
  };
  const sig = await node.sign("loom/relay/1/ticket_req", base);
  const mf = makeMiniflare({
    LEGACY_RELAY_TICKETS: "true",
    RELAY_ALLOW_OWNERS: other.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: "super-secret-relay-hmac-key-32-bytes",
  });
  t.after(() => mf.dispose());

  const resp = await mf.dispatchFetch("https://signal.loomd.dev/v1/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...base, sig }),
  });
  assert.equal(resp.status, 403);
  const data = await resp.json();
  assert.equal(data.error, "RELAY_NOT_WHITELISTED");
});

test("/relay/ticket enforces pair_proof for device-signed requests and supports Ed25519 signing + owner_id mapping", async (t) => {
  const node = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const attacker = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = 1766000000;

  const proofBase = {
    v: 1,
    node_id: node.id,
    node_ed: node.ed,
    device_id: dev.id,
    grant_epoch: 1,
    exp: nowSec + 3600,
  };
  const proofSig = await node.sign("loom/relay/1/pair_proof", proofBase);
  const pair_proof = { ...proofBase, sig: proofSig };

  const edPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", edPair.privateKey));
  const edSeed = pkcs8.slice(pkcs8.length - 32);

  const mf = makeMiniflare(
    {
      LEGACY_RELAY_TICKETS: "true",
      RELAY_ALLOW_OWNERS: "owner_alice",
      RELAY_NODE_OWNERS: `${node.id}:owner_alice`,
      RELAY_URL: "wss://relay.loomd.dev/v1/relay",
      RELAY_TICKET_ED25519_KEY: b64url(edSeed),
    },
    { fakeNowSec: nowSec },
  );
  t.after(() => mf.dispose());

  // 1. Missing pair_proof -> 403 RELAY_PAIRING_REQUIRED
  const noProofBase = { v: 1, src_node_id: dev.id, dst_node_id: node.id, signer: "src", ed: dev.ed, sid, ts: nowSec };
  const noProofSig = await dev.sign("loom/relay/1/ticket_req", noProofBase);
  const rNoProof = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...noProofBase, sig: noProofSig }),
  });
  assert.equal(rNoProof.status, 403);
  assert.equal((await rNoProof.json()).error, "RELAY_PAIRING_REQUIRED");

  // 2. Unpaired attacker trying to reuse dev's pair_proof -> 403 RELAY_PAIRING_REQUIRED
  const atkBase = { v: 1, src_node_id: attacker.id, dst_node_id: node.id, signer: "src", ed: attacker.ed, sid, ts: nowSec, pair_proof };
  const atkSig = await attacker.sign("loom/relay/1/ticket_req", atkBase);
  const rAtk = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...atkBase, sig: atkSig }),
  });
  assert.equal(rAtk.status, 403);
  assert.equal((await rAtk.json()).error, "RELAY_PAIRING_REQUIRED");

  // 3. Valid device + valid pair_proof -> 200 Ed25519 signed ticket
  const okBase = { v: 1, src_node_id: dev.id, dst_node_id: node.id, signer: "src", ed: dev.ed, sid, ts: nowSec, pair_proof };
  const okSig = await dev.sign("loom/relay/1/ticket_req", okBase);
  const rOk = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...okBase, sig: okSig }),
  });
  assert.equal(rOk.status, 200);
  const okData = await rOk.json();
  assert.equal(okData.alg, "ed25519");
  assert.equal(okData.exp, nowSec + 480);
  const parts = okData.ticket.split(".");
  assert.equal(parts.length, 3);
  assert.deepEqual(okData.relay_urls, ["wss://relay.loomd.dev/v1/relay"]);
  const payloadStr = new TextDecoder().decode(b64urlDecode(parts[1]));
  const payloadObj = JSON.parse(payloadStr);
  assert.equal(payloadObj.owner_id, "owner_alice");
  const edOk = await crypto.subtle.verify(
    "Ed25519",
    edPair.publicKey,
    b64urlDecode(parts[2]),
    enc.encode("loom/relay/1/ticket\0" + payloadStr),
  );
  assert.equal(edOk, true);
});

test("/v1/info and /relay/ticket return deduplicated multi-region relay_urls", async (t) => {
  const node = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = Math.floor(Date.now() / 1000);
  const mf = makeMiniflare({
    LEGACY_RELAY_TICKETS: "true",
    RELAY_ALLOW_OWNERS: node.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_URLS: "wss://hk.relay.loomd.dev/v1/relay, wss://relay.loomd.dev/v1/relay, wss://cn.relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: "super-secret-relay-hmac-key-32-bytes",
  });
  t.after(() => mf.dispose());

  const info = await (await mf.dispatchFetch("https://signal.loomd.dev/v1/info")).json();
  assert.deepEqual(info.relay_urls, [
    "wss://hk.relay.loomd.dev/v1/relay",
    "wss://relay.loomd.dev/v1/relay",
    "wss://cn.relay.loomd.dev/v1/relay",
  ]);
  const mfIp = makeMiniflare({
    LEGACY_RELAY_TICKETS: "true",
    RELAY_ALLOW_OWNERS: node.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_URLS: "wss://192.0.2.1/v1/relay,wss://relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: "super-secret-relay-hmac-key-32-bytes",
  });
  t.after(() => mfIp.dispose());
  const ipInfo = await (await mfIp.dispatchFetch("https://signal.loomd.dev/v1/info")).json();
  assert.deepEqual(ipInfo.relay_urls, [
    "wss://192.0.2.1/v1/relay",
    "wss://relay.loomd.dev/v1/relay",
  ]);

  const base = { v: 1, src_node_id: dev.id, dst_node_id: node.id, signer: "dst", ed: node.ed, sid, ts: nowSec };
  const sig = await node.sign("loom/relay/1/ticket_req", base);
  const resp = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...base, sig }),
  });
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.relay_url, "wss://hk.relay.loomd.dev/v1/relay");
  assert.deepEqual(data.relay_urls, info.relay_urls);
});

test("/relay/ticket enforces method, origin, body size, json, identity and signer errors", async (t) => {
  const node = await genEndpoint("ln1_");
  const other = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = Math.floor(Date.now() / 1000);
  const mf = makeMiniflare({
    LEGACY_RELAY_TICKETS: "true",
    ORIGINS: "https://app.loomd.dev",
    RELAY_ALLOW_OWNERS: node.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
  });
  t.after(() => mf.dispose());

  assert.equal((await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket")).status, 405);
  assert.equal(
    (await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
      method: "POST",
      headers: { Origin: "https://evil.test" },
      body: "{}",
    })).status,
    403,
  );
  const rEmpty = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", { method: "POST", body: "" });
  assert.equal(rEmpty.status, 400);
  assert.equal((await rEmpty.json()).error, "BAD_BODY_SIZE");
  const rBadJson = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", { method: "POST", body: "{" });
  assert.equal(rBadJson.status, 400);
  assert.equal((await rBadJson.json()).error, "INVALID_JSON");

  // Identity mismatch -> 401
  const misBase = { v: 1, src_node_id: dev.id, dst_node_id: node.id, signer: "dst", ed: other.ed, sid, ts: nowSec };
  const misSig = await other.sign("loom/relay/1/ticket_req", misBase);
  const rMis = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...misBase, sig: misSig }),
  });
  assert.equal(rMis.status, 401);
  assert.equal((await rMis.json()).error, "IDENTITY_MISMATCH");

  // Valid request without RELAY_TICKET_SECRET or ED25519 key -> 503 RELAY_SIGNER_UNCONFIGURED
  const okBase = { v: 1, src_node_id: dev.id, dst_node_id: node.id, signer: "dst", ed: node.ed, sid, ts: nowSec };
  const okSig = await node.sign("loom/relay/1/ticket_req", okBase);
  const rNoSigner = await mf.dispatchFetch("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...okBase, sig: okSig }),
  });
  assert.equal(rNoSigner.status, 503);
  assert.equal((await rNoSigner.json()).error, "RELAY_SIGNER_UNCONFIGURED");
});
