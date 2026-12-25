// Thin Cloudflare Workers ESM shell for pure-Sidra `cf-signal` (zero business logic).
// All HTTP routing, origin checks, rate-limit keys, `lrt1` relay ticket issuance,
// Ed25519/pair_proof verification, and Hibernating Durable Object `Room` state machine
// run inside pure Sidra WasmGC (`../build/cf_signal.wasm`).
import wasmMod from "../build/cf_signal.wasm";
import * as glue from "../build/cf_signal.mjs";

const enc = new TextEncoder();
const BODYLESS_STATUSES = new Set([204, 205, 304]);
const FORBIDDEN_ENV_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const PING_PAIR = () => new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}');

let initialized = false;
function ensureInit() {
  if (!initialized && typeof glue.instantiateSync === "function") {
    glue.instantiateSync(wasmMod);
    initialized = true;
  }
}

function bytesToBase64Url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlToBytes(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) {
    throw new Error("invalid base64url string");
  }
  const rem = s.length % 4;
  if (rem === 1) throw new Error("invalid base64url length");
  const padded = s.replaceAll("-", "+").replaceAll("_", "/") + (rem === 0 ? "" : "=".repeat(4 - rem));
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function ed25519SeedToPkcs8(seed32) {
  const out = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed32.length);
  out.set(ED25519_PKCS8_PREFIX, 0);
  out.set(seed32, ED25519_PKCS8_PREFIX.length);
  return out;
}

async function execHostOp(op, env, extraOp) {
  const kind = op && op.op;
  try {
    if (extraOp) {
      const handled = await extraOp(op);
      if (handled !== undefined) return handled;
    }
    if (kind === "env_get") {
      const name = String(op.name ?? "");
      if (!env || FORBIDDEN_ENV_KEYS.has(name)) return { ok: true, value: null };
      const val = env[name];
      return { ok: true, value: typeof val === "string" ? val : null };
    }
    if (kind === "now_ms") {
      return { ok: true, value: Date.now() };
    }
    if (kind === "random_bytes") {
      const len = Math.max(0, Math.min(4096, Math.trunc(Number(op.len ?? 16))));
      const buf = new Uint8Array(len);
      crypto.getRandomValues(buf);
      return { ok: true, value: bytesToBase64Url(buf) };
    }
    if (kind === "b64url_encode_utf8") {
      return { ok: true, value: bytesToBase64Url(enc.encode(String(op.data ?? ""))) };
    }
    if (kind === "ratelimit") {
      const binding = String(op.binding ?? "");
      const limiter = env && !FORBIDDEN_ENV_KEYS.has(binding) ? env[binding] : null;
      if (!limiter || typeof limiter.limit !== "function") {
        return { ok: true, value: true };
      }
      const res = await limiter.limit({ key: String(op.key ?? "unknown") });
      return { ok: true, value: Boolean(res && res.success) };
    }
    if (kind === "crypto_sha256") {
      const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(op.data ?? "")));
      return { ok: true, value: bytesToBase64Url(digest) };
    }
    if (kind === "crypto_sha256_bytes") {
      const raw = base64UrlToBytes(String(op.dataB64 ?? ""));
      const digest = await crypto.subtle.digest("SHA-256", raw);
      return { ok: true, value: bytesToBase64Url(digest) };
    }
    if (kind === "crypto_hmac_sign") {
      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(String(op.secret ?? "")),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(op.data ?? "")));
      return { ok: true, value: bytesToBase64Url(sig) };
    }
    if (kind === "crypto_hmac_verify") {
      const sigBytes = base64UrlToBytes(String(op.sigB64 ?? ""));
      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(String(op.secret ?? "")),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(String(op.data ?? "")));
      return { ok: true, value: valid };
    }
    if (kind === "crypto_ed25519_verify") {
      const pk = base64UrlToBytes(String(op.pubKeyB64 ?? ""));
      const sig = base64UrlToBytes(String(op.sigB64 ?? ""));
      if (pk.length !== 32 || sig.length !== 64) {
        return { ok: true, value: false };
      }
      const key = await crypto.subtle.importKey("raw", pk, "Ed25519", false, ["verify"]);
      const valid = await crypto.subtle.verify("Ed25519", key, sig, enc.encode(String(op.data ?? "")));
      return { ok: true, value: valid };
    }
    if (kind === "crypto_ed25519_sign") {
      const seed = base64UrlToBytes(String(op.seedB64 ?? ""));
      if (seed.length !== 32) {
        return { ok: false, error: "Ed25519 seed must be 32 bytes" };
      }
      const key = await crypto.subtle.importKey("pkcs8", ed25519SeedToPkcs8(seed), "Ed25519", false, ["sign"]);
      const sig = await crypto.subtle.sign("Ed25519", key, enc.encode(String(op.data ?? "")));
      return { ok: true, value: bytesToBase64Url(sig) };
    }
    return { ok: false, error: `unknown host op: ${String(kind)}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function runAsyncSidra(startJson, env, extraOp, stepLimit = 1000) {
  let step = JSON.parse(startJson);
  let activeStepId = step.done ? null : BigInt(step.stepId);
  let steps = 0;
  try {
    while (!step.done) {
      if (++steps > stepLimit) {
        throw new Error(`Sidra CF Worker exceeded stepLimit (${stepLimit})`);
      }
      const result = await execHostOp(step.op, env, extraOp);
      const next = JSON.parse(glue.cf_resume(activeStepId, JSON.stringify(result)));
      activeStepId = next.done ? null : BigInt(next.stepId);
      step = next;
    }
  } catch (err) {
    if (activeStepId !== null) {
      try {
        glue.cf_cancel(activeStepId);
      } catch {}
    }
    throw err;
  }
  if (step.error) {
    throw new Error(`Sidra CF Worker runtime error: ${step.error}`);
  }
  return step.response ?? {};
}

export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    this.ctx.setWebSocketAutoResponse(PING_PAIR());
    this._wsIds = new WeakMap();
    this._byId = new Map();
    this._nextId = 1;
  }

  _idOf(ws) {
    let id = this._wsIds.get(ws);
    if (id === undefined) {
      id = this._nextId++;
      this._wsIds.set(ws, id);
    }
    this._byId.set(id, ws);
    return id;
  }

  _snapshot() {
    this._byId.clear();
    const sockets = [];
    for (const ws of this.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment();
      if (!state || state.phase === "closed") continue;
      const id = this._idOf(ws);
      const autoDate =
        state.phase === "node" && typeof this.ctx.getWebSocketAutoResponseTimestamp === "function"
          ? this.ctx.getWebSocketAutoResponseTimestamp(ws)
          : null;
      sockets.push({
        id,
        state,
        auto_ts: autoDate ? autoDate.getTime() : null,
      });
    }
    return { now: Date.now(), sockets };
  }

  async _run(event) {
    ensureInit();
    const extraOp = async (op) => {
      if (op.op === "room_mark_binding") {
        const ws = this._byId.get(op.ws_id);
        if (!ws) return { ok: true, value: false };
        const st = ws.deserializeAttachment();
        if (!st || st.phase === "closed") return { ok: true, value: false };
        ws.serializeAttachment({ ...st, phase: "binding" });
        return { ok: true, value: true };
      }
      if (op.op === "room_snapshot") {
        return { ok: true, value: this._snapshot() };
      }
      return undefined;
    };
    const payload = { ...event, snapshot: this._snapshot() };
    const resp = await runAsyncSidra(glue.cf_room_start(JSON.stringify(payload)), null, extraOp);
    const actions = JSON.parse(resp.body ?? "{}");

    if (Array.isArray(actions.save)) {
      for (const item of actions.save) {
        const ws = this._byId.get(item.id);
        if (ws) ws.serializeAttachment(item.state);
      }
    }
    if (Array.isArray(actions.send)) {
      for (const item of actions.send) {
        const ws = this._byId.get(item.id);
        if (ws) ws.send(item.text);
      }
    }
    if (Array.isArray(actions.close)) {
      for (const item of actions.close) {
        const ws = this._byId.get(item.id);
        if (ws) {
          try {
            ws.close(item.code);
          } catch {}
        }
      }
    }
    if (actions.alarm && actions.alarm.op === "delete") {
      await this.ctx.storage.deleteAlarm();
    } else if (actions.alarm && actions.alarm.op === "set") {
      await this.ctx.storage.setAlarm(actions.alarm.at);
    } else if (actions.alarm && actions.alarm.op === "set_if_earlier") {
      const cur = await this.ctx.storage.getAlarm();
      if (cur === null || cur > actions.alarm.at) {
        await this.ctx.storage.setAlarm(actions.alarm.at);
      }
    }
    if (actions.accept_ws) {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      this._idOf(server);
      server.serializeAttachment(actions.accept_ws.state);
      server.send(actions.accept_ws.send_text);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (actions.http_status !== null && actions.http_status !== undefined) {
      return new Response(null, { status: actions.http_status });
    }
    return undefined;
  }

  fetch(req) {
    const room = new URL(req.url).searchParams.get("room") ?? "";
    return this._run({ kind: "fetch", room });
  }

  webSocketMessage(ws, data) {
    const wsId = this._idOf(ws);
    if (typeof data !== "string") {
      return this._run({ kind: "message", ws_id: wsId, is_text: false, data: "", byte_len: 0 });
    }
    const byteLen = enc.encode(data).length;
    // Avoid sending oversized payloads into JSON parsing inside Wasm.
    return this._run({
      kind: "message",
      ws_id: wsId,
      is_text: true,
      data: byteLen > 32768 ? "" : data,
      byte_len: byteLen,
    });
  }

  webSocketClose(ws, code) {
    return this._run({ kind: "close", ws_id: this._idOf(ws), code: code ?? 1008 });
  }

  webSocketError(ws) {
    return this._run({ kind: "error", ws_id: this._idOf(ws) });
  }

  alarm() {
    return this._run({ kind: "alarm" });
  }
}

export default {
  async fetch(request, env) {
    ensureInit();
    const url = new URL(request.url);
    const headersObj = Object.fromEntries(request.headers.entries());
    const body =
      request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    const res = await runAsyncSidra(
      glue.cf_start(request.method, url.pathname, url.search, JSON.stringify(headersObj), body),
      env,
      null,
    );
    const status = res.status ?? 200;
    const headers = new Headers();
    if (Array.isArray(res.headers)) {
      for (const pair of res.headers) {
        if (Array.isArray(pair) && pair.length >= 2) {
          headers.append(String(pair[0]), String(pair[1]));
        }
      }
    }
    const doRoom = headers.get("x-sidra-do-room");
    if (doRoom !== null) {
      return env.ROOM.get(env.ROOM.idFromName(doRoom)).fetch(request);
    }
    if (BODYLESS_STATUSES.has(status) || request.method === "HEAD") {
      return new Response(null, { status, headers });
    }
    return new Response(res.body ?? "", { status, headers });
  },
};
