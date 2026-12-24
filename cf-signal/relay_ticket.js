// Short-lived Whitelist Relay Ticket Issuer for `signal.loomd.dev` (`/relay/ticket`, `/v1/relay/ticket`).
// Produces wire-identical `lrt1.<b64url(canonical_json)>.<b64url(sig)>` tickets verified locally by `loom-relay`.

const enc = new TextEncoder();
const NODE_RE = /^ln1_[a-z2-7]{52}$/;
const DEVICE_RE = /^ld1_[a-z2-7]{52}$/;
const TOKEN22_RE = /^[A-Za-z0-9_-]{22}$/;
const TOKEN43_RE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN86_RE = /^[A-Za-z0-9_-]{86}$/;
const RELAY_URL_RE = /^wss:\/\/[a-zA-Z0-9._:\[\]-]+\/[a-zA-Z0-9_./-]+$/;

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const b64urlDecode = (s) => {
  const padded = s.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

export function canonicalJson(v) {
  if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return "[" + v.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}

export async function deriveKeyId(prefix, rawEdPub) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", rawEdPub));
  let id = prefix;
  for (let i = 0; i < 256; i += 5) {
    id += "abcdefghijklmnopqrstuvwxyz234567"[
      (((hash[i >> 3] << 8) | (hash[(i >> 3) + 1] || 0)) >> (11 - (i % 8))) & 31
    ];
  }
  return id;
}

async function verifyEd25519(rawPk, domain, unsignedObj, sigB64) {
  if (!TOKEN86_RE.test(sigB64)) return false;
  const key = await crypto.subtle.importKey("raw", rawPk, "Ed25519", false, ["verify"]);
  const msg = enc.encode(domain + "\0" + canonicalJson(unsignedObj));
  return crypto.subtle.verify("Ed25519", key, b64urlDecode(sigB64), msg);
}

async function verifyPairProof(proof, expectedNodeId, expectedDeviceId, nowSec) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  const keys = Object.keys(proof).sort().join(" ");
  if (keys !== "device_id exp grant_epoch node_ed node_id sig v") return false;
  if (
    proof.v !== 1 ||
    proof.node_id !== expectedNodeId ||
    proof.device_id !== expectedDeviceId ||
    !Number.isSafeInteger(proof.grant_epoch) ||
    proof.grant_epoch <= 0 ||
    !Number.isSafeInteger(proof.exp) ||
    proof.exp <= nowSec ||
    !TOKEN43_RE.test(proof.node_ed) ||
    !TOKEN86_RE.test(proof.sig)
  ) {
    return false;
  }
  const nodePk = b64urlDecode(proof.node_ed);
  if ((await deriveKeyId("ln1_", nodePk)) !== expectedNodeId) return false;
  const { sig, ...unsigned } = proof;
  return verifyEd25519(nodePk, "loom/relay/1/pair_proof", unsigned, sig);
}

export function parseRelayUrls(env) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const u = typeof raw === "string" ? raw.trim() : "";
    if (!u || seen.has(u) || !RELAY_URL_RE.test(u) || u.includes("..") || u.length > 200) return;
    if (out.length >= 4) return;
    seen.add(u);
    out.push(u);
  };
  // Runtime `RELAY_URLS` (e.g. Worker Secret) takes precedence so priority order
  // can be updated without hardcoding hosts in `wrangler.toml`; `RELAY_URL` serves
  // as the default/fallback entry when omitted from `RELAY_URLS`.
  if (typeof env?.RELAY_URLS === "string") {
    for (const part of env.RELAY_URLS.split(",")) push(part);
  }
  if (typeof env?.RELAY_URL === "string") push(env.RELAY_URL);
  return out;
}

function parseAllowOwners(env) {
  const raw = typeof env.RELAY_ALLOW_OWNERS === "string" ? env.RELAY_ALLOW_OWNERS : "";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function parseNodeOwners(env) {
  const map = new Map();
  const raw = typeof env.RELAY_NODE_OWNERS === "string" ? env.RELAY_NODE_OWNERS : "";
  for (const item of raw.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(":");
    if (idx > 0 && idx < trimmed.length - 1) {
      map.set(trimmed.slice(0, idx).trim(), trimmed.slice(idx + 1).trim());
    }
  }
  return map;
}

// Wrap a raw 32-byte Ed25519 seed in RFC 8410 PKCS#8 DER prefix for WebCrypto `importKey("pkcs8")`.
function ed25519SeedToPkcs8(seed32) {
  const prefix = new Uint8Array([
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
    0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
  ]);
  const out = new Uint8Array(prefix.length + seed32.length);
  out.set(prefix, 0);
  out.set(seed32, prefix.length);
  return out;
}

async function signTicketPayload(payloadStr, env) {
  const signingInput = enc.encode("loom/relay/1/ticket\0" + payloadStr);
  if (typeof env.RELAY_TICKET_ED25519_KEY === "string" && env.RELAY_TICKET_ED25519_KEY.trim()) {
    const seed = b64urlDecode(env.RELAY_TICKET_ED25519_KEY.trim());
    if (seed.length !== 32) throw new Error("invalid RELAY_TICKET_ED25519_KEY length");
    const key = await crypto.subtle.importKey("pkcs8", ed25519SeedToPkcs8(seed), "Ed25519", false, ["sign"]);
    const sig = await crypto.subtle.sign("Ed25519", key, signingInput);
    return b64url(sig);
  }
  const secret = typeof env.RELAY_TICKET_SECRET === "string" ? env.RELAY_TICKET_SECRET : "";
  if (secret.length < 16) throw new Error("RELAY_TICKET_SECRET not configured");
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, signingInput);
  return b64url(sig);
}

function jsonResp(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export async function handleRelayTicketRequest(req, env, nowSec = Math.floor(Date.now() / 1000)) {
  if (req.method !== "POST") return new Response(null, { status: 405 });

  const origin = req.headers.get("Origin");
  if (origin && env.ORIGINS && !env.ORIGINS.split(",").includes(origin)) {
    return jsonResp(403, { error: "ORIGIN_FORBIDDEN" });
  }

  if (
    env.UPGRADES &&
    !(await env.UPGRADES.limit({ key: "relay:" + (req.headers.get("CF-Connecting-IP") || "unknown") })).success
  ) {
    return new Response(JSON.stringify({ error: "RATE_LIMITED" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "60" },
    });
  }

  let bodyText;
  try {
    bodyText = await req.text();
  } catch {
    return jsonResp(400, { error: "BAD_BODY" });
  }
  if (bodyText.length === 0 || bodyText.length > 4096) {
    return jsonResp(400, { error: "BAD_BODY_SIZE" });
  }

  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return jsonResp(400, { error: "INVALID_JSON" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResp(400, { error: "INVALID_JSON" });
  }

  const { v, src_node_id, dst_node_id, signer, ed, sid, ts, sig, pair_proof, ttl_s } = body;
  const srcValid = NODE_RE.test(src_node_id) || DEVICE_RE.test(src_node_id);
  const dstValid = NODE_RE.test(dst_node_id);
  if (
    v !== 1 ||
    !srcValid ||
    !dstValid ||
    src_node_id === dst_node_id ||
    (signer !== "dst" && signer !== "src") ||
    !TOKEN43_RE.test(ed) ||
    !TOKEN22_RE.test(sid) ||
    !TOKEN86_RE.test(sig) ||
    !Number.isSafeInteger(ts) ||
    Math.abs(nowSec - ts) > 60
  ) {
    return jsonResp(400, { error: "INVALID_REQUEST" });
  }

  // 1. Verify caller Ed25519 identity & request signature.
  const expectedSignerId = signer === "dst" ? dst_node_id : src_node_id;
  const expectedPrefix = expectedSignerId.startsWith("ln1_") ? "ln1_" : "ld1_";
  let signerPk;
  try {
    signerPk = b64urlDecode(ed);
    if (signerPk.length !== 32) return jsonResp(401, { error: "INVALID_KEY" });
    if ((await deriveKeyId(expectedPrefix, signerPk)) !== expectedSignerId) {
      return jsonResp(401, { error: "IDENTITY_MISMATCH" });
    }
    const { sig: _drop, ...unsignedReq } = body;
    const validSig = await verifyEd25519(signerPk, "loom/relay/1/ticket_req", unsignedReq, sig);
    if (!validSig) return jsonResp(401, { error: "INVALID_SIGNATURE" });
  } catch {
    return jsonResp(401, { error: "INVALID_SIGNATURE" });
  }

  // 2. Verify legal pairing relationship between `src_node_id` and `dst_node_id`.
  //    - If `signer === "dst"`, the target node (`dst_node_id`) itself signed this ticket
  //      request after verifying `src_node_id` against its local `devices.json` ACL.
  //    - If `signer === "src"`, the caller MUST present a valid, unexpired Ed25519 `pair_proof`
  //      signed by `dst_node_id` binding `(dst_node_id, src_node_id)`.
  if (signer === "src") {
    const proofOk = await verifyPairProof(pair_proof, dst_node_id, src_node_id, nowSec);
    if (!proofOk) {
      return jsonResp(403, {
        error: "RELAY_PAIRING_REQUIRED",
        message: "Valid node-signed pair_proof is required between src_node_id and dst_node_id",
      });
    }
  }

  // 3. Enforce Phase 1 Owner Whitelist (`RELAY_ALLOW_OWNERS`).
  //    Non-whitelisted nodes are never issued public relay tickets.
  const allowOwners = parseAllowOwners(env);
  const nodeOwners = parseNodeOwners(env);
  const ownerId = nodeOwners.get(dst_node_id) || dst_node_id;
  if (!allowOwners.has(ownerId) && !allowOwners.has(dst_node_id)) {
    return jsonResp(403, {
      error: "RELAY_NOT_WHITELISTED",
      message: "Public relay requires owner whitelist; use direct connection or configure custom relay_url",
    });
  }

  // 4. Validate configured relay URLs (multi-region `RELAY_URLS` + primary `RELAY_URL`)
  //    and issue short-lived signed Ticket (5–10 minutes).
  const relayUrls = parseRelayUrls(env);
  if (relayUrls.length === 0) {
    return jsonResp(503, { error: "RELAY_UNCONFIGURED" });
  }
  const relayUrl = relayUrls[0];

  const useEd25519 =
    typeof env.RELAY_TICKET_ED25519_KEY === "string" && env.RELAY_TICKET_ED25519_KEY.trim().length > 0;
  const alg = useEd25519 ? "ed25519" : "hs256";
  const reqTtl = Number.isSafeInteger(ttl_s) ? ttl_s : 480;
  const clampedTtl = Math.max(300, Math.min(600, reqTtl));
  const exp = nowSec + clampedTtl;
  const jti = b64url(crypto.getRandomValues(new Uint8Array(16)));

  const ticketObj = {
    alg,
    dst_node_id,
    exp,
    jti,
    owner_id: ownerId,
    relay_url: relayUrl,
    sid,
    src_node_id,
    tier: "owner",
    v: 1,
  };
  const payloadStr = canonicalJson(ticketObj);
  let ticketSig;
  try {
    ticketSig = await signTicketPayload(payloadStr, env);
  } catch {
    return jsonResp(503, { error: "RELAY_SIGNER_UNCONFIGURED" });
  }

  const encoded = "lrt1." + b64url(enc.encode(payloadStr)) + "." + ticketSig;
  return jsonResp(200, {
    ticket: encoded,
    relay_url: relayUrl,
    relay_urls: relayUrls,
    exp,
    tier: "owner",
    alg,
  });
}
