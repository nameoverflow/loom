// Ultra-thin ESM passthrough for Loom Web pairing, crypto, WebRTC & relay (`pair.mjs`).
// Zero business logic: all async orchestration, WebCrypto, WebRTC, Relay & RFC 9421 run in pure Sidra WasmGC via `js.sdr`.
import { createJsBridge } from "./js_bridge.mjs";

export const _bridge = createJsBridge();

async function loadCoreWasm() {
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  const candidates = isNode
    ? [new URL("./loom_ui.mjs?core=1", import.meta.url), new URL("../build/web/loom_ui.mjs?core=1", import.meta.url)]
    : [new URL("./loom_ui.mjs?core=1", import.meta.url)];
  let lastErr;
  for (const url of candidates) {
    try {
      const mod = await import(url.href);
      const inst = await mod.instantiate(undefined, _bridge.imports);
      _bridge.attach(inst.exports);
      return mod;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export const _core = await loadCoreWasm();

export function _invoke(op, ...args) {
  const h = _bridge.put(args);
  const r = _core.loom_web_invoke(op, h);
  _bridge.take(h);
  if (r < 0n) throw _bridge.take(-r);
  return _bridge.take(r);
}

export function callCore(op, payload = {}) {
  const res = JSON.parse(_core.loom_web_call(op, JSON.stringify(payload)));
  if (!res.ok) throw Object.assign(Error(res.msg || "protocol error"), { code: res.code || "IDENTITY" });
  return res.val;
}

export const encode = (b) => _invoke("pair.encode", b);
export const resolveWebLang = () => _invoke("pair.resolveWebLang");
export const webTr = (en, zh) => _invoke("pair.webTr", en, zh);
export const msg = (key, extra = "") => _invoke("pair.msg", key, extra);
export const canonical = (v) => _invoke("pair.canonical", v);
export const keyId = (prefix, ed) => _invoke("pair.keyId", prefix, ed);
export const normalizeFallbackUrl = (raw) => _invoke("pair.normalizeFallbackUrl", raw);
export const normalizeRelayUrl = (raw) => _invoke("pair.normalizeRelayUrl", raw);
export const relayUrlValid = (raw) => _invoke("pair.relayUrlValid", raw);
export const normalizeRelayUrls = (list) => _invoke("pair.normalizeRelayUrls", list);
export const pairProofFresh = (proofRaw, nodeId, deviceId) => _invoke("pair.pairProofFresh", proofRaw, nodeId, deviceId);
export const fallbackUrlValid = (raw) => _invoke("pair.fallbackUrlValid", raw);
export const fingerprint = (sdp) => _invoke("pair.fingerprint", sdp);
export const trimOfferSdp = (sdp) => _invoke("pair.trimOfferSdp", sdp);
export const invitation = (input) => _invoke("pair.invitation", input);
export const deviceKeys = () => _invoke("pair.deviceKeys");
export const sign = (keys, domain, m) => _invoke("pair.sign", keys, domain, m);
export const verify = (ed, domain, signed) => _invoke("pair.verify", ed, domain, signed);
export const mac = (inv, domain, m) => _invoke("pair.mac", inv, domain, m);
export const sealBox = (x, info, aad, input) => _invoke("pair.sealBox", x, info, aad, input);
export const openBox = (keys, info, aad, enc, ct) => _invoke("pair.openBox", keys, info, aad, enc, ct);
export const installAnswer = (pc, sdp, signal) => _invoke("pair.installAnswer", pc, sdp, signal);
export const selectedPath = (pc) => _invoke("pair.selectedPath", pc);
export const routeThreeTierWeb = (opts) => _invoke("pair.routeThreeTierWeb", opts);
export const probeDirectPeer = (opts) => _invoke("pair.probeDirectPeer", opts);
export const pairWithRelayFallback = (opts) => _invoke("pair.pairWithRelayFallback", opts);
export const connectPeer = (opts) => _invoke("pair.connectPeer", opts);
export const relayDirectPeer = (opts, relayUrl, timeoutMs = 8000) => _invoke("pair.relayDirectPeer", opts, relayUrl, timeoutMs);
export const relayMultiDirectPeer = (opts, relayUrls, timeoutMs = 8000) => _invoke("pair.relayMultiDirectPeer", opts, relayUrls, timeoutMs);
export const relayPeer = (opts, timeoutMs = 10000) => _invoke("pair.relayPeer", opts, timeoutMs);
export const fallbackHttpsPeer = (profile, keys, fbOrigin, signal, fetchImpl) => _invoke("pair.fallbackHttpsPeer", profile, keys, fbOrigin, signal, fetchImpl);
export const storedKeys = () => _invoke("pair.storedKeys", new URL("./pair.mjs", import.meta.url).href);

_invoke("pair.maybeRunProbeWorker", async () => {
  const { LocalStore } = await import("./nodes.mjs");
  return new LocalStore("loom_key_probe_v1");
});
