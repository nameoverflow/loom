// Thin browser platform host glue for Loom pairing & transport (`pair.mjs`).
// Zero business logic: all JCS, Crockford/QR parsing, SHA-256/HMAC/HPKE/Relay KDF, SDP validation/trim/staging,
// handshake frame construction/verification, RFC 9421 signing base, 3-tier routing & localization run in pure Sidra WasmGC.

async function loadCoreWasm() {
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  const candidates = isNode
    ? [new URL("./loom_ui.mjs?core=1", import.meta.url), new URL("../build/web/loom_ui.mjs?core=1", import.meta.url)]
    : [new URL("./loom_ui.mjs?core=1", import.meta.url)];
  let lastErr;
  for (const url of candidates) {
    try { const mod = await import(url.href); await mod.instantiate(); return mod; } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

export const _core = await loadCoreWasm();

const utf = (s) => new TextEncoder().encode(s);
const utfStr = (b) => new TextDecoder("utf-8", { fatal: true }).decode(b);
const nowSec = () => Math.floor(Date.now() / 1000);
const pageOrigin = () => (typeof location !== "undefined" && location?.origin ? location.origin : "");
const fail = (why, code = "IDENTITY") => { throw Object.assign(Error(why), { code }); };
const fromB64Url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const std64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
export const encode = (b) => std64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => encode(crypto.getRandomValues(new Uint8Array(16)));

export function callCore(op, payload = {}) {
  const res = JSON.parse(_core.loom_web_call(op, JSON.stringify(payload)));
  if (!res.ok) fail(res.msg || "protocol error", res.code || "IDENTITY");
  return res.val;
}

export function resolveWebLang() {
  let chromeEff = "", docLang = "", savedPref = "", navLang = "";
  try { if (typeof globalThis.__loomResolveLangChrome === "function") chromeEff = globalThis.__loomResolveLangChrome().eff || ""; } catch {}
  try { docLang = globalThis.document?.documentElement?.dataset?.lang || ""; } catch {}
  try { savedPref = globalThis.localStorage?.getItem?.("loom.langPref") || ""; } catch {}
  try { navLang = String(globalThis.navigator?.languages?.[0] || globalThis.navigator?.language || "en"); } catch {}
  return callCore("pair.resolve_lang", { chromeEff, docLang, savedPref, navLang });
}
export const webTr = (en, zh) => callCore("nodes.tr", { lang: resolveWebLang(), en, zh });
export const msg = (key, extra = "") => callCore("pair.msg", { lang: resolveWebLang(), key, extra });

function marshalJson(v) {
  const raw = JSON.stringify(v, (_, x) => {
    if (x === undefined || (typeof x === "number" && !Number.isFinite(x))) fail(msg("identity"));
    return x;
  });
  if (raw === undefined) fail(msg("identity"));
  return raw;
}

export const canonical = (v) => callCore("pair.canonical", { lang: resolveWebLang(), raw: marshalJson(v) });
export const keyId = async (prefix, ed) => callCore("pair.key_id", { lang: resolveWebLang(), prefix, ed });
export const normalizeFallbackUrl = (raw) => callCore("pair.normalize_fallback_url", { raw: typeof raw === "string" ? raw : "" });
export const normalizeRelayUrl = (raw) => callCore("pair.normalize_relay_url", { raw: typeof raw === "string" ? raw : "" });
export const relayUrlValid = (raw) => callCore("pair.relay_url_valid", { raw: typeof raw === "string" ? raw : "" });
export const normalizeRelayUrls = (list) => callCore("pair.normalize_relay_urls", { urls: Array.isArray(list) ? list.map((x) => (typeof x === "string" ? x : "")) : [] });
export const pairProofFresh = (proofRaw, nodeId, deviceId) => callCore("pair.pair_proof_fresh", {
  proofRaw: typeof proofRaw === "string" ? proofRaw : "", nodeId: String(nodeId || ""), deviceId: String(deviceId || ""), nowSec: nowSec(),
});
export const fallbackUrlValid = (raw) => callCore("pair.fallback_url_valid", { raw: typeof raw === "string" ? raw : "", pageOrigin: pageOrigin() });
export const fingerprint = (sdp) => callCore("pair.fingerprint", { lang: resolveWebLang(), sdp: String(sdp) });
export const trimOfferSdp = (sdp) => (typeof sdp === "string" ? callCore("pair.trim_offer_sdp", { sdp }) : sdp);

export async function invitation(input) {
  const r = callCore("pair.invitation", {
    lang: resolveWebLang(), input: String(input || ""),
    defaultSignal: globalThis.document?.querySelector?.("meta[name=loom-signal]")?.content || "",
    pageOrigin: pageOrigin(), nowSec: nowSec(),
  });
  return { rid: r.rid, r: r.r, k: fromB64Url(r.kB64), qr: r.qr || undefined, fallback_url: r.fallback_url };
}

// ---- WebCrypto Platform Primitives (Ed25519 / X25519 / AES-128-GCM) ----

const publicBytes = async (pair) => new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
export async function deviceKeys() {
  const [ed, x] = await Promise.all([
    crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]),
    crypto.subtle.generateKey("X25519", false, ["deriveBits"]),
  ]);
  return { ed: encode(await publicBytes(ed)), x: encode(await publicBytes(x)), signing: ed.privateKey, decrypt: x.privateKey };
}
export async function sign(keys, domain, m) {
  const { signBytes } = callCore("pair.signing_bytes", { lang: resolveWebLang(), domain, msg: marshalJson(m) });
  return { ...m, sig: encode(await crypto.subtle.sign("Ed25519", keys.signing, fromB64Url(signBytes))) };
}
async function verifyBytesSig(ed, sigB64, verifyBytesB64) {
  const pk = await crypto.subtle.importKey("raw", fromB64Url(ed), "Ed25519", false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", pk, fromB64Url(sigB64), fromB64Url(verifyBytesB64)))) fail(msg("identity"));
}
export async function verify(ed, domain, { sig, ...m }) {
  const { signBytes } = callCore("pair.signing_bytes", { lang: resolveWebLang(), domain, msg: marshalJson(m) });
  if (typeof sig !== "string") fail(msg("identity"));
  await verifyBytesSig(ed, sig, signBytes);
}
export const mac = async ({ rid, k }, domain, m) => callCore("pair.mac", { lang: resolveWebLang(), rid, kB64: encode(k), domain, msg: marshalJson(m) });

async function hpkeAesGcm(sk, otherB64, encB64, xB64, info, aad, input, op) {
  const pk = await crypto.subtle.importKey("raw", fromB64Url(otherB64), "X25519", false, []);
  const dh = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pk }, sk, 256));
  const { keyB64, ivB64 } = callCore("pair.hpke_derive", { lang: resolveWebLang(), dhB64: encode(dh), encB64, xB64, info });
  const key = await crypto.subtle.importKey("raw", fromB64Url(keyB64), "AES-GCM", false, [op]);
  return new Uint8Array(await crypto.subtle[op]({ name: "AES-GCM", iv: fromB64Url(ivB64), additionalData: utf(aad) }, key, input));
}
export async function sealBox(x, info, aad, input) {
  const pair = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const enc = encode(await publicBytes(pair));
  return { enc, ct: encode(await hpkeAesGcm(pair.privateKey, x, enc, x, info, aad, input, "encrypt")) };
}
export const openBox = (keys, info, aad, enc, ct) => hpkeAesGcm(keys.decrypt, enc, enc, keys.x, info, aad, fromB64Url(ct), "decrypt");

// ---- Browser Event, WebRTC & Mailbox I/O Glue ----

function waitEvent(target, event, signal) {
  return new Promise((resolve, reject) => {
    const clean = () => { target.removeEventListener(event, ok); target.removeEventListener("close", bad); target.removeEventListener("error", bad); signal.removeEventListener("abort", bad); };
    const ok = (e) => { clean(); resolve(e); };
    const bad = () => { clean(); reject(Object.assign(Error(msg("conn_interrupted")), { code: "OFFLINE" })); };
    target.addEventListener(event, ok); target.addEventListener("close", bad); target.addEventListener("error", bad); signal.addEventListener("abort", bad);
    if (signal.aborted) bad();
  });
}

export async function installAnswer(pc, sdp, signal) {
  const { baseSdp, firstBucket, groups, offsets } = callCore("pair.prepare_install_answer", { lang: resolveWebLang(), sdp });
  await pc.setRemoteDescription({ type: "answer", sdp: baseSdp });
  const started = performance.now();
  for (let i = firstBucket; i < 3; i++) {
    if (!groups[i].length) continue;
    const delay = offsets[i] - offsets[firstBucket] - (performance.now() - started);
    if (delay > 0) {
      await new Promise((r) => {
        const done = () => { clearTimeout(t); pc.removeEventListener("iceconnectionstatechange", ch); r(); };
        const ch = () => { if (["connected", "completed"].includes(pc.iceConnectionState)) done(); };
        const t = setTimeout(done, delay); pc.addEventListener("iceconnectionstatechange", ch); ch();
      });
    }
    signal.throwIfAborted();
    if (["connected", "completed"].includes(pc.iceConnectionState)) break;
    for (const candidate of groups[i]) await pc.addIceCandidate({ candidate, sdpMLineIndex: 0 });
  }
  await pc.addIceCandidate(null);
}

export async function selectedPath(pc) {
  const stats = await pc.getStats();
  for (const t of stats.values()) {
    if (t.type !== "transport" || !t.selectedCandidatePairId) continue;
    const pair = stats.get(t.selectedCandidatePairId);
    if (!pair || pair.state !== "succeeded") continue;
    const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
    return callCore("pair.classify_selected_path", {
      lang: resolveWebLang(), local: String(local?.candidateType || ""), remote: String(remote?.candidateType || ""),
      ip: String(remote?.address || remote?.ip || ""), rtt: Math.round((pair.currentRoundTripTime ?? -0.001) * 1000),
    });
  }
  return { type: "p2p-webrtc", rtt: -1 };
}

async function mailbox(r, room, sid, signal) {
  const endpoint = callCore("pair.validate_signal_address", { lang: resolveWebLang(), r });
  if (!endpoint.startsWith("wss://") || (typeof location !== "undefined" && new URL(endpoint).host === location.host)) fail(msg("use_indep_signal"));
  const ws = new WebSocket(endpoint + "?room=" + room);
  signal.addEventListener("abort", () => ws.close(), { once: true });
  const readRaw = async () => (await waitEvent(ws, "message", signal)).data;
  const exchange = async (message) => {
    ws.send(callCore("pair.signal_send", { lang: resolveWebLang(), msg: marshalJson(message) }));
    return callCore("pair.signal_reply", { lang: resolveWebLang(), raw: await readRaw(), sid });
  };
  try {
    const joinMsg = callCore("pair.signal_challenge", { lang: resolveWebLang(), raw: await readRaw(), room, sid });
    if ((await exchange(joinMsg)).t !== "joined") fail(msg("identity"));
    return { exchange, close: () => ws.close() };
  } catch (e) { ws.close(); throw e; }
}

function directMailbox(origin, signal) {
  const u = new URL(origin);
  if (u.protocol !== "https:" || u.origin !== origin || origin === pageOrigin()) fail(msg("direct_unavail"));
  return {
    close() {},
    async exchange(message) {
      const res = await fetch(origin + "/v1/offer", {
        method: "POST", body: canonical(message), headers: { "Content-Type": "application/json" },
        signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      });
      if (!res.ok) fail(msg("direct_unavail"), "OFFLINE");
      return callCore("pair.parse_canonical", { lang: resolveWebLang(), raw: await res.text() });
    },
  };
}

async function introduce(invite, keys, sid, c, signal, alias, stun_urls, manualFallback = "") {
  const { rid, r, qr } = invite;
  const prep = callCore("pair.build_pair_init", {
    lang: resolveWebLang(), rid, r, sid, c, ed: keys.ed, x: keys.x,
    manualFallback, inviteFallback: invite.fallback_url || "", pageOrigin: pageOrigin(),
  });
  const ws = prep.direct ? httpsMailbox(r, signal) : await mailbox(r, "i_" + rid, sid, signal);
  try {
    const signedInit = { ...prep.msg, sig: encode(await crypto.subtle.sign("Ed25519", keys.signing, fromB64Url(prep.signBytes))) };
    const init = { ...signedInit, mac: await mac(invite, "loom/pair/1/init", signedInit) };
    const reply = await ws.exchange(init);
    const ver = callCore("pair.verify_pair_accept", {
      lang: resolveWebLang(), rid, kB64: encode(invite.k), r, qr: qr || null,
      initCanon: canonical(init), c, keysEd: keys.ed, replyRaw: canonical(reply),
      alias, stuns: stun_urls, effFallback: prep.effFallback, nowSec: nowSec(),
    });
    await verifyBytesSig(ver.ed, ver.sig, ver.verifyBytes);
    return { profile: ver.profile, ws, rid, prev: ver.prev, s: ver.s };
  } catch (e) { ws.close(); throw e; }
}

async function gather(pc, signal) {
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== "complete") {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(t); pc.removeEventListener("icegatheringstatechange", on); signal.removeEventListener("abort", done); resolve(); };
      const on = () => { if (pc.iceGatheringState === "complete") done(); };
      const t = setTimeout(done, 1500); pc.addEventListener("icegatheringstatechange", on); signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
  signal.throwIfAborted();
  return pc.localDescription.sdp;
}

async function authorize(dc, keys, profile, sid, c, s, prev, pairing, signal, path = "dc", onWelcome = null) {
  const sendCtrl = async (payload, expected) => {
    const m = await sign(keys, "loom/" + path + "/1/" + payload.t, payload);
    signal.throwIfAborted();
    const meta = utf(callCore("pair.prepare_control_frame", { lang: resolveWebLang(), msg: marshalJson(m) }));
    const frame = new Uint8Array(4 + meta.length);
    new DataView(frame.buffer).setUint32(0, meta.length); frame.set(meta, 4);
    dc.send(frame);
    let rawReply;
    for (;;) {
      const ev = await waitEvent(dc, "message", signal);
      const hdrLen = new DataView(ev.data).getUint32(0);
      if (hdrLen > 4096) fail(msg("ctrl_frame_limit"));
      const bodyStr = utfStr(new Uint8Array(ev.data, 4, hdrLen));
      const metaObj = JSON.parse(bodyStr);
      if (metaObj.id === 0 && metaObj.t === expected) {
        callCore("pair.verify_control_frame", { lang: resolveWebLang(), totalBytes: ev.data.byteLength, hdrLen, bodyRaw: bodyStr });
        rawReply = bodyStr; break;
      }
      if (pairing) fail(msg("identity"));
    }
    const ver = callCore("pair.verify_authorize_reply", {
      lang: resolveWebLang(), path, nodeId: profile.node_id, deviceId: profile.device_id,
      sid, expectedTag: expected, sentCanon: canonical(m), replyRaw: rawReply,
      grantEpoch: profile.grant_epoch, expectedOrigin: "", nowSec: nowSec(),
    });
    await verifyBytesSig(profile.identity.ed, ver.sig, ver.verifyBytes);
    return ver;
  };
  const hello = callCore("pair.build_auth_hello", { path, nodeId: profile.node_id, deviceId: profile.device_id, sid, prev, c, s, origin: "", rid: "", nowSec: nowSec() });
  const welcome = await sendCtrl(hello, "welcome");
  if (onWelcome) await onWelcome(welcome.reply);
  const fin = callCore("pair.build_auth_finish", { path, nodeId: profile.node_id, deviceId: profile.device_id, sid, pairing, prev: welcome.replyDigest, challenge: welcome.reply.challenge });
  const grant = await sendCtrl(fin, "grant");
  return { caps: welcome.reply, prev: grant.replyDigest };
}

// ---- 3-Tier Happy Eyeballs & Pairing Relay Fallback ----

export async function routeThreeTierWeb({
  canLan, hasRelay = false, hasFallback, signal, tryLan, tryP2p, tryRelay, tryFallback,
  lanHeadStartMs = 150, p2pRelayStaggerMs = 400, relayFallbackStaggerMs = 1200,
}) {
  signal?.throwIfAborted();
  const useRelay = Boolean(hasRelay && typeof tryRelay === "function"), useFallback = Boolean(hasFallback);
  const tightP2p = Boolean(useRelay || useFallback);
  const raceAbort = new AbortController();
  const branchSignal = signal ? AbortSignal.any([signal, raceAbort.signal]) : raceAbort.signal;
  const gate = () => { let done = false, r; const promise = new Promise((x) => { r = x; }); return { promise, get done() { return done; }, fire() { if (!done) { done = true; r(); } } }; };
  const waitGate = (ms, g) => (ms <= 0 || g.done || branchSignal.aborted) ? Promise.resolve() : new Promise((r) => {
    const fin = () => { clearTimeout(t); branchSignal.removeEventListener("abort", fin); r(); };
    const t = setTimeout(fin, ms); branchSignal.addEventListener("abort", fin, { once: true }); g.promise.then(fin);
  });
  const lanDone = gate(), p2pStarted = gate(), p2pDone = gate(), relayStarted = gate(), relayDone = gate();
  let settled = false, winner = null, terminalErr = null, finished = 0;
  const errs = [null, null, null, null], expected = (canLan ? 1 : 0) + 1 + (useRelay ? 1 : 0) + (useFallback ? 1 : 0);
  let resolveRace, rejectRace;
  const raceDone = new Promise((res, rej) => { resolveRace = res; rejectRace = rej; });
  const win = (p) => { if (settled) { try { p?.close?.(); } catch {} return; } settled = true; winner = p; raceAbort.abort(); resolveRace(p); };
  const lose = (idx, err) => {
    finished++; if (settled) return;
    if (signal?.aborted) { settled = true; raceAbort.abort(); rejectRace(signal.reason || err); return; }
    const dec = callCore("pair.route_err_decision", {
      errCode: String(err?.code || ""), hasFb: Boolean(idx === 3 ? err : errs[3]),
      hasRelay: Boolean(idx === 2 ? err : errs[2]), hasP2p: Boolean(idx === 1 ? err : errs[1]), hasLan: Boolean(idx === 0 ? err : errs[0]),
    });
    if (dec.isTerminal) { settled = true; terminalErr = err; raceAbort.abort(); rejectRace(err); return; }
    errs[idx] = err;
    if (finished >= expected) { settled = true; rejectRace((dec.finalSlot >= 0 ? errs[dec.finalSlot] : null) || Object.assign(Error("connection failed"), { code: "OFFLINE" })); }
  };
  const runBranch = async (idx, waitFn, startG, doneG, execFn) => {
    try {
      await waitFn();
      if (settled || branchSignal.aborted) { startG?.fire(); doneG?.fire(); lose(idx, Object.assign(Error("skipped"), { code: "SKIPPED" })); return; }
      startG?.fire(); const r = await execFn(); doneG?.fire(); win(r);
    } catch (e) { startG?.fire(); doneG?.fire(); lose(idx, e); }
  };
  if (canLan) runBranch(0, () => Promise.resolve(), null, lanDone, () => tryLan(branchSignal)); else lanDone.fire();
  runBranch(1, () => (canLan ? waitGate(lanHeadStartMs, lanDone) : Promise.resolve()), p2pStarted, p2pDone, () => tryP2p(tightP2p, branchSignal));
  if (useRelay) runBranch(2, async () => { await p2pStarted.promise; await waitGate(p2pRelayStaggerMs, p2pDone); }, relayStarted, relayDone, () => tryRelay(branchSignal));
  else { relayStarted.fire(); relayDone.fire(); }
  if (useFallback) runBranch(3, async () => { await (useRelay ? relayStarted.promise : p2pStarted.promise); await waitGate(relayFallbackStaggerMs, useRelay ? relayDone : p2pDone); }, null, null, () => tryFallback(branchSignal));
  try { return await raceDone; } finally { if (!winner && !terminalErr) raceAbort.abort(); }
}

export async function probeDirectPeer(options) {
  const { profile, signal } = options;
  if (!profile?.signal_url?.startsWith("wss:")) fail(msg("direct_probe_wss"), "OFFLINE");
  return routeThreeTierWeb({
    canLan: Boolean(profile.direct_url), hasRelay: false, hasFallback: false, signal,
    tryLan: (s) => attemptPeer({ ...options, signal: s }, profile.direct_url, 2000),
    tryP2p: (_t, s) => attemptPeer({ ...options, signal: s }, undefined, options.p2pProbeTimeoutMs ?? 4500),
    tryFallback: () => fail("no fallback", "OFFLINE"),
  });
}

export async function pairWithRelayFallback({ tryDirect, tryRelay, hasRelay = true, hasFallbackUrl = false, signal, stage = () => {} }) {
  try { return await tryDirect(); } catch (directErr) {
    const dec = callCore("pair.pair_direct_fail", {
      lang: resolveWebLang(), aborted: Boolean(signal?.aborted), errCode: String(directErr?.code || ""),
      persisted: Boolean(directErr?.persisted), pairIntroduced: Boolean(directErr?.pairIntroduced),
      hasRelay: Boolean(hasRelay && typeof tryRelay === "function"), hasFallbackUrl: Boolean(hasFallbackUrl),
    });
    if (dec.action === "rethrow") throw directErr;
    if (dec.action === "fail") fail(dec.msg, dec.code);
    stage(dec.stage);
    try { return await tryRelay(); } catch (relayErr) {
      const rdec = callCore("pair.pair_relay_fail", {
        lang: resolveWebLang(), aborted: Boolean(signal?.aborted), errCode: String(relayErr?.code || ""),
        errMsg: String(relayErr?.message || ""), persisted: Boolean(relayErr?.persisted), hasFallbackUrl: Boolean(hasFallbackUrl),
      });
      if (rdec.action === "rethrow") throw relayErr;
      fail(rdec.msg, rdec.code);
    }
  }
}

export async function connectPeer(options) {
  const { profile, invite, signal } = options;
  const plan = callCore("pair.plan_connect", {
    hasInvite: Boolean(invite), inviteR: String(invite?.r || ""), inviteFallback: String(invite?.fallback_url || ""),
    manualFallback: String(options.fallback_url || ""), relayEnabled: options.relayEnabled !== false,
    profile: profile || {}, pageOrigin: pageOrigin(), nowSec: nowSec(),
  });
  if (plan.mode === "pair_wss") {
    return pairWithRelayFallback({
      hasRelay: plan.hasRelay, hasFallbackUrl: plan.hasFallbackUrl, signal, stage: options.stage,
      tryDirect: () => attemptPeer(options, undefined, options.p2pPairDirectTimeoutMs ?? plan.directTimeoutMs),
      tryRelay: () => relayPeer(options, options.relayPairTimeoutMs ?? plan.relayTimeoutMs),
    });
  }
  if (plan.mode === "single_attempt") return attemptPeer(options, undefined, plan.timeoutMs);
  return routeThreeTierWeb({
    canLan: plan.canLan, hasRelay: plan.hasRelay, hasFallback: plan.hasFallback, signal,
    lanHeadStartMs: plan.lanHeadStartMs, p2pRelayStaggerMs: plan.p2pRelayStaggerMs, relayFallbackStaggerMs: plan.relayFallbackStaggerMs,
    tryLan: (s) => attemptPeer({ ...options, signal: s }, profile.direct_url, 1800),
    tryP2p: (tight, s) => attemptPeer({ ...options, signal: s }, undefined, tight ? (options.p2pFallbackTimeoutMs ?? 1800) : 18000),
    tryRelay: (s) => { options.stage?.(msg("switch_relay")); return relayBestPeer({ ...options, signal: s }, plan.cachedRelayUrls); },
    tryFallback: (s) => { options.stage?.(msg("switch_fallback")); return fallbackHttpsPeer(profile, options.keys, plan.fbOrigin, s, options.fetchImpl); },
  });
}

// ---- Encrypted Relay & WebRTC Session Runners ----

async function deriveRelayCipher(localPrivKey, peerPubRaw, sid, nodeId, deviceId, c, s) {
  const peerKey = await crypto.subtle.importKey("raw", peerPubRaw, { name: "X25519" }, false, []);
  const dh = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peerKey }, localPrivKey, 256));
  const dk = callCore("pair.relay_derive_keys", { lang: resolveWebLang(), dhB64: encode(dh), sid, nodeId, deviceId, c, s });
  const sendKey = await crypto.subtle.importKey("raw", fromB64Url(dk.c2nKey), { name: "AES-GCM" }, false, ["encrypt"]);
  const recvKey = await crypto.subtle.importKey("raw", fromB64Url(dk.n2cKey), { name: "AES-GCM" }, false, ["decrypt"]);
  let sendSeq = 0, recvSeq = 0;
  return {
    async seal(plainU8) {
      const p = callCore("pair.relay_seal_params", { lang: resolveWebLang(), ivBase: dk.c2nIv, aadPrefix: dk.aadPrefix, seq: sendSeq });
      sendSeq = p.nextSeq;
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: fromB64Url(p.iv), additionalData: fromB64Url(p.aad) }, sendKey, plainU8));
      const hdr = fromB64Url(p.hdr), out = new Uint8Array(hdr.byteLength + ct.byteLength);
      out.set(hdr, 0); out.set(ct, hdr.byteLength); return out;
    },
    async open(wireU8) {
      if (wireU8.byteLength < 26) throw Error("relay frame header mismatch");
      const p = callCore("pair.relay_open_params", {
        lang: resolveWebLang(), ivBase: dk.n2cIv, aadPrefix: dk.aadPrefix,
        hdr10: encode(wireU8.subarray(0, 10)), totalByteLen: wireU8.byteLength, expectedSeq: recvSeq,
      });
      const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64Url(p.iv), additionalData: fromB64Url(p.aad) }, recvKey, wireU8.subarray(10)));
      recvSeq = p.nextSeq; return pt;
    },
  };
}

function createEncryptedRelayChannel(ws, cipher) {
  const ls = { message: new Set(), close: new Set(), error: new Set(), open: new Set() };
  let sendQ = Promise.resolve(), recvQ = Promise.resolve(), closed = false;
  const emit = (t, ev) => { ch["on" + t]?.(ev); for (const cb of [...ls[t]]) cb(ev); };
  const close = () => { if (closed) return; closed = true; try { ws.close(); } catch {} emit("close", { type: "close" }); };
  ws.addEventListener("close", () => { if (!closed) { closed = true; emit("close", { type: "close" }); } });
  ws.addEventListener("error", () => emit("error", { type: "error" }));
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") return;
    const raw = new Uint8Array(ev.data);
    recvQ = recvQ.then(async () => {
      if (closed) return;
      try { const pt = await cipher.open(raw); emit("message", { data: pt.buffer.slice(pt.byteOffset, pt.byteOffset + pt.byteLength) }); } catch { close(); }
    });
  });
  const ch = {
    binaryType: "arraybuffer", bufferedAmount: 0, bufferedAmountLowThreshold: 65536, onopen: null, onclose: null, onerror: null, onmessage: null,
    get readyState() { return closed ? "closed" : ws.readyState === WebSocket.OPEN ? "open" : "closed"; },
    addEventListener(t, fn) { ls[t]?.add(fn); }, removeEventListener(t, fn) { ls[t]?.delete(fn); },
    send(data) {
      if (closed || ws.readyState !== WebSocket.OPEN) throw Error("relay closed");
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      sendQ = sendQ.then(async () => { if (!closed && ws.readyState === WebSocket.OPEN) { const e = await cipher.seal(u8); if (!closed && ws.readyState === WebSocket.OPEN) ws.send(e); } }).catch(close);
    },
    close,
  };
  return ch;
}

async function openOfferAnswer(reply, profile, keys, offer, c, expectedPath, pairS, requireTicket) {
  const ver = callCore("pair.verify_signal_answer_outer", {
    lang: resolveWebLang(), nodeId: profile.node_id, deviceId: profile.device_id,
    sid: offer.sid, offerCanon: canonical(offer), replyRaw: canonical(reply), nowSec: nowSec(),
  });
  await verifyBytesSig(profile.identity.ed, ver.sig, ver.verifyBytes);
  const innerRaw = utfStr(await openBox(keys, "loom/signal/1/answer", ver.aad, ver.enc, ver.ct));
  return { data: callCore("pair.verify_signal_answer_inner", { lang: resolveWebLang(), innerRaw, c, expectedPath, pairS: pairS || "", requireTicket }), replyDigest: ver.replyDigest };
}

async function buildEncryptedOffer(profile, keys, sid, c, prev, path, payload) {
  const parts = callCore("pair.build_signal_offer", {
    lang: resolveWebLang(), nodeId: profile.node_id, deviceId: profile.device_id,
    grantEpoch: profile.grant_epoch, sid, c, prev, nowSec: nowSec(), path, payload,
  });
  const encrypted = await sealBox(profile.identity.x, "loom/signal/1/offer", parts.outerCanon, utf(parts.bodyCanon));
  return sign(keys, "loom/signal/1/offer", { ...parts.outer, ...encrypted });
}

async function finishRelaySession({ rws, cipher, keys, profile, sid, c, ans, replyDigest, life, signal, pairing = false, onWelcome = null }) {
  const dc = createEncryptedRelayChannel(rws, cipher);
  const started = performance.now();
  let auth = await authorize(dc, keys, profile, sid, c, ans.s, replyDigest, pairing, life, "relay", onWelcome);
  const rtt = Math.max(0, Math.round(performance.now() - started));
  let closed = false, renewedAt = Date.now(), renewing = false;
  const refresh = async () => {
    if (!callCore("pair.lease_needs_refresh", { closed, renewing, nowMs: Date.now(), renewedAtMs: renewedAt, intervalMs: 660000 })) return;
    renewing = true;
    try { auth = await authorize(dc, keys, profile, sid, c, ans.s, auth.prev, false, signal, "relay"); renewedAt = Date.now(); } catch { dc.close(); } finally { renewing = false; }
  };
  const timer = setInterval(refresh, 60000);
  const close = () => { closed = true; clearInterval(timer); dc.close(); };
  return { profile, dc, pc: null, auth, refresh, close, path: { type: "relay", rtt, publicRelay: Boolean(ans.public_relay), maxTransferBytes: Number.isInteger(ans.max_transfer_bytes) ? ans.max_transfer_bytes : 5242880 } };
}

export async function relayDirectPeer({ profile, keys, signal, wsFactory = (url) => new WebSocket(url) }, relayUrl, timeoutMs = 8000) {
  const normUrl = normalizeRelayUrl(relayUrl);
  if (!relayUrlValid(normUrl)) fail(msg("invalid_relay_url"));
  if (!pairProofFresh(profile.pair_proof, profile.node_id, profile.device_id)) fail(msg("missing_pair_proof"));
  const life = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const sid = random(), c = random();
  callCore("pair.verify_paired_keys", { lang: resolveWebLang(), nodeId: profile.node_id, deviceId: profile.device_id, nodeEd: profile.identity.ed, deviceEd: keys.ed, checkPolicy: false, policy: "" });
  const eph = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const offer = await buildEncryptedOffer(profile, keys, sid, c, "", "relay", encode(await publicBytes(eph)));
  const rws = wsFactory(normUrl);
  rws.binaryType = "arraybuffer";
  life.addEventListener("abort", () => { try { rws.close(); } catch {} }, { once: true });
  try {
    if (rws.readyState !== WebSocket.OPEN) await waitEvent(rws, "open", life);
    rws.send(JSON.stringify({ t: "direct_dial", v: 1, sid, src_node_id: profile.device_id, dst_node_id: profile.node_id, pair_proof: profile.pair_proof, offer }));
    const readText = async () => {
      const raw = (await waitEvent(rws, "message", life)).data;
      if (typeof raw !== "string") fail(msg("conn_interrupted"), "RELAY_REJECTED");
      return raw;
    };
    const answerObj = callCore("pair.verify_relay_direct_answer", { lang: resolveWebLang(), raw: await readText(), sid });
    const { data: ans, replyDigest } = await openOfferAnswer(answerObj, profile, keys, offer, c, "relay", "", false);
    callCore("pair.verify_relay_ready", { lang: resolveWebLang(), raw: await readText() });
    const cipher = await deriveRelayCipher(eph.privateKey, fromB64Url(ans.relay_x), sid, profile.node_id, profile.device_id, c, ans.s);
    return await finishRelaySession({ rws, cipher, keys, profile, sid, c, ans, replyDigest, life, signal });
  } catch (err) { try { rws.close(); } catch {} throw err; }
}

export async function relayMultiDirectPeer(options, relayUrls, timeoutMs = 8000) {
  const urls = normalizeRelayUrls(relayUrls);
  if (!urls.length) fail(msg("no_standby_relays"), "OFFLINE");
  if (urls.length === 1) return relayDirectPeer(options, urls[0], timeoutMs);
  const raceAbort = new AbortController();
  const branchSignal = options.signal ? AbortSignal.any([options.signal, raceAbort.signal]) : raceAbort.signal;
  return new Promise((resolve, reject) => {
    let settled = false, rem = urls.length, lastErr = null;
    for (const url of urls) {
      relayDirectPeer({ ...options, signal: branchSignal }, url, timeoutMs).then(
        (peer) => { if (settled) { try { peer?.close?.(); } catch {} return; } settled = true; raceAbort.abort(); resolve(peer); },
        (err) => {
          rem--; if (settled) return;
          const dec = callCore("pair.route_err_decision", { errCode: String(err?.code || ""), hasFb: false, hasRelay: true, hasP2p: false, hasLan: false });
          if (options.signal?.aborted || dec.isTerminal) { settled = true; raceAbort.abort(); reject(options.signal?.aborted ? options.signal.reason || err : err); return; }
          lastErr = err;
          if (rem === 0) { settled = true; reject(lastErr || Object.assign(Error("all standby relays failed"), { code: "OFFLINE" })); }
        },
      );
    }
  });
}

async function relayBestPeer(options, cachedRelayUrls) {
  const { profile, signal } = options;
  if (cachedRelayUrls.length > 0 && pairProofFresh(profile.pair_proof, profile.node_id, profile.device_id)) {
    try { return await relayMultiDirectPeer(options, cachedRelayUrls, 8000); } catch (err) {
      signal?.throwIfAborted();
      if (callCore("pair.route_err_decision", { errCode: String(err?.code || ""), hasFb: false, hasRelay: true, hasP2p: false, hasLan: false }).isTerminal) throw err;
    }
  }
  return relayPeer(options);
}

export async function relayPeer({ profile, keys, invite, alias = "", stuns = [], fallback_url = "", persist, signal, stage = () => {}, wsFactory = (url) => new WebSocket(url) }, timeoutMs = 10000) {
  const life = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const sid = random(), c = random();
  const eph = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  let ws, pair = null, activeProfile = profile, reply, offer;
  try {
    if (invite) { stage(msg("relay_rendezvous")); pair = await introduce(invite, keys, sid, c, life, alias, stuns, fallback_url); ({ ws, profile: activeProfile } = pair); }
    callCore("pair.verify_paired_keys", { lang: resolveWebLang(), nodeId: activeProfile.node_id, deviceId: activeProfile.device_id, nodeEd: activeProfile.identity.ed, deviceEd: keys.ed, checkPolicy: false, policy: "" });
    if (!ws) ws = await mailbox(activeProfile.signal_url, activeProfile.node_id, sid, life);
    offer = await buildEncryptedOffer(activeProfile, keys, sid, c, pair?.prev || "", "relay", encode(await publicBytes(eph)));
    stage(msg("relay_negotiate")); reply = await ws.exchange(offer);
  } finally { ws?.close(); }
  const { data: ans, replyDigest } = await openOfferAnswer(reply, activeProfile, keys, offer, c, "relay", pair?.s || "", true);
  const cipher = await deriveRelayCipher(eph.privateKey, fromB64Url(ans.relay_x), sid, activeProfile.node_id, activeProfile.device_id, c, ans.s);
  stage(msg("relay_connect"));
  const rws = wsFactory(ans.relay_url);
  rws.binaryType = "arraybuffer";
  life.addEventListener("abort", () => { try { rws.close(); } catch {} }, { once: true });
  let persisted = false;
  try {
    if (rws.readyState !== 1) await waitEvent(rws, "open", life);
    rws.send(JSON.stringify({ t: "auth", role: "src", node_id: activeProfile.device_id, ticket: ans.ticket }));
    const readyRaw = (await waitEvent(rws, "message", life)).data;
    callCore("pair.verify_relay_ready", { lang: resolveWebLang(), raw: typeof readyRaw === "string" ? readyRaw : "" });
    stage(msg("verify_identity"));
    return await finishRelaySession({
      rws, cipher, keys, profile: activeProfile, sid, c, ans, replyDigest, life, signal, pairing: Boolean(pair),
      onWelcome: pair ? async () => { await persist(activeProfile, keys); persisted = true; } : null,
    });
  } catch (err) { try { rws.close(); } catch {} if (err && typeof err === "object" && persisted) err.persisted = true; throw err; }
}

async function attemptPeer({ profile, keys, invite, alias = "", stuns = [], fallback_url = "", persist, signal, stage = () => {} }, direct, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs ?? (direct ? 2000 : 18000));
  const life = AbortSignal.any([signal, timeout]);
  const sid = random(), c = random();
  const phaseLabel = (phaseKey) => callCore("pair.phase_label", { lang: resolveWebLang(), phaseKey });
  let ws, pc, pair, persisted = false, phaseKey = "rendezvous";
  try {
    if (!(invite?.r || profile?.signal_url)?.startsWith("https:") && !globalThis.RTCPeerConnection) fail(msg("no_webrtc"), "PLATFORM");
    stage(phaseLabel(phaseKey));
    if (invite) { pair = await introduce(invite, keys, sid, c, life, alias, stuns, fallback_url); ({ ws, profile } = pair); }
    callCore("pair.verify_paired_keys", { lang: resolveWebLang(), nodeId: profile.node_id, deviceId: profile.device_id, nodeEd: profile.identity.ed, deviceEd: keys.ed, checkPolicy: true, policy: String(profile.policy || "") });
    if (profile.signal_url.startsWith("https:")) return await httpsPeer(profile, keys, sid, c, pair, signal, life, persist);
    callCore("pair.validate_stuns", { lang: resolveWebLang(), urls: profile.stun_urls });
    phaseKey = "gather"; stage(phaseLabel(phaseKey));
    pc = new RTCPeerConnection({ iceServers: direct ? [] : profile.stun_urls.map((urls) => ({ urls })), bundlePolicy: "max-bundle" });
    const dc = pc.createDataChannel("loom-rpc/1", { ordered: true });
    dc.binaryType = "arraybuffer";
    const gatherPromise = gather(pc, life); gatherPromise.catch(() => {});
    if (!ws) ws = direct ? directMailbox(direct, life) : await mailbox(profile.signal_url, profile.node_id, sid, life);
    const offer = await buildEncryptedOffer(profile, keys, sid, c, pair?.prev || "", "dc", trimOfferSdp(await gatherPromise));
    phaseKey = "sign"; stage(phaseLabel(phaseKey));
    const reply = await ws.exchange(offer); ws.close();
    const { data: answer, replyDigest } = await openOfferAnswer(reply, profile, keys, offer, c, "dc", pair?.s || "", false);
    life.throwIfAborted();
    phaseKey = "connectivity"; stage(phaseLabel(phaseKey));
    await installAnswer(pc, answer.sdp, life);
    if (dc.readyState !== "open") await waitEvent(dc, "open", life);
    const path = await selectedPath(pc);
    phaseKey = "verify"; stage(phaseLabel(phaseKey));
    let auth = await authorize(dc, keys, profile, sid, c, answer.s, replyDigest, !!pair, life, "dc", pair ? async () => { await persist(profile, keys); persisted = true; } : null);
    life.throwIfAborted();
    let closed = false, renewedAt = Date.now(), renewing = false;
    const refresh = async () => {
      if (!callCore("pair.lease_needs_refresh", { closed, renewing, nowMs: Date.now(), renewedAtMs: renewedAt, intervalMs: 660000 })) return;
      renewing = true;
      try { auth = await authorize(dc, keys, profile, sid, c, answer.s, auth.prev, false, AbortSignal.any([signal, AbortSignal.timeout(30000)])); renewedAt = Date.now(); } catch { close(); } finally { renewing = false; }
    };
    const renew = setInterval(refresh, 60000);
    function close() { if (closed) return; closed = true; clearInterval(renew); signal.removeEventListener("abort", close); pc.onconnectionstatechange = null; dc.close(); pc.close(); }
    dc.addEventListener("close", close, { once: true });
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") close(); };
    signal.addEventListener("abort", close, { once: true });
    return { profile, dc, pc, path, auth, close, refresh };
  } catch (err) {
    ws?.close(); pc?.close();
    if (timeout.aborted || err.code === "OFFLINE" || err.name === "NetworkError") {
      throw Object.assign(Error(callCore("pair.attempt_timeout_err", { lang: resolveWebLang(), phaseKey })), { code: "OFFLINE", pairIntroduced: Boolean(pair), persisted, phase: phaseKey });
    }
    if (err && typeof err === "object") { if (pair) err.pairIntroduced = true; if (persisted) err.persisted = true; }
    throw err;
  }
}

// ---- WebKit IndexedDB Non-Extractable CryptoKey Probe Worker ----

async function keyProbe(store) {
  const tmp = "pending:" + random();
  try {
    const keys = await deviceKeys(), copy = structuredClone(keys);
    if (copy?.signing?.type !== "private" || copy?.decrypt?.type !== "private") throw Error();
    await store.write(tmp, keys);
    const restored = await store.read(tmp);
    if (restored?.signing?.type !== "private" || restored?.decrypt?.type !== "private" || restored.signing.extractable || restored.decrypt.extractable) throw Error();
    await verify(keys.ed, "loom/probe", await sign(restored, "loom/probe", { v: 1 }));
    const { enc, ct } = await sealBox(keys.x, "loom/probe", "", utf("probe"));
    if (utfStr(await openBox(restored, "loom/probe", "", enc, ct)) !== "probe") throw Error();
    return restored;
  } catch { fail(msg("key_store_probe"), "PLATFORM"); }
  finally { await store.run((s) => s.delete(tmp)); }
}

if (typeof DedicatedWorkerGlobalScope !== "undefined" && self instanceof DedicatedWorkerGlobalScope) {
  self.onmessage = async () => {
    try { const { LocalStore } = await import("./nodes.mjs"); const db = new LocalStore("loom_key_probe_v1"); try { self.postMessage(await keyProbe(db)); } finally { db.close(); } }
    catch { self.postMessage(null); }
  };
}

export async function storedKeys() {
  const worker = new Worker(new URL("./pair.mjs", import.meta.url), { type: "module" });
  try {
    const keys = await new Promise((resolve) => {
      const done = (k) => { clearTimeout(t); resolve(k); };
      const t = setTimeout(() => resolve(null), 6000);
      worker.onmessage = (e) => done(e.data); worker.onmessageerror = worker.onerror = () => done(null); worker.postMessage("probe");
    });
    if (!keys?.signing || !keys?.decrypt || keys.signing.extractable || keys.decrypt.extractable) fail(msg("key_store_switch"), "PLATFORM");
    return keys;
  } finally { setTimeout(() => worker.terminate(), 0); }
}

// ---- Paired Direct HTTPS & Fallback HTTPS (RFC 9421) ----

function httpsMailbox(r, signal, { originOverride = "", isFallback = false, fetchImpl = fetch } = {}) {
  const origin = isFallback ? normalizeFallbackUrl(originOverride) : new URL(callCore("pair.validate_signal_address", { lang: resolveWebLang(), r })).origin;
  if (isFallback && !fallbackUrlValid(origin)) fail(msg("invalid_fallback"));
  if (pageOrigin() && origin === pageOrigin()) fail(msg("shell_self_req"));
  return {
    close() {},
    async exchange(message) {
      const url = !isFallback && message.t === "pair.init" ? r : origin + (message.t === "hello" ? "/api/session/challenge" : "/api/session/open");
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST", signal, body: canonical(message), headers: { "Content-Type": "application/json" },
          redirect: "error", credentials: isFallback ? "include" : "omit", referrerPolicy: "no-referrer", cache: "no-store",
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        fail(isFallback ? msg("fallback_unreachable", origin) : msg("https_rendezvous_fail"), "OFFLINE");
      }
      const dec = callCore("pair.https_mailbox_resp", {
        lang: resolveWebLang(), status: res.status, contentType: res.headers.get("content-type") || "",
        bodyText: res.status === 401 ? await res.text().catch(() => "") : "", isFallback, isOk: res.ok, origin,
      });
      if (dec.action === "fail") fail(dec.msg, dec.code);
      return callCore("pair.signal_reply", { lang: resolveWebLang(), raw: await res.text(), sid: message.sid });
    },
  };
}

async function httpsSession(profile, keys, sid, c, pair, signal, persist, { originOverride = "", isFallback = false, fetchImpl = fetch } = {}) {
  const origin = isFallback ? normalizeFallbackUrl(originOverride) : new URL(profile.signal_url).origin;
  const ws = httpsMailbox(profile.signal_url, signal, { originOverride: origin, isFallback, fetchImpl });
  const exchange = async (payload, expected) => {
    const m = await sign(keys, "loom/https/1/" + payload.t, payload);
    const reply = await ws.exchange(m);
    const ver = callCore("pair.verify_authorize_reply", {
      lang: resolveWebLang(), path: "https", nodeId: profile.node_id, deviceId: profile.device_id,
      sid, expectedTag: expected, sentCanon: canonical(m), replyRaw: canonical(reply),
      grantEpoch: profile.grant_epoch, expectedOrigin: origin, nowSec: nowSec(),
    });
    await verifyBytesSig(profile.identity.ed, ver.sig, ver.verifyBytes);
    return ver;
  };
  const hello = callCore("pair.build_auth_hello", { path: "https", nodeId: profile.node_id, deviceId: profile.device_id, sid, prev: pair?.prev || "", c, s: pair?.s || "", origin, rid: pair?.rid || "", nowSec: nowSec() });
  const welcome = await exchange(hello, "welcome");
  if (pair) await persist(profile, keys);
  const fin = callCore("pair.build_auth_finish", { path: "https", nodeId: profile.node_id, deviceId: profile.device_id, sid, pairing: Boolean(pair), prev: welcome.replyDigest, challenge: welcome.reply.challenge });
  await exchange(fin, "grant");
  return { caps: welcome.reply, sid, origin, renewAt: performance.now() + 720000 };
}

async function signedRequest(auth, keys, path, init, signal, { credentials = "omit", fetchImpl = fetch } = {}) {
  const uri = new URL(path, auth.origin), method = (init.method || "GET").toUpperCase();
  const bodySha = std64(new Uint8Array(await crypto.subtle.digest("SHA-256", await new Request(uri, { method, body: init.body }).arrayBuffer())));
  const created = String(nowSec()), nonce = random();
  const prep = callCore("pair.build_rfc9421", { lang: resolveWebLang(), origin: auth.origin, sid: auth.sid, path, targetHref: uri.href, method, bodySha256Std64: bodySha, created, nonce });
  const sig = std64(await crypto.subtle.sign("Ed25519", keys.signing, utf(prep.signMsg)));
  const headers = new Headers({
    "Signature-Input": "loom=" + prep.params, Signature: "loom=:" + sig + ":",
    "Content-Digest": prep.contentDigest, "Loom-Session": auth.sid, "Loom-Nonce": nonce, "Loom-Created": created,
  });
  for (const [k, v] of new Headers(init.headers)) if (["accept", "content-type", "if-none-match", "range", "if-range", "last-event-id"].includes(k)) headers.set(k, v);
  return fetchImpl(uri, { method: prep.method, body: init.body, signal, headers, credentials, redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" });
}

export async function fallbackHttpsPeer(profile, keys, fallbackOrigin, signal, fetchImpl = fetch) {
  const origin = normalizeFallbackUrl(fallbackOrigin);
  if (!fallbackUrlValid(origin)) fail(msg("invalid_fallback"));
  const start = performance.now();
  let auth = await httpsSession(profile, keys, random(), random(), null, AbortSignal.any([signal, AbortSignal.timeout(10000)]), null, { originOverride: origin, isFallback: true, fetchImpl });
  let renewing; const end = new AbortController();
  const renewLease = () => (renewing ??= httpsSession(profile, keys, random(), random(), null, AbortSignal.any([signal, end.signal, AbortSignal.timeout(10000)]), null, { originOverride: origin, isFallback: true, fetchImpl }).finally(() => (renewing = null)));
  return {
    auth, profile, path: { type: "fallback-https", rtt: Math.max(0, Math.round(performance.now() - start)) },
    close() { end.abort(); },
    async refresh() { if (!end.signal.aborted && !signal.aborted && performance.now() >= auth.renewAt) auth = await renewLease(); },
    async send(path, init, cancel) {
      const local = AbortSignal.any([cancel, end.signal, signal]);
      if (performance.now() >= auth.renewAt) auth = await renewLease();
      const sendOnce = () => signedRequest(auth, keys, path, init, local, { credentials: "include", fetchImpl });
      const checkResp = async (r) => callCore("pair.https_mailbox_resp", {
        lang: resolveWebLang(), status: r.status, contentType: r.headers.get("content-type") || "",
        bodyText: r.status === 401 ? await r.clone().text().catch(() => "") : "", isFallback: true, isOk: true, origin,
      });
      let res = await sendOnce();
      const d1 = await checkResp(res);
      if (d1.action === "fail" && (d1.code === "CF_AUTH" || d1.code === "REVOKED")) fail(d1.msg, d1.code);
      if (res.status === 401) {
        auth = await renewLease();
        const m = (init.method || "GET").toUpperCase();
        if (m === "GET" || m === "HEAD") {
          res = await sendOnce();
          const d2 = await checkResp(res);
          if (d2.action === "fail" && d2.code === "CF_AUTH") fail(d2.msg, d2.code);
        }
      }
      return res;
    },
  };
}

async function httpsPeer(profile, keys, sid, c, pair, signal, life, persist) {
  const start = performance.now();
  let auth = await httpsSession(profile, keys, sid, c, pair, life, persist);
  let renewing; const end = new AbortController();
  return {
    auth, profile, path: { type: "paired-https", rtt: Math.round(performance.now() - start) },
    close() { end.abort(); },
    async send(path, init, cancel) {
      const local = AbortSignal.any([cancel, end.signal, signal]);
      if (performance.now() >= auth.renewAt) auth = await (renewing ??= httpsSession(profile, keys, random(), random(), null, AbortSignal.any([signal, end.signal, AbortSignal.timeout(12000)])).finally(() => (renewing = null)));
      return signedRequest(auth, keys, path, init, local);
    },
  };
}
