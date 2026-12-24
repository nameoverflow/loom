import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { canonicalJson, deriveKeyId, handleRelayTicketRequest } from "../relay_ticket.js";

const enc = new TextEncoder();
const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const b64urlDecode = (s) => {
  const pad = s.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((s.length + 3) % 4);
  return new Uint8Array(Buffer.from(pad, "base64"));
};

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

test("/relay/ticket issues HMAC-SHA256 ticket for whitelisted node-signed request and enforces TTL clamp", async () => {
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
    ttl_s: 9999, // should be clamped to 600s (10 min max)
  };
  const sig = await node.sign("loom/relay/1/ticket_req", base);
  const secret = "super-secret-relay-hmac-key-32-bytes";
  const env = {
    RELAY_ALLOW_OWNERS: node.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: secret,
  };
  const req = new Request("https://signal.loomd.dev/relay/ticket", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...base, sig }),
  });
  const resp = await worker.fetch(req, env);
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.relay_url, "wss://relay.loomd.dev/v1/relay");
  assert.equal(data.tier, "owner");
  assert.equal(data.alg, "hs256");
  assert.ok(data.exp >= nowSec + 595 && data.exp <= nowSec + 605);

  // Verify wire format `lrt1.<b64url(canonical)>.<b64url(hmac)>`
  const parts = data.ticket.split(".");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "lrt1");
  const payloadStr = new TextDecoder().decode(b64urlDecode(parts[1]));
  const payload = JSON.parse(payloadStr);
  assert.equal(canonicalJson(payload), payloadStr);
  assert.equal(payload.src_node_id, dev.id);
  assert.equal(payload.dst_node_id, node.id);
  assert.equal(payload.sid, sid);
  assert.equal(payload.tier, "owner");
  const hKey = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "verify",
  ]);
  const ok = await crypto.subtle.verify(
    "HMAC",
    hKey,
    b64urlDecode(parts[2]),
    enc.encode("loom/relay/1/ticket\0" + payloadStr),
  );
  assert.equal(ok, true);
});

test("/v1/relay/ticket rejects non-whitelisted node with 403 RELAY_NOT_WHITELISTED", async () => {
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
  const env = {
    RELAY_ALLOW_OWNERS: other.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: "super-secret-relay-hmac-key-32-bytes",
  };
  const req = new Request("https://signal.loomd.dev/v1/relay/ticket", {
    method: "POST",
    body: JSON.stringify({ ...base, sig }),
  });
  const resp = await worker.fetch(req, env);
  assert.equal(resp.status, 403);
  const data = await resp.json();
  assert.equal(data.error, "RELAY_NOT_WHITELISTED");
});

test("/relay/ticket enforces pair_proof for device-signed requests and supports Ed25519 signing + owner_id mapping", async () => {
  const node = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const attacker = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = 1766000000;

  // Build valid node-signed pair_proof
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

  // Build Ed25519 ticket signer seed
  const edSeed = crypto.getRandomValues(new Uint8Array(32));
  const pkcs8Prefix = new Uint8Array([
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
    0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
  ]);
  const pkcs8 = new Uint8Array(pkcs8Prefix.length + 32);
  pkcs8.set(pkcs8Prefix, 0);
  pkcs8.set(edSeed, pkcs8Prefix.length);
  const env = {
    RELAY_ALLOW_OWNERS: "owner_alice",
    RELAY_NODE_OWNERS: `${node.id}:owner_alice`,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_TICKET_ED25519_KEY: b64url(edSeed),
  };

  // 1. Missing pair_proof -> 403 RELAY_PAIRING_REQUIRED
  const noProofBase = {
    v: 1,
    src_node_id: dev.id,
    dst_node_id: node.id,
    signer: "src",
    ed: dev.ed,
    sid,
    ts: nowSec,
  };
  const noProofSig = await dev.sign("loom/relay/1/ticket_req", noProofBase);
  const rNoProof = await handleRelayTicketRequest(
    new Request("https://signal.loomd.dev/relay/ticket", {
      method: "POST",
      body: JSON.stringify({ ...noProofBase, sig: noProofSig }),
    }),
    env,
    nowSec,
  );
  assert.equal(rNoProof.status, 403);
  assert.equal((await rNoProof.json()).error, "RELAY_PAIRING_REQUIRED");

  // 2. Unpaired attacker trying to reuse dev's pair_proof -> 403 RELAY_PAIRING_REQUIRED
  const atkBase = {
    v: 1,
    src_node_id: attacker.id,
    dst_node_id: node.id,
    signer: "src",
    ed: attacker.ed,
    sid,
    ts: nowSec,
    pair_proof,
  };
  const atkSig = await attacker.sign("loom/relay/1/ticket_req", atkBase);
  const rAtk = await handleRelayTicketRequest(
    new Request("https://signal.loomd.dev/relay/ticket", {
      method: "POST",
      body: JSON.stringify({ ...atkBase, sig: atkSig }),
    }),
    env,
    nowSec,
  );
  assert.equal(rAtk.status, 403);
  assert.equal((await rAtk.json()).error, "RELAY_PAIRING_REQUIRED");

  // 3. Valid device + valid pair_proof -> 200 Ed25519 signed ticket
  const okBase = {
    v: 1,
    src_node_id: dev.id,
    dst_node_id: node.id,
    signer: "src",
    ed: dev.ed,
    sid,
    ts: nowSec,
    pair_proof,
  };
  const okSig = await dev.sign("loom/relay/1/ticket_req", okBase);
  const rOk = await handleRelayTicketRequest(
    new Request("https://signal.loomd.dev/relay/ticket", {
      method: "POST",
      body: JSON.stringify({ ...okBase, sig: okSig }),
    }),
    env,
    nowSec,
  );
  assert.equal(rOk.status, 200);
  const okData = await rOk.json();
  assert.equal(okData.alg, "ed25519");
  assert.equal(okData.exp, nowSec + 480);
  assert.equal(okData.ticket.split(".").length, 3);
  assert.deepEqual(okData.relay_urls, ["wss://relay.loomd.dev/v1/relay"]);
  const payloadObj = JSON.parse(new TextDecoder().decode(b64urlDecode(okData.ticket.split(".")[1])));
  assert.equal(payloadObj.owner_id, "owner_alice");
});

test("/v1/info and /relay/ticket return deduplicated multi-region relay_urls", async () => {
  const node = await genEndpoint("ln1_");
  const dev = await genEndpoint("ld1_");
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nowSec = Math.floor(Date.now() / 1000);
  const env = {
    RELAY_ALLOW_OWNERS: node.id,
    RELAY_URL: "wss://relay.loomd.dev/v1/relay",
    RELAY_URLS: "wss://hk.relay.loomd.dev/v1/relay, wss://relay.loomd.dev/v1/relay, wss://cn.relay.loomd.dev/v1/relay",
    RELAY_TICKET_SECRET: "super-secret-relay-hmac-key-32-bytes",
  };
  const info = await (await worker.fetch(new Request("https://signal.loomd.dev/v1/info"), env)).json();
  assert.deepEqual(info.relay_urls, [
    "wss://hk.relay.loomd.dev/v1/relay",
    "wss://relay.loomd.dev/v1/relay",
    "wss://cn.relay.loomd.dev/v1/relay",
  ]);
  const ipEnv = {
    ...env,
    RELAY_URLS: "wss://192.0.2.1/v1/relay,wss://relay.loomd.dev/v1/relay",
  };
  const ipInfo = await (await worker.fetch(new Request("https://signal.loomd.dev/v1/info"), ipEnv)).json();
  assert.deepEqual(ipInfo.relay_urls, [
    "wss://192.0.2.1/v1/relay",
    "wss://relay.loomd.dev/v1/relay",
  ]);
  const base = { v: 1, src_node_id: dev.id, dst_node_id: node.id, signer: "dst", ed: node.ed, sid, ts: nowSec };
  const sig = await node.sign("loom/relay/1/ticket_req", base);
  const resp = await worker.fetch(
    new Request("https://signal.loomd.dev/relay/ticket", {
      method: "POST",
      body: JSON.stringify({ ...base, sig }),
    }),
    env,
  );
  assert.equal(resp.status, 200);
  const data = await resp.json();
  assert.equal(data.relay_url, "wss://hk.relay.loomd.dev/v1/relay");
  assert.deepEqual(data.relay_urls, info.relay_urls);
});
