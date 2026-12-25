// Thin browser platform host glue for Loom NodeRuntime, LocalStore & DOM bindings (`nodes.mjs`).
// Zero business logic: all profile validation/serialization, cold-start selection, runtime lifecycle state machine,
// reconnect backoff/cooldown, request/response classification, media LRU policy & NodeManager state run in pure Sidra WasmGC.

import {
  callCore,
  msg,
  connectPeer,
  probeDirectPeer,
  storedKeys,
  invitation,
  selectedPath,
  resolveWebLang,
} from "./pair.mjs";
import { createDataChannelTransport } from "./p2p.js";

const keyRef = (p) => "keys:" + p.node_id + ":" + p.device_id;
const isPaired = (p) => p?.mode === "paired";
const pageOrigin = () => (typeof location !== "undefined" && location?.origin ? location.origin : "");
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const isDocHidden = () => typeof document !== "undefined" && Boolean(document.hidden);
const isNavOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
const isLiveStatus = (status) => callCore("nodes.is_live_status", { status: String(status || "") });

export class DirectError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class P2pTransport {
  constructor(peer, notify) {
    this.peer = peer;
    this.rpc = createDataChannelTransport(peer.dc);
    const stats = async () => {
      if (!this.rpc.isReady() || isDocHidden()) return;
      if (!peer.pc) { notify(peer.path?.type || "relay", this.rpc.getStatus().rttMs); return; }
      try {
        const path = await selectedPath(peer.pc);
        if (this.rpc.isReady()) notify(path.type, path.rtt < 0 ? this.rpc.getStatus().rttMs : path.rtt);
      } catch (err) { if (err.code === "IDENTITY") this.clear(); }
    };
    this.timer = setInterval(stats, 20000);
    this.rpc.onStatus((status) => { if (status === "offline") { clearInterval(this.timer); notify("offline", -1); } });
  }
  async send(path, init, signal) {
    try { return await this.rpc.request(path, { ...init, signal }); } catch (error) {
      if (!callCore("nodes.p2p_should_retry", {
        method: init.method || "GET", path, errMsg: String(error?.message || ""),
        rpcReady: this.rpc.isReady(), docHidden: isDocHidden(), isOnline: isNavOnline(), aborted: signal.aborted,
      })) throw error;
      await new Promise((r) => setTimeout(r, 300 + Math.random() * 400));
      signal.throwIfAborted();
      if (isDocHidden() || !isNavOnline()) throw error;
      return this.rpc.request(path, { ...init, signal });
    }
  }
  clear() { clearInterval(this.timer); this.rpc.close(); this.peer.close(); }
}

export const directProfile = (address, alias, shell, embedded = false) =>
  Object.freeze(callCore("nodes.direct_profile", {
    lang: resolveWebLang(), address: String(address || ""), alias: String(alias || ""),
    shell: String(shell || ""), embedded: Boolean(embedded), randNodeHex: randomId(), randDevHex: randomId(),
  }));

export class HttpTransport {
  #origin; #token;
  constructor(origin, token, fetchImpl, embedded = false) {
    this.embedded = embedded; this.#origin = origin; this.#token = token; this.fetchImpl = fetchImpl;
  }
  clear() { this.#token = ""; }
  async send(path, init, signal) {
    if (typeof path !== "string") throw new DirectError("PATH", msg("invalid_path"));
    const url = new URL(path, this.#origin);
    if (url.origin !== this.#origin) throw new DirectError("PATH", msg("invalid_path"));
    try { callCore("pair.validate_api_path", { lang: resolveWebLang(), path, strictSigned: false, embedded: this.embedded }); }
    catch (e) { throw new DirectError("PATH", e.message); }
    const headers = new Headers();
    for (const [k, v] of new Headers(init.headers)) if (["accept", "content-type", "if-none-match", "range", "if-range", "last-event-id"].includes(k)) headers.set(k, v);
    if (this.#token) headers.set("Authorization", "Bearer " + this.#token);
    return this.fetchImpl(url.href, {
      method: init.method || "GET", body: init.body, headers, signal,
      cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    });
  }
}

export const effectiveFallbackUrl = (profile, caps) => callCore("nodes.effective_fallback_url", { profile: profile || {}, caps: caps || {}, pageOrigin: pageOrigin() });
export const serializeNodeProfileRow = (p) => callCore("nodes.serialize_row", { profile: p || {} });

export function selectColdStartNode({ mode, embedded, sessionSelected, durableSelected, rows = [], hasPairedKeys = () => true }) {
  const keyReadyIds = rows.filter((p) => p && isPaired(p) && hasPairedKeys(p)).map((p) => p.node_id);
  const pickedId = callCore("nodes.select_cold_start", {
    mode: String(mode || ""), embedded: Boolean(embedded),
    sessionSelected: sessionSelected == null ? "" : String(sessionSelected),
    sessionIsNull: sessionSelected === null || sessionSelected === undefined,
    durableSelected: String(durableSelected || ""), rows: rows.filter(Boolean), keyReadyIds,
  });
  return pickedId ? rows.find((p) => p && p.node_id === pickedId) || null : null;
}

export class NodeRuntime {
  #life = new AbortController();
  #h; #transport; #blobs = new Set(); #downloads = new Map(); #media = new Map();
  #grace; #retry; #upgradeTimer = null; #retryFn = null; #keys = null; #dialAbort = null;
  #frozen = false; #resetCursor = false;
  constructor(profile, epoch, { shell, embedded = false, fetchImpl = globalThis.fetch.bind(globalThis), valid = () => true }) {
    let created;
    try { created = callCore("nodes.rt_create", { lang: resolveWebLang(), profile: profile || {}, shell: String(shell || ""), embedded: Boolean(embedded) }); }
    catch (e) { if (e.code === "MODE") throw new DirectError("MODE", e.message); throw e; }
    this.#h = created.handle; this.profile = Object.freeze({ ...profile }); this.scope = created.scope;
    this.epoch = epoch; this.valid = valid; this.fetchImpl = fetchImpl; this.status = created.status; this.rtt = created.rtt;
  }
  get signal() { return this.#life.signal; }
  get frozen() { return this.#frozen; }
  set frozen(v) { this.#frozen = Boolean(v); callCore("nodes.rt_set_frozen", { handle: this.#h, frozen: this.#frozen }); }
  get resetCursor() { return this.#resetCursor; }
  set resetCursor(v) { this.#resetCursor = Boolean(v); callCore("nodes.rt_set_reset_cursor", { handle: this.#h, val: this.#resetCursor }); }
  check() { this.signal.throwIfAborted(); if (!this.valid()) throw new DirectError("REMOVED", msg("node_removed")); }
  setStatus(status) { this.status = status; callCore("nodes.rt_set_status", { handle: this.#h, status, rtt: this.rtt }); this.onStatus?.(status, this.rtt); }
  #pub(status) { this.status = status; this.onStatus?.(status, this.rtt); }
  setFallbackUrl(raw) {
    const res = callCore("nodes.rt_set_fallback", { handle: this.#h, raw: String(raw || ""), pageOrigin: pageOrigin() });
    this.profile = Object.freeze(res.profile);
    if (!res.changed) return;
    this.#dialAbort?.abort();
    if (res.tearDownFallback && this.#transport) {
      clearInterval(this.#upgradeTimer); this.#upgradeTimer = null;
      this.#transport.clear(); this.#transport = null;
      this.rtt = -1; this.#pub(res.status); this.#armGrace(15000, "recover");
    }
    if (res.triggerReconnect && this.#keys) this.reconnect(this.#keys, true);
  }
  #effectiveProfile() { return callCore("nodes.rt_effective_profile", { handle: this.#h, pageOrigin: pageOrigin() }); }
  #armGrace(ms, kind) {
    clearTimeout(this.#grace);
    this.#grace = setTimeout(() => {
      this.#grace = null; if (this.signal.aborted) return;
      const g = callCore("nodes.rt_grace_timeout", { handle: this.#h, lang: resolveWebLang(), kind });
      if (g.becameOffline) { this.reason = g.reason; this.#pub(g.status); }
    }, ms);
  }
  #installTransport(peer, keys) {
    clearInterval(this.#upgradeTimer); this.#upgradeTimer = null;
    const transport = peer.send ? { send: peer.send, clear: peer.close, peer } : new P2pTransport(peer, (status, rtt) => {
      if (this.signal.aborted || this.#transport !== transport) return;
      this.rtt = rtt;
      if (status === "offline") { this.#transport = null; peer.close(); this.recovering(); return this.reconnect(keys); }
      this.setStatus(status);
    });
    const prev = this.#transport; this.#transport = transport;
    if (prev && prev !== transport) { try { prev.clear(); } catch {} }
    if (peer.path?.type === "relay" || peer.path?.type === "fallback-https") {
      this.#upgradeTimer = setInterval(() => this.#tryUpgrade(keys), 30000);
      this.signal.addEventListener("abort", () => clearInterval(this.#upgradeTimer), { once: true });
    }
    return transport;
  }
  async #tryUpgrade(keys) {
    if (!callCore("nodes.rt_can_upgrade", { handle: this.#h, docHidden: isDocHidden(), isOnline: isNavOnline() }).allowed) return;
    callCore("nodes.rt_set_upgrading", { handle: this.#h, val: true });
    try {
      const upgraded = await probeDirectPeer({ keys, profile: this.#effectiveProfile(), signal: this.signal });
      const curType = this.#transport?.peer?.path?.type;
      if (this.signal.aborted || (curType !== "fallback-https" && curType !== "relay")) { upgraded.close(); return; }
      this.#installTransport(upgraded, keys);
      const c = callCore("nodes.rt_on_connected", { handle: this.#h, pathType: upgraded.path.type, rtt: upgraded.path.rtt, caps: upgraded.auth.caps || null });
      this.#resetCursor = c.resetCursor; this.caps = upgraded.auth.caps; this.rtt = c.rtt;
      this.onConnected?.(this.caps); this.#pub(c.status);
    } catch {} finally { callCore("nodes.rt_set_upgrading", { handle: this.#h, val: false }); }
  }
  #makePairedResume(keys, flipOffline = false) {
    return () => {
      const dec = callCore("nodes.rt_on_resume", { handle: this.#h, docHidden: isDocHidden(), mode: "paired", flipOfflineToConnecting: flipOffline });
      if (dec.action === "ignore") return;
      clearTimeout(this.#retry);
      if (dec.action === "reconnect") { if (dec.setConnecting) this.#pub("connecting"); return this.reconnect(keys, true); }
      if (dec.transportType === "fallback-https") { this.#transport?.peer?.refresh?.().catch(() => {}); this.#tryUpgrade(keys); return; }
      if (dec.transportType === "relay") { this.#transport?.peer?.refresh?.().catch(() => {}); this.#transport?.rpc?.resume(); this.#tryUpgrade(keys); return; }
      this.#transport?.peer?.refresh?.(); this.#transport?.rpc?.resume();
    };
  }
  async attach(keys, initial) {
    this.check(); this.#keys = keys;
    const dial = new AbortController(); this.#dialAbort = dial;
    let peer;
    try { peer = initial || await connectPeer({ keys, profile: this.#effectiveProfile(), signal: AbortSignal.any([this.signal, dial.signal]), fetchImpl: this.fetchImpl }); }
    catch (err) { dial.signal.throwIfAborted(); throw err; }
    finally { if (this.#dialAbort === dial) this.#dialAbort = null; }
    try { dial.signal.throwIfAborted(); this.check(); } catch (e) { peer.close(); throw e; }
    this.#installTransport(peer, keys);
    if (!this.watchingNetwork && (!peer.send || peer.path.type === "fallback-https")) {
      const resume = this.#makePairedResume(keys, false); this.#retryFn = resume;
      this.#ensureWatchers(resume, () => clearTimeout(this.#retry));
    }
    clearTimeout(this.#grace); this.#grace = null;
    const c = callCore("nodes.rt_on_connected", { handle: this.#h, pathType: peer.path.type, rtt: peer.path.rtt, caps: peer.auth.caps || null });
    this.#resetCursor = c.resetCursor; this.reason = ""; this.caps = peer.auth.caps; this.rtt = c.rtt;
    this.onConnected?.(this.caps); this.#pub(c.status);
  }
  #ensureWatchers(resume, park) {
    if (this.watchingNetwork || typeof window === "undefined" || typeof document === "undefined") return;
    this.watchingNetwork = true;
    const opts = { signal: this.signal };
    window.addEventListener("online", resume, opts); window.addEventListener("offline", park, opts); window.addEventListener("pageshow", resume, opts);
    document.addEventListener("visibilitychange", () => (document.hidden ? park() : resume()), opts);
    const conn = navigator?.connection || navigator?.mozConnection || navigator?.webkitConnection;
    if (conn && typeof conn.addEventListener === "function") { try { conn.addEventListener("change", resume, opts); } catch {} }
    this.signal.addEventListener("abort", park, { once: true });
  }
  retryNow() { if (!this.signal.aborted && callCore("nodes.rt_retry_now", { handle: this.#h }).allowed) this.#retryFn?.(); }
  recovering() {
    if (this.signal.aborted) return;
    const r = callCore("nodes.rt_recovering", { handle: this.#h });
    if (!r.startGrace) return;
    this.rtt = -1; this.#pub(r.status); this.#armGrace(15000, "recover");
  }
  reconnect(keys, immediate = false) {
    if (this.signal.aborted) return;
    const plan = callCore("nodes.rt_plan_reconnect", { handle: this.#h, immediate, nowMs: Date.now(), docHidden: isDocHidden(), isOnline: isNavOnline(), jitter01: Math.random(), httpMode: false });
    if (!plan.shouldSchedule) return;
    clearTimeout(this.#retry);
    this.#retry = setTimeout(async () => {
      if (this.signal.aborted || !callCore("nodes.rt_on_dial_start", { handle: this.#h, docHidden: isDocHidden(), isOnline: isNavOnline(), httpMode: false }).allowed) return;
      try { await this.attach(keys); } catch (err) {
        if (this.signal.aborted) return;
        const d = callCore("nodes.rt_on_dial_error", { handle: this.#h, lang: resolveWebLang(), errCode: String(err?.code || ""), errMsg: String(err?.message || ""), nowMs: Date.now(), isHttp: false });
        if (d.clearMedia) this.#media.clear(); if (d.callOnRevoke) this.onRevoke?.();
        if (d.setStatus) { this.reason = d.reason; this.#pub(d.status); }
      } finally {
        if (!this.signal.aborted) { const fin = callCore("nodes.rt_on_dial_finally", { handle: this.#h, docHidden: isDocHidden(), isOnline: isNavOnline(), httpMode: false }); if (fin.reschedule) this.reconnect(keys, fin.immediate); }
      }
    }, plan.delayMs);
  }
  connectBackground(keys) {
    this.check();
    const bg = callCore("nodes.rt_connect_bg", { handle: this.#h, lang: resolveWebLang(), mode: "paired" });
    this.reason = bg.reason; this.#pub(bg.status); this.#armGrace(bg.graceMs, "cold_paired");
    const resume = this.#makePairedResume(keys, true); this.#retryFn = resume;
    if (isPaired(this.profile) && keys?.signing && keys?.decrypt) { this.#ensureWatchers(resume, () => clearTimeout(this.#retry)); if (typeof document !== "undefined") this.reconnect(keys, true); }
  }
  connectBackgroundHttp(token = "") {
    this.check();
    const bg = callCore("nodes.rt_connect_bg", { handle: this.#h, lang: resolveWebLang(), mode: "http" });
    this.reason = bg.reason; this.#pub(bg.status); this.#armGrace(bg.graceMs, "cold_http");
    this.#watchHttp(token); this.retryNow();
  }
  #watchHttp(token) {
    const dialHttp = (immediate = false) => {
      if (this.signal.aborted) return;
      const plan = callCore("nodes.rt_plan_reconnect", { handle: this.#h, immediate, nowMs: Date.now(), docHidden: isDocHidden(), isOnline: isNavOnline(), jitter01: Math.random(), httpMode: true });
      if (!plan.shouldSchedule) return;
      clearTimeout(this.#retry);
      this.#retry = setTimeout(async () => {
        if (this.signal.aborted) return;
        const st = callCore("nodes.rt_on_dial_start", { handle: this.#h, docHidden: isDocHidden(), isOnline: isNavOnline(), httpMode: true });
        if (!st.allowed) return;
        try {
          if (st.ready) { await this.request("/api/version", { signal: AbortSignal.timeout(12000) }); return; }
          await this.connect(token, undefined, undefined, true);
          clearTimeout(this.#grace); this.#grace = null; this.reason = ""; this.onConnected?.(null);
        } catch (err) {
          if (this.signal.aborted) return;
          const d = callCore("nodes.rt_on_dial_error", { handle: this.#h, lang: resolveWebLang(), errCode: String(err?.code || ""), errMsg: String(err?.message || ""), nowMs: Date.now(), isHttp: true });
          if (d.clearGrace) { clearTimeout(this.#grace); this.#grace = null; }
          if (d.setStatus) { this.reason = d.reason; this.#pub(d.status); }
        } finally {
          if (!this.signal.aborted) { const fin = callCore("nodes.rt_on_dial_finally", { handle: this.#h, docHidden: isDocHidden(), isOnline: isNavOnline(), httpMode: true }); if (fin.reschedule) dialHttp(false); }
        }
      }, plan.delayMs);
    };
    const triggerImmediate = () => {
      const dec = callCore("nodes.rt_on_resume", { handle: this.#h, docHidden: isDocHidden(), mode: "http" });
      if (dec.action === "ignore") return;
      clearTimeout(this.#retry); if (dec.setConnecting) this.#pub("connecting"); dialHttp(true);
    };
    this.#retryFn = (immediate = true) => (immediate ? triggerImmediate() : dialHttp(false));
    this.#ensureWatchers(triggerImmediate, (ev) => { clearTimeout(this.#retry); if (ev?.type === "offline" && this.#transport) this.recovering(); });
  }
  connectOffline(keys = "") {
    this.check();
    const bg = callCore("nodes.rt_connect_bg", { handle: this.#h, lang: resolveWebLang(), mode: "offline" });
    this.reason = bg.reason; this.#pub(bg.status);
    if (isPaired(this.profile) && keys?.signing && keys?.decrypt) {
      const resume = this.#makePairedResume(keys, false); this.#retryFn = resume;
      this.#ensureWatchers(resume, () => clearTimeout(this.#retry));
      if (typeof document !== "undefined") this.reconnect(keys);
    }
  }
  async connect(token = "", initial, connectSignal, background = false) {
    this.check();
    if (this.#transport) throw Error(msg("remount_node"));
    if (!background) this.setStatus("connecting");
    if (isPaired(this.profile)) {
      if (connectSignal) {
        if (connectSignal.aborted) throw connectSignal.reason || new DirectError("CANCELLED", "");
        const onAbort = () => this.#life.abort(connectSignal.reason || new DirectError("CANCELLED", ""));
        connectSignal.addEventListener("abort", onAbort, { once: true });
        try { return await this.attach(token, initial); } finally { connectSignal.removeEventListener("abort", onAbort); }
      }
      return this.attach(token, initial);
    }
    const probe = new HttpTransport(this.profile.origin, "", this.fetchImpl);
    const signal = AbortSignal.any(connectSignal ? [this.signal, AbortSignal.timeout(12000), connectSignal] : [this.signal, AbortSignal.timeout(12000)]);
    const checkStep = (step, r, bodyRaw = "") => {
      try { callCore("nodes.validate_legacy_http", { lang: resolveWebLang(), step, status: r.status, contentType: r.headers.get("content-type") || "", bodyRaw }); }
      catch (e) { if (e.code === "AUTH" || e.code === "VERSION") throw new DirectError(e.code, e.message); throw e; }
    };
    try {
      checkStep("caps", await probe.send("/api/capabilities", {}, signal));
      this.check();
      const http = new HttpTransport(this.profile.origin, token, this.fetchImpl, this.profile.mode === "embedded");
      const rAuth = await http.send("/api/auth/status", {}, signal);
      this.check(); checkStep("auth", rAuth, await rAuth.text().catch(() => ""));
      const started = performance.now();
      const rState = await http.send("/api/state?space=main&limit=1", {}, signal);
      this.check(); checkStep("state", rState, await rState.text().catch(() => ""));
      this.#transport = http;
      if (!background) this.#watchHttp(token);
      const c = callCore("nodes.rt_on_connected", { handle: this.#h, pathType: "direct", rtt: Math.round(performance.now() - started), caps: null });
      this.rtt = c.rtt; this.#pub(c.status);
    } catch (err) { if (!background) this.setStatus(err.code === "AUTH" ? "auth" : "offline"); throw err; }
  }
  async request(path, init = {}) {
    const pending = this.ensureLease?.(); if (pending) await pending;
    this.check();
    let reqInfo;
    try { reqInfo = callCore("nodes.rt_check_request", { handle: this.#h, lang: resolveWebLang(), path, method: init.method || "GET" }); }
    catch (e) { throw new DirectError(e.code, e.message); }
    const signals = [this.signal];
    if (init.signal) signals.push(init.signal);
    if (!reqInfo.isEvents) signals.push(AbortSignal.timeout(90000));
    const signal = AbortSignal.any(signals), started = performance.now(), transport = this.#transport;
    const transportKind = transport?.rpc ? "rpc" : (transport?.peer?.path?.type || "http");
    let response;
    try {
      response = await transport.send(path, init, signal);
      this.check();
      if (transport !== this.#transport) throw new DirectError("STALE", msg("conn_switched"));
    } catch (err) {
      if (signal.aborted || err instanceof DirectError || transport !== this.#transport) throw err;
      const d = callCore("nodes.rt_on_request_error", { handle: this.#h, lang: resolveWebLang(), path, method: init.method || "GET", transportKind, errCode: String(err?.code || ""), errMsg: String(err?.message || ""), nowMs: Date.now() });
      if (d.clearTransport) { this.#transport = null; transport.clear(); }
      if (d.clearMedia) this.#media.clear(); if (d.callOnRevoke) this.onRevoke?.();
      if (d.probeRpc) transport.rpc?.probe(); if (d.recovering) this.recovering();
      if (d.reconnect && this.#keys) this.reconnect(this.#keys, d.reconnectImmediate);
      if (d.triggerHttpRetry) this.#retryFn?.(false);
      if (d.reason !== undefined && d.status) { this.reason = d.reason; this.#pub(d.status); } else if (d.status) this.#pub(d.status);
      if (d.wrapUnconfirmed) throw new DirectError("RESULT_UNCONFIRMED", d.wrapMsg);
      throw err;
    }
    const rttMs = Math.round(performance.now() - started);
    const respDec = callCore("nodes.rt_on_response", {
      handle: this.#h, lang: resolveWebLang(), path, method: init.method || "GET", status: response.status,
      contentType: response.headers.get("content-type") || "", transportKind, isOk: response.ok, rttMs,
      peerHasSend: Boolean(this.#transport?.peer?.send), peerPathType: String(this.#transport?.peer?.path?.type || ""),
    });
    if (respDec.action === "throw") throw new DirectError(respDec.code, respDec.msg);
    if (respDec.action === "fallback_reconnect") { this.#transport = null; transport.clear(); this.recovering(); if (this.#keys) this.reconnect(this.#keys, false); throw new DirectError(respDec.code, respDec.msg); }
    if (respDec.action === "auth") { this.#transport?.clear(); this.#pub(respDec.status); throw new DirectError(respDec.code, respDec.msg); }
    if (respDec.clearGrace) { clearTimeout(this.#grace); this.#grace = null; }
    if (respDec.updateRtt) this.rtt = rttMs;
    if (respDec.setStatus) this.#pub(respDec.status);
    return response;
  }
  subscribe(path, init = {}) {
    if (callCore("nodes.rt_check_subscribe", { handle: this.#h }).emitResync) {
      this.#resetCursor = false;
      return Promise.resolve(new Response('event: resync\ndata: {"eventId":0,"reason":"boot_changed"}\n\n', { headers: { "content-type": "text/event-stream" } }));
    }
    const headers = new Headers(init.headers); headers.set("Accept", "text/event-stream");
    return this.request(path, { ...init, headers });
  }
  async resource(path) {
    this.check();
    let info; try { info = callCore("nodes.rt_check_resource", { handle: this.#h, lang: resolveWebLang(), path }); } catch (e) { throw new DirectError(e.code, e.message); }
    const shared = info.shared;
    if (shared && this.#downloads.has(path)) return this.#downloads.get(path);
    const meta = shared ? callCore("nodes.rt_media_touch", { handle: this.#h, path }) : { hit: false };
    const cachedBlob = meta.hit ? this.#media.get(path) : null;
    if (meta.hit && meta.immutable && cachedBlob) return cachedBlob;
    const load = async () => {
      const res = await this.request(path, { headers: meta.hit && meta.etag ? { "If-None-Match": meta.etag } : {} });
      if (res.status === 304 && cachedBlob) return cachedBlob;
      if (!res.ok) throw Error("HTTP " + res.status);
      const blob = await res.blob(); this.check();
      const put = callCore("nodes.rt_media_put", { handle: this.#h, path, size: blob.size, shared, cacheControl: res.headers.get("cache-control") || "", etag: res.headers.get("etag") || "" });
      if (put.stored) this.#media.set(path, blob); else this.#media.delete(path);
      for (const k of put.evictKeys) this.#media.delete(k);
      return blob;
    };
    if (!shared) return load();
    const pending = load().finally(() => this.#downloads.delete(path)); this.#downloads.set(path, pending);
    return pending;
  }
  async objectUrl(path) { const blob = await this.resource(path); this.check(); const url = URL.createObjectURL(blob); this.#blobs.add(url); return url; }
  release(url) { if (this.#blobs.delete(url)) URL.revokeObjectURL(url); }
  close() {
    this.#life.abort(); clearTimeout(this.#grace); clearTimeout(this.#retry); clearInterval(this.#upgradeTimer);
    this.#retryFn = null; this.#downloads.clear(); this.#media.clear(); this.#transport?.clear();
    for (const url of this.#blobs) this.release(url);
    callCore("nodes.rt_close", { handle: this.#h }); this.#pub("closed");
  }
}

export function hostBridge(runtime, command, report, beforeSend) {
  return {
    async fetchImpl(path, init = {}) {
      const kind = callCore("nodes.nm_host_fetch_kind", { path, method: init.method || "GET" });
      if (kind === "direct_http") return fetch(path, { ...init, credentials: "include" });
      if (kind === "events") return runtime.subscribe(path, init);
      if (kind === "write_sync") await beforeSend?.();
      return runtime.request(path, init);
    },
    async loadImage(img, path) {
      if (path.startsWith("data:image/")) { img.src = path; return; }
      const prefix = runtime.scope + runtime.epoch + ":";
      if (!path.startsWith(prefix)) throw Error("Stale image");
      const url = await runtime.objectUrl(path.slice(prefix.length)); runtime.check();
      const rel = () => runtime.release(url);
      img.addEventListener("load", rel, { once: true }); img.addEventListener("error", rel, { once: true }); img.src = url;
    },
    openUrl(path) {
      if (runtime.signal.aborted) return;
      if (path.startsWith("loom://")) return command(path);
      if (path.startsWith("/api/")) {
        runtime.objectUrl(path).then((url) => {
          runtime.check(); const a = document.createElement("a");
          a.download = decodeURIComponent(new URL(path, location.origin).pathname.split("/").pop());
          a.href = url; a.click(); setTimeout(() => runtime.release(url), 30000);
        }).catch(report);
      } else if (/^https?:\/\//i.test(path)) {
        const url = new URL(path);
        if (url.origin !== location.origin && !url.pathname.startsWith("/api/")) window.open(url.href, "_blank", "noopener,noreferrer");
      }
    },
  };
}

// ---- Browser IndexedDB & Exclusive Tab Slot Lock Glue ----

function waitForForeground(signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason); signal.addEventListener("abort", cancel, { once: true });
    const resume = () => { if (!document.hidden) { signal.removeEventListener("abort", cancel); document.removeEventListener("visibilitychange", resume); resolve(); } };
    document.addEventListener("visibilitychange", resume, { signal });
  });
}

export class LocalStore {
  #db; #opening; #life = new AbortController();
  constructor(name, onVersionChange) { this.name = name; this.onVersionChange = onVersionChange; }
  close() { this.#life.abort(); this.#db?.close(); this.#db = null; }
  #open() {
    if (this.#opening) return this.#opening;
    this.#opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(this.name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        if (this.#life.signal.aborted) { db.close(); return reject(this.#life.signal.reason); }
        db.onclose = () => { if (this.#db === db) this.#db = null; };
        db.onversionchange = () => { this.close(); this.onVersionChange?.(); };
        this.#db = db; resolve(db);
      };
    }).finally(() => { this.#opening = null; });
    return this.#opening;
  }
  async run(fn, mode = "readwrite", prepare) {
    const { signal } = this.#life;
    for (let attempt = 0; ; attempt++) {
      const pending = prepare?.(); if (pending) await pending;
      signal.throwIfAborted(); const db = this.#db || (await this.#open()); signal.throwIfAborted();
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction("kv", mode);
          tx.onabort = () => reject(tx.error || new DOMException(msg("idb_write_fail"), "AbortError"));
          try { const result = fn(tx.objectStore("kv")); tx.oncomplete = () => resolve(result?.result); }
          catch (err) { tx.abort(); reject(err); }
        });
      } catch (err) {
        if (signal.aborted || !["AbortError", "InvalidStateError"].includes(err.name)) throw err;
        if (this.#db === db) { this.#db = null; db.close(); }
        if (attempt) throw err;
        if (document.hidden) await waitForForeground(signal);
      }
    }
  }
  async updateProfile(p, edit) {
    const prev = await this.run((s) => { const r = s.get(p.node_id); r.onsuccess = () => { if (r.result?.device_id === p.device_id) s.put(edit(r.result), p.node_id); }; return r; });
    if (prev?.device_id !== p.device_id) throw new DirectError("REMOVED", msg("node_removed"));
  }
  read(key) { return this.run((s) => s.get(key), "readonly"); }
  write(key, value) { return this.run((s) => s.put(value, key)); }
}

const invalidateKey = (id) => "loom:closed:" + id, activeKey = "loom:active:v2", activeProfileKey = "active_node_id";

async function claimSlot(runtime, db) {
  const key = runtime.scope + "slot", slots = await db.run((s) => s.getAllKeys(), "readonly");
  const candidates = new Set([sessionStorage.getItem(key), ...slots.filter((s) => s.startsWith("window:")), "window:" + randomId()]);
  for (const slot of candidates) {
    if (!slot || !/^window:[0-9a-f]{32}$/.test(slot)) continue;
    if (navigator.locks) {
      const held = await new Promise((resolve, reject) => {
        navigator.locks.request(runtime.scope + slot, { ifAvailable: true }, (lock) => {
          resolve(!!lock); if (lock) return new Promise((done) => runtime.signal.addEventListener("abort", done, { once: true }));
        }).catch(reject);
      });
      if (!held) continue;
    } else {
      const owner = randomId(); let expires = 0;
      const renew = async () => {
        let until = 0;
        await db.run((s) => { until = 0; const r = s.get("owner:" + slot); r.onsuccess = () => { if (expires ? r.result?.owner !== owner : r.result?.until > Date.now()) return; until = Date.now() + 30000; s.put({ owner, until }, "owner:" + slot); }; });
        expires = until; return !!expires;
      };
      if (!(await renew())) continue;
      const valid = runtime.valid; runtime.valid = () => Date.now() < expires && valid();
      let renewing;
      const refresh = () => (renewing ??= renew().then((h) => { if (!h) runtime.close(); runtime.check(); }).finally(() => { renewing = null; }));
      runtime.ensureLease = () => Date.now() >= expires && refresh();
      const timer = setInterval(() => { if (!renewing) refresh().catch((err) => { if (!runtime.signal.aborted) console.warn("Loom slot renewal failed", err); }); }, 5000);
      runtime.signal.addEventListener("abort", () => { clearInterval(timer); db.run((s) => { const r = s.get("owner:" + slot); r.onsuccess = () => { if (r.result?.owner === owner) s.delete("owner:" + slot); }; }).catch(() => {}); }, { once: true });
    }
    sessionStorage.setItem(key, slot); return slot;
  }
  throw Error(msg("slot_lock_fail"));
}

async function openPartition(runtime) {
  const db = new LocalStore(runtime.scope, () => runtime.close());
  try {
    const slot = await claimSlot(runtime, db);
    runtime.signal.addEventListener("abort", () => db.close(), { once: true });
    const saved = (await db.read(slot)) || {}; let latestCache;
    const save = (state, cache) => {
      Object.assign(saved, state); if (cache) latestCache = cache;
      return db.run((s) => { runtime.check(); s.put(saved, slot); if (cache) s.put(latestCache, "snapshot"); }, "readwrite", runtime.ensureLease);
    };
    await save({});
    return { saved, save, slot, snapshot: await db.read("snapshot"), cache: (d) => { latestCache = d; return db.run((s) => s.put(latestCache, "snapshot")).catch((err) => { if (!runtime.signal.aborted) console.warn("Loom snapshot unavailable", err); }); } };
  } catch (err) { db.close(); throw err; }
}

// ---- Thin Browser Node Manager DOM Host (State Owned by Sidra `nodes.nm_*`) ----

export async function startNodes(mountHooks) {
  const mountNode = typeof mountHooks === "function" ? mountHooks : mountHooks.mountNode;
  const mountStandalone = typeof mountHooks === "function" ? null : mountHooks.mountStandalone;
  const mode = document.querySelector("meta[name=loom-mode]")?.content;
  const embedded = mode === "embedded" || (mode === "standalone" && !!document.querySelector("meta[name=carafe-hmr]"));
  const shell = location.origin;
  const qrOverlay = document.getElementById("loom-qr-overlay"), qrVideo = document.getElementById("loom-qr-video"), qrClose = document.getElementById("loom-qr-close");
  const secrets = new Map();
  let current = null, standalone = null, profiles = null, overlayOpen = false, pendingAbort = null, epoch = 0, busy = false, qrActive = false;

  callCore("nodes.nm_init", { canScanQr: Boolean(typeof window !== "undefined" && window.BarcodeDetector && navigator.mediaDevices), embedded });
  const target = () => current || standalone || null;
  const snap = () => callCore("nodes.nm_snapshot");
  const publish = (st = snap()) => { const j = JSON.stringify(st); current ? current.pushNodeState?.(j) : standalone?.pushState?.(j); };
  const upd = (p) => publish(callCore("nodes.nm_update", { lang: resolveWebLang(), ...p }));
  const formatErr = (err) => callCore("nodes.nm_format_error", { lang: resolveWebLang(), isTypeError: err instanceof TypeError, errMsg: String(err?.message || err || "") });
  const showError = (err, failed = null) => upd({
    kind: "error", code: String(err?.code || ""), isTypeError: err instanceof TypeError, msg: String(err?.message || err || ""),
    hasFailed: Boolean(failed), failedNodeId: failed ? failed.node_id : "", failedPaired: Boolean(failed && isPaired(failed)),
  });
  const stopScan = () => {
    qrActive = false;
    if (qrVideo?.srcObject) { qrVideo.srcObject.getTracks().forEach((t) => t.stop()); qrVideo.srcObject = null; }
    if (qrOverlay) qrOverlay.hidden = true;
    if (snap().scanningQr) upd({ kind: "scanning", on: false });
  };
  if (qrClose) qrClose.onclick = stopScan;
  const cancelPending = () => { if (pendingAbort) { pendingAbort.abort(new DirectError("CANCELLED", "")); pendingAbort = null; } upd({ kind: "cancel" }); };
  async function refreshRows() {
    const rawRows = (await profiles.run((s) => s.getAll(), "readonly")).filter((p) => p && p.node_id);
    const rt = current?.runtime || null;
    callCore("nodes.nm_refresh", {
      rawRows, hasActive: Boolean(rt), activeId: rt ? rt.profile.node_id : "", activeStatus: rt ? String(rt.status || "") : "",
      activeRttMs: rt && typeof rt.rtt === "number" ? rt.rtt : -1, activeReason: rt ? String(rt.reason || "") : "", activePaired: Boolean(rt && isPaired(rt.profile)),
    });
    return rawRows;
  }
  async function ensureStandalone() { if (!current && !standalone && mountStandalone) standalone = await mountStandalone(JSON.stringify(snap()), (cmd) => handleAction(cmd)); }
  async function manage() {
    stopScan(); await refreshRows();
    if (current) { overlayOpen = true; publish(); current.setNodeOverlayOpen?.(true); }
    else { overlayOpen = false; standalone ? publish() : await ensureStandalone(); }
  }
  const runBusy = (fn) => async (ev) => {
    ev?.preventDefault?.(); if (busy) return;
    busy = true; upd({ kind: "busy", busy: true });
    try { await fn(); } catch (err) { showError(err); await manage(); }
    finally { busy = false; upd({ kind: "busy", busy: false }); }
  };
  function detach() {
    overlayOpen = false;
    if (current) { const old = current; current = null; old.runtime.close(); old.dispose(); }
    sessionStorage.setItem(activeKey, ""); history.replaceState(null, "", location.pathname);
    callCore("nodes.nm_update", { kind: "detach" });
  }
  async function persistCurrent() {
    const prev = current; prev.runtime.frozen = true;
    try { await prev.persist(); } catch { prev.runtime.frozen = false; throw Error(msg("draft_save_fail")); }
  }
  async function saveDurableActive(id) {
    sessionStorage.setItem(activeKey, id || "");
    try { id ? localStorage.setItem(activeKey, id) : localStorage.removeItem(activeKey); } catch {}
    try { await profiles.write(activeProfileKey, id || ""); } catch {}
  }
  async function invalidate(p, remove) {
    if (current?.runtime.profile.node_id === p.node_id) { if (!remove) await persistCurrent(); detach(); }
    secrets.delete(p.node_id);
    try { if (localStorage.getItem(activeKey) === p.node_id) localStorage.removeItem(activeKey); } catch {}
    try { if ((await profiles.read(activeProfileKey)) === p.node_id) await profiles.write(activeProfileKey, ""); } catch {}
    localStorage.setItem(invalidateKey(p.node_id), remove ? "removed" : randomId());
    if (remove) {
      await profiles.run((s) => { s.delete(p.node_id); if (isPaired(p)) s.delete(keyRef(p)); if (p.mode === "embedded") s.delete("embedded"); });
      const prefix = "loom:v2:" + p.node_id + ":" + p.device_id + ":";
      for (const st of [localStorage, sessionStorage]) for (const k of Object.keys(st)) if (k.startsWith(prefix)) st.removeItem(k);
      await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(prefix);
        req.onsuccess = resolve; req.onerror = () => reject(req.error);
        req.onblocked = () => showError(Error(msg("close_other_tabs")));
      });
    }
    callCore("nodes.nm_update", { kind: "clear_error" }); await manage();
  }
  async function mountWithRuntime(p, runtime, credential, online) {
    if (current) { await persistCurrent(); detach(); }
    if (standalone) { const old = standalone; standalone = null; old.dispose(); }
    runtime.check();
    const warning = document.getElementById("storage-warning");
    const storageStatus = (err) => {
      if (runtime.signal.aborted) return;
      if (warning) warning.textContent = err ? msg("storage_warning") : "";
      if (err) console.warn("Loom local save failed", err);
    };
    runtime.signal.addEventListener("abort", () => { if (warning) warning.textContent = ""; }, { once: true });
    const partition = await openPartition(runtime);
    const persistOnline = (caps) => profiles.updateProfile(p, (latest) => {
      const m = callCore("nodes.merge_profile_online", { latest, caps: caps || null, isPaired: isPaired(p), isLegacy: p.mode === "legacy", hasCredential: Boolean(credential), nowMs: Date.now(), pageOrigin: pageOrigin() });
      if (m.bootChanged) runtime.resetCursor = true;
      return m.profile;
    });
    if (online) { await persistOnline(runtime.caps); runtime.check(); if (!isPaired(p)) secrets.set(p.node_id, credential); }
    if (isPaired(p)) runtime.onRevoke = () => profiles.run((s) => s.delete(keyRef(p))).catch(storageStatus);
    runtime.onConnected = (caps) => persistOnline(caps).catch(storageStatus);
    const mounted = await mountNode(runtime, partition, {
      storageStatus, manage: () => manage().catch(showError), logout: runBusy(() => invalidate(p, false)), onNodeAction: (cmd) => handleAction(cmd),
      onRuntimeStatus: (status, rtt) => {
        if (current?.runtime !== runtime) return;
        const st = callCore("nodes.nm_update", { kind: "status", status: String(status || ""), rtt: typeof rtt === "number" ? rtt : -1, reason: String(runtime.reason || ""), isPaired: isPaired(runtime.profile) });
        if (overlayOpen) publish(st);
      },
      report: (err) => { if (!runtime.signal.aborted) { showError(err); manage().catch(() => {}); } },
    });
    current = { runtime, ...mounted }; overlayOpen = false;
    runtime.check(); await saveDurableActive(p.node_id);
    callCore("nodes.nm_update", { kind: "clear_error" }); await refreshRows();
    current.setNodeOverlayOpen?.(false); publish();
  }
  const makeRuntime = (p) => { const k = invalidateKey(p.node_id), st = localStorage.getItem(k); return new NodeRuntime(p, ++epoch, { shell, embedded, valid: () => st !== "removed" && localStorage.getItem(k) === st }); };
  async function activateBg(p, offline = false) {
    const cred = isPaired(p) ? await profiles.read(keyRef(p)) : (offline ? "" : (secrets.get(p.node_id) || ""));
    if (!offline && isPaired(p) && (!cred?.signing || !cred?.decrypt)) { await manage(); return; }
    const runtime = makeRuntime(p);
    try {
      if (offline) runtime.connectOffline(cred); else if (isPaired(p)) runtime.connectBackground(cred); else runtime.connectBackgroundHttp(cred);
      await mountWithRuntime(p, runtime, cred, false);
    } catch (err) { runtime.close(); if (current?.runtime === runtime) detach(); await manage(); throw err; }
  }
  async function activate(p, credential = secrets.get(p.node_id) || "", initial) {
    if (isPaired(p)) credential = await profiles.read(keyRef(p));
    const runtime = makeRuntime(p), controller = new AbortController();
    pendingAbort = controller; upd({ kind: "connecting", id: p.node_id, label: "" });
    try {
      if (isPaired(p) && (!credential?.signing || !credential?.decrypt)) throw Error(msg("local_key_missing"));
      await runtime.connect(credential, initial, controller.signal);
      if (pendingAbort === controller) pendingAbort = null;
      await mountWithRuntime(p, runtime, credential, true);
    } catch (err) {
      if (pendingAbort === controller) pendingAbort = null;
      runtime.close(); if (current?.runtime === runtime) detach();
      if (err?.code === "REVOKED") await profiles.run((s) => s.delete(keyRef(p)));
      await refreshRows();
      if (!current) await ensureStandalone(); else { overlayOpen = true; current.setNodeOverlayOpen?.(true); }
      if (err?.code !== "CANCELLED") showError(err, p);
    }
  }
  async function startQrScan() {
    if (qrActive) { stopScan(); return; }
    if (!window.BarcodeDetector || !navigator.mediaDevices) { showError(Error(msg("no_qr_scan"))); return; }
    if (!qrVideo || !qrOverlay) return;
    try {
      const reader = new BarcodeDetector({ formats: ["qr_code"] });
      qrVideo.srcObject = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } } });
      qrOverlay.hidden = false; qrActive = true; upd({ kind: "scanning", on: true }); await qrVideo.play();
      const tick = async () => {
        if (!qrActive || !qrVideo.srcObject) return;
        try {
          const hit = (await reader.detect(qrVideo))[0];
          if (!qrActive || !qrVideo.srcObject) return;
          if (hit) { stopScan(); await invitation(hit.rawValue); target()?.setScannedQr?.(hit.rawValue); return; }
          setTimeout(tick, 150);
        } catch (e) { stopScan(); showError(e); }
      };
      tick();
    } catch (err) { stopScan(); showError(err); }
  }
  async function loadDevices() {
    if (!current) return;
    target()?.pushDevices?.("", true, "", "");
    try {
      const r = await current.runtime.request("/api/devices");
      if (!r.ok) throw Error(msg("load_devices_fail"));
      target()?.pushDevices?.(JSON.stringify(await r.json()), false, "", "");
    } catch (err) { target()?.pushDevices?.("", false, formatErr(err), ""); }
  }
  async function handleAction(cmd) {
    if (!cmd || typeof cmd.action !== "string") return;
    const act = cmd.action, reqId = Number(cmd.reqId || 0);
    if (act === "cancel") return cancelPending();
    if (act === "stop_scan_qr") return stopScan();
    if (act === "scan_qr") return startQrScan();
    if (act === "close") { stopScan(); if (busy) cancelPending(); if (current) { overlayOpen = false; current.setNodeOverlayOpen?.(false); } return; }
    if (act === "load_devices") return loadDevices();
    if (act === "revoke_device" && current && cmd.deviceId) {
      try { const r = await current.runtime.request("/api/devices/" + cmd.deviceId, { method: "DELETE" }); if (!r.ok) throw Error(msg("revoke_fail")); await loadDevices(); }
      catch (err) { target()?.pushDevices?.("", false, formatErr(err), ""); }
      return;
    }
    if (act === "invite_device" && current) {
      try { const r = await current.runtime.request("/api/pairings", { method: "POST" }); if (!r.ok) throw Error(msg("invite_fail")); target()?.pushDevices?.("", false, "", String((await r.json()).code || "")); }
      catch (err) { target()?.pushDevices?.("", false, formatErr(err), ""); }
      return;
    }
    if (act === "rename" || act === "update_fallback" || act === "update_signaling") {
      try {
        const p = await profiles.read(cmd.nodeId); if (!p) throw Error(msg("node_missing"));
        if (act === "rename") {
          const alias = callCore("nodes.nm_validate_rename", { lang: resolveWebLang(), alias: String(cmd.alias || "") });
          await profiles.updateProfile(p, (row) => ({ ...row, alias }));
        } else if (act === "update_fallback") {
          const norm = callCore("nodes.nm_validate_fallback", { lang: resolveWebLang(), raw: String(cmd.fallbackUrl || ""), pageOrigin: pageOrigin() });
          await profiles.updateProfile(p, (row) => ({ ...row, fallback_url: norm }));
          if (current?.runtime.profile.device_id === p.device_id && current.runtime.profile.node_id === p.node_id) {
            current.runtime.setFallbackUrl(norm); if (current.runtime.status === "offline") current.runtime.retryNow();
          }
        } else {
          const v = callCore("nodes.nm_validate_signaling", { lang: resolveWebLang(), signalUrl: String(cmd.signalUrl || ""), stuns: String(cmd.stuns || "") });
          await profiles.updateProfile(p, (row) => ({ ...row, signal_url: v.signalUrl, stun_urls: v.stunUrls }));
        }
        await refreshRows(); publish(); target()?.resolveAction?.(reqId, true, "");
        if (act === "update_signaling") { const updated = await profiles.read(cmd.nodeId); if (updated) await runBusy(() => activate(updated))(); }
      } catch (err) { target()?.resolveAction?.(reqId, false, formatErr(err)); }
      return;
    }
    if (act === "select" || act === "open_offline" || act === "remove") {
      const p = await profiles.read(cmd.nodeId); if (!p) return;
      if ((act === "select" && current?.runtime.profile.node_id === p.node_id && isLiveStatus(current.runtime.status))
        || (act === "open_offline" && current?.runtime.profile.node_id === p.node_id)) { stopScan(); overlayOpen = false; current.setNodeOverlayOpen?.(false); return; }
      return runBusy(() => (act === "select" ? activate(p) : act === "open_offline" ? activateBg(p, true) : invalidate(p, true)))();
    }
    if (act === "logout" && current) return runBusy(() => invalidate(current.runtime.profile, false))();
    if (act === "pair") {
      return runBusy(async () => {
        stopScan();
        const invite = await invitation(String(cmd.code || ""));
        const manualFb = callCore("nodes.nm_validate_fallback", { lang: resolveWebLang(), raw: String(cmd.fallbackUrl || ""), pageOrigin: pageOrigin() });
        const keys = await storedKeys(), controller = new AbortController();
        pendingAbort = controller; upd({ kind: "connecting", id: "", label: msg("pairing_node") });
        let peer;
        try {
          peer = await connectPeer({
            keys, invite, alias: String(cmd.alias || ""), fallback_url: manualFb, signal: controller.signal,
            stuns: String(cmd.stuns || "").split(",").map((x) => x.trim()).filter(Boolean),
            stage: (text) => upd({ kind: "connecting", id: "", label: text + "…" }),
            persist: async (p) => {
              if (await profiles.read(p.node_id)) throw Error(msg("node_dup"));
              await profiles.run((s) => { s.add(keys, keyRef(p)); s.add(p, p.node_id); });
              localStorage.removeItem(invalidateKey(p.node_id));
            },
          });
        } finally { if (pendingAbort === controller) pendingAbort = null; }
        try { await activate(peer.profile, keys, peer); } catch (e) { peer.close(); throw e; }
      })();
    }
    if (act === "connect_legacy") {
      return runBusy(async () => {
        const existing = cmd.nodeId ? await profiles.read(cmd.nodeId) : null;
        const p = existing ? { ...existing, alias: String(cmd.alias || "").trim() || existing.alias } : directProfile(String(cmd.origin || ""), String(cmd.alias || ""), shell);
        if (!existing) await profiles.write(p.node_id, p);
        await activate(p, String(cmd.token || "").trim() || secrets.get(p.node_id) || "");
      })();
    }
  }

  window.addEventListener("storage", (ev) => {
    if (!ev.key?.startsWith("loom:closed:")) return;
    const id = ev.key.slice("loom:closed:".length); secrets.delete(id);
    if (current?.runtime.profile.node_id === id) {
      const scope = current.runtime.scope; detach();
      for (const k of Object.keys(sessionStorage)) if (k.startsWith(scope)) sessionStorage.removeItem(k);
      manage().catch(showError);
    } else if (overlayOpen || standalone) manage().catch(showError);
  });
  window.addEventListener("keydown", (e) => { if (e.key.toLowerCase() === "j" && (e.ctrlKey || e.metaKey) && e.shiftKey) { e.preventDefault(); manage().catch(showError); } }, true);
  window.__loomNodes = { open: () => manage(), isOpen: () => Boolean(overlayOpen || (!current && standalone)), getState: () => snap(), dispatch: (cmd) => handleAction(cmd) };

  profiles = new LocalStore("loom_profiles_v2");
  if (!localStorage.getItem("loom:migration:v2")) localStorage.setItem("loom:migration:v2", "quarantined");
  const sessionSelected = sessionStorage.getItem(activeKey);
  const rows = (await profiles.run((s) => s.getAll(), "readonly")).filter((p) => p && p.node_id);
  let durableSelected = ""; try { durableSelected = localStorage.getItem(activeKey) || ""; } catch {}
  if (!durableSelected) { const s = await profiles.read(activeProfileKey); if (typeof s === "string") durableSelected = s; }
  const keyReady = new Map();
  for (const p of rows) if (isPaired(p)) { const k = await profiles.read(keyRef(p)); keyReady.set(p.node_id, Boolean(k?.signing && k?.decrypt)); }
  const coldTarget = selectColdStartNode({ mode, embedded, sessionSelected, durableSelected, rows, hasPairedKeys: (p) => keyReady.get(p.node_id) === true });
  if (coldTarget) { try { await activateBg(coldTarget, false); return; } catch (err) { showError(err, coldTarget); return; } }
  if (embedded && sessionSelected === null) {
    let local;
    await profiles.run((s) => {
      const r = s.get("embedded");
      r.onsuccess = () => { if (r.result) local = r.result; else { const p = directProfile(shell, msg("local_loom"), shell, true); local = p.node_id; s.put(p, local); s.put(local, "embedded"); } };
    });
    const p = await profiles.read(local);
    if (p) { try { await activateBg(p, false); return; } catch (err) { showError(err, p); return; } }
  }
  await manage();
}
