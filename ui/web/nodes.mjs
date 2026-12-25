import {
  connectPeer,
  probeDirectPeer,
  storedKeys,
  invitation,
  selectedPath,
  normalizeFallbackUrl,
  fallbackUrlValid,
  normalizeRelayUrls,
  webTr,
} from "./pair.mjs";
import { createDataChannelTransport } from "./p2p.js";
const keyRef = (p) => "keys:" + p.node_id + ":" + p.device_id;
const isPaired = (p) => p?.mode === "paired";

export class P2pTransport {
  constructor(peer, notify) {
    this.peer = peer;
    this.rpc = createDataChannelTransport(peer.dc);
    const stats = async () => {
      if (!this.rpc.isReady() || document.hidden) return;
      if (!peer.pc) {
        notify(peer.path?.type || "relay", this.rpc.getStatus().rttMs);
        return;
      }
      try {
        const path = await selectedPath(peer.pc);
        if (this.rpc.isReady()) notify(path.type, path.rtt < 0 ? this.rpc.getStatus().rttMs : path.rtt);
      } catch (err) {
        if (err.code === "IDENTITY") this.clear();
      }
    };
    this.timer = setInterval(stats, 20000);
    this.rpc.onStatus((status) => {
      if (status === "offline") {
        clearInterval(this.timer);
        notify("offline", -1);
      }
    });
  }
  async send(path, init, signal) {
    try {
      return await this.rpc.request(path, { ...init, signal });
    } catch (error) {
      // The outbox owns write retries. Never replay writes or subscriptions here.
      if (!["GET", "HEAD"].includes(init.method || "GET") || path.startsWith("/api/events") ||
          !["busy", "p2p ttfb timeout"].includes(error.message) || !this.rpc.isReady() ||
          document.hidden || navigator.onLine === false || signal.aborted) throw error;
      await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 400));
      signal.throwIfAborted();
      if (document.hidden || navigator.onLine === false) throw error;
      return this.rpc.request(path, { ...init, signal });
    }
  }
  clear() {
    clearInterval(this.timer);
    this.rpc.close();
    this.peer.close();
  }
}

// A legacy profile is a local bookmark, never proof of node identity.
// Changing origin creates a new partition. No secrets in profiles or URLs.
function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
}

function directOrigin(address, shell, embedded) {
  let url;
  try {
    url = new URL(address.trim());
  } catch {}
  if (
    !url ||
    !/^https?:\/\//i.test(address.trim()) ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/" ||
    (url.origin === shell) !== embedded
  ) {
    throw Error(webTr("Enter an HTTP(S) node origin without path, credentials, or query. The standalone shell cannot connect to itself.", "请输入节点的 HTTP(S) 来源地址，不含路径、凭据或查询参数。独立壳不能连接自身。"));
  }
  return url;
}

export function directProfile(address, alias, shell, embedded = false) {
  const url = directOrigin(address, shell, embedded);
  return Object.freeze({
    schema: 2,
    node_id: "legacy_" + randomId(),
    device_id: randomId(),
    alias: alias.trim().slice(0, 48) || url.host,
    origin: url.origin,
    mode: embedded ? "embedded" : "legacy",
  });
}

export class DirectError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class HttpTransport {
  #origin;
  #token;
  constructor(origin, token, fetchImpl, embedded = false) {
    this.embedded = embedded;
    this.#origin = origin;
    this.#token = token;
    this.fetchImpl = fetchImpl;
  }
  clear() {
    this.#token = "";
  }
  async send(path, init, signal) {
    const url = new URL(path, this.#origin);
    if (
      typeof path !== "string" ||
      !path.startsWith("/api/") ||
      url.origin !== this.#origin ||
      !url.pathname.startsWith("/api/") ||
      url.hash ||
      /[\\\r\n]/.test(path) ||
      /^\/api\/(p2p|worker|router\/tool|auth\/(login|logout))(\/|$)/.test(url.pathname) ||
      (!this.embedded && url.pathname.startsWith("/api/dev/"))
    ) {
      throw new DirectError("PATH", webTr("Invalid node path", "无效的节点路径"));
    }
    const headers = new Headers();
    for (const [key, value] of new Headers(init.headers)) {
      if (["accept", "content-type", "if-none-match", "range", "if-range", "last-event-id"].includes(key))
        headers.set(key, value);
    }
    if (this.#token) headers.set("Authorization", "Bearer " + this.#token);
    return this.fetchImpl(url.href, {
      method: init.method || "GET",
      body: init.body,
      headers,
      signal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  }
}

// A missing field accepts a node default. A saved empty string disables it.
export function effectiveFallbackUrl(profile, caps) {
  const url = normalizeFallbackUrl(profile.fallback_url ?? caps?.fallback_url);
  return fallbackUrlValid(url) ? url : "";
}

export class NodeRuntime {
  #life = new AbortController();
  #transport;
  #blobs = new Set();
  #downloads = new Map();
  #media = new Map();
  #mediaBytes = 0;
  #grace;
  #retry;
  #attempt = 0;
  #dialing = false;
  #upgrading = false;
  #terminal = false;
  #ready = false;
  #retryFn = null;
  #keys = null;
  #dialAbort = null;
  #cfAuthCooldownUntil = 0;
  constructor(
    profile,
    epoch,
    { shell, embedded = false, fetchImpl = globalThis.fetch.bind(globalThis), valid = () => true },
  ) {
    if (isPaired(profile)) {
      if (
        !/^ln1_[a-z2-7]{52}$/.test(profile.node_id) ||
        !/^ld1_[a-z2-7]{52}$/.test(profile.device_id) ||
        profile.policy !== "direct_only" ||
        profile.origin
      )
        throw Error(webTr("Invalid paired node", "无效的已配对节点"));
    } else {
      if (profile.mode !== "legacy" && !(profile.mode === "embedded" && embedded))
        throw new DirectError("MODE", webTr("Unsupported node mode", "不支持此节点模式"));
      const checked = directOrigin(profile.origin, shell, profile.mode === "embedded");
      if (
        checked.origin !== profile.origin ||
        !/^legacy_[a-f0-9]{32}$/.test(profile.node_id) ||
        !/^[a-f0-9]{32}$/.test(profile.device_id)
      )
        throw Error(webTr("Invalid node record", "无效的节点记录"));
    }
    this.profile = Object.freeze({ ...profile });
    this.scope = "loom:v2:" + profile.node_id + ":" + profile.device_id + ":";
    this.epoch = epoch;
    this.valid = valid;
    this.fetchImpl = fetchImpl;
    this.status = "offline";
    this.rtt = -1;
  }
  get signal() {
    return this.#life.signal;
  }
  check() {
    this.signal.throwIfAborted();
    if (!this.valid()) throw new DirectError("REMOVED", webTr("Node was removed or signed out", "节点已移除或退出"));
  }
  setStatus(status) {
    this.status = status;
    this.onStatus?.(status, this.rtt);
  }
  setFallbackUrl(raw) {
    const url = normalizeFallbackUrl(raw);
    const previous = this.#effectiveProfile().fallback_url;
    this.profile = Object.freeze({ ...this.profile, fallback_url: url });
    this.#cfAuthCooldownUntil = 0;
    if (url === previous) return;
    this.#attempt = 0;
    this.#dialAbort?.abort();
    if (this.#transport?.peer?.path?.type === "fallback-https") {
      clearInterval(this.#upgradeTimer);
      this.#ready = false;
      this.#transport.clear();
      this.#transport = null;
      this.recovering();
    }
    if (!this.#ready && this.#keys) this.reconnect(this.#keys, true);
  }
  #effectiveProfile() {
    const relayUrls = normalizeRelayUrls(
      Array.isArray(this.caps?.relay_urls) && this.caps.relay_urls.length > 0
        ? this.caps.relay_urls
        : this.profile.relay_urls || [],
    );
    const pairProof =
      typeof this.caps?.pair_proof === "string" && this.caps.pair_proof.length > 0
        ? this.caps.pair_proof
        : this.profile.pair_proof || "";
    return {
      ...this.profile,
      ...(this.caps?.direct_url ? { direct_url: this.caps.direct_url } : {}),
      ...(pairProof ? { pair_proof: pairProof } : {}),
      ...(relayUrls.length > 0 ? { relay_urls: relayUrls } : {}),
      fallback_url: effectiveFallbackUrl(this.profile, this.caps),
    };
  }
  #upgradeTimer = null;
  #installTransport(peer, keys) {
    clearInterval(this.#upgradeTimer);
    this.#upgradeTimer = null;
    const transport = peer.send
      ? { send: peer.send, clear: peer.close, peer }
      : new P2pTransport(peer, (status, rtt) => {
          if (this.signal.aborted || this.#transport !== transport) return;
          this.rtt = rtt;
          if (status === "offline") {
            this.#ready = false;
            this.#transport = null;
            peer.close();
            this.recovering();
            return this.reconnect(keys);
          }
          this.setStatus(status);
        });
    const prev = this.#transport;
    this.#transport = transport;
    if (prev && prev !== transport) {
      try {
        prev.clear();
      } catch {}
    }
    if (peer.path?.type === "relay" || peer.path?.type === "fallback-https") {
      this.#upgradeTimer = setInterval(() => {
        this.#tryUpgradeFromFallback(keys);
      }, 30000);
      this.signal.addEventListener("abort", () => clearInterval(this.#upgradeTimer), { once: true });
    }
    return transport;
  }
  async #tryUpgradeFromFallback(keys) {
    const curType = this.#transport?.peer?.path?.type;
    if (
      this.#upgrading ||
      this.#dialing ||
      this.#terminal ||
      !this.#ready ||
      this.signal.aborted ||
      (curType !== "fallback-https" && curType !== "relay") ||
      (typeof document !== "undefined" && document.hidden) ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    )
      return;
    this.#upgrading = true;
    try {
      const upgraded = await probeDirectPeer({
        keys,
        profile: this.#effectiveProfile(),
        signal: this.signal,
      });
      const stillFallback = this.#transport?.peer?.path?.type === "fallback-https" || this.#transport?.peer?.path?.type === "relay";
      if (this.signal.aborted || !this.#ready || !stillFallback) {
        upgraded.close();
        return;
      }
      this.#installTransport(upgraded, keys);
      if (this.caps && this.caps.boot_id !== upgraded.auth.caps.boot_id) this.resetCursor = true;
      this.caps = upgraded.auth.caps;
      this.rtt = upgraded.path.rtt;
      this.onConnected?.(this.caps);
      this.setStatus(upgraded.path.type);
    } catch {
      // Keep the active relay / fallback HTTPS link untouched if LAN/P2P is still unreachable.
    } finally {
      this.#upgrading = false;
    }
  }
  async attach(keys, initial) {
    this.check();
    this.#keys = keys;
    const profile = this.#effectiveProfile();
    const dial = new AbortController();
    this.#dialAbort = dial;
    let peer;
    try {
      peer = initial || await connectPeer({
        keys, profile, signal: AbortSignal.any([this.signal, dial.signal]), fetchImpl: this.fetchImpl,
      });
    } catch (err) {
      // A retired route must not put its replacement into an auth cooldown.
      dial.signal.throwIfAborted();
      throw err;
    } finally {
      if (this.#dialAbort === dial) this.#dialAbort = null;
    }
    try {
      dial.signal.throwIfAborted();
      this.check();
    } catch (e) {
      peer.close();
      throw e;
    }
    this.#installTransport(peer, keys);
    if (!this.watchingNetwork && (!peer.send || peer.path.type === "fallback-https")) {
      const resume = () => {
        if ((typeof document !== "undefined" && document.hidden) || this.#terminal || this.signal.aborted)
          return;
        clearTimeout(this.#retry);
        this.#attempt = 0;
        if (!this.#ready) return this.reconnect(keys, true);
        if (this.#transport?.peer?.path?.type === "fallback-https") {
          this.#transport.peer.refresh?.().catch(() => {});
          this.#tryUpgradeFromFallback(keys);
          return;
        }
        if (this.#transport?.peer?.path?.type === "relay") {
          this.#transport.peer.refresh?.().catch(() => {});
          this.#transport?.rpc?.resume();
          this.#tryUpgradeFromFallback(keys);
          return;
        }
        this.#transport?.peer.refresh?.();
        this.#transport?.rpc?.resume();
      };
      const park = () => clearTimeout(this.#retry);
      this.#retryFn = resume;
      this.#ensureWatchers(resume, park);
    }
    this.#ready = true;
    this.#attempt = 0;
    this.#cfAuthCooldownUntil = 0;
    clearTimeout(this.#grace);
    this.#grace = null;
    this.reason = "";
    if (this.caps && this.caps.boot_id !== peer.auth.caps.boot_id) this.resetCursor = true;
    this.caps = peer.auth.caps;
    this.rtt = peer.path.rtt;
    this.onConnected?.(this.caps);
    this.setStatus(peer.path.type);
  }
  #ensureWatchers(resume, park) {
    if (this.watchingNetwork || typeof window === "undefined" || typeof document === "undefined") return;
    this.watchingNetwork = true;
    const options = { signal: this.signal };
    window.addEventListener("online", resume, options);
    window.addEventListener("offline", park, options);
    window.addEventListener("pageshow", resume, options);
    document.addEventListener("visibilitychange", () => (document.hidden ? park() : resume()), options);
    const conn = navigator?.connection || navigator?.mozConnection || navigator?.webkitConnection;
    if (conn && typeof conn.addEventListener === "function") {
      try {
        conn.addEventListener("change", resume, options);
      } catch {}
    }
    this.signal.addEventListener("abort", park, { once: true });
  }
  retryNow() {
    if (this.#terminal || this.signal.aborted) return;
    this.#cfAuthCooldownUntil = 0;
    this.#retryFn?.();
  }
  recovering() {
    if (this.#grace || this.status === "offline" || this.signal.aborted) return;
    this.rtt = -1;
    this.setStatus("connecting");
    this.#grace = setTimeout(() => {
      this.#grace = null;
      if (this.signal.aborted || this.status !== "connecting") return;
      this.reason = webTr("Connection interrupted; drafts are preserved locally", "连接中断，草稿保留在本机");
      this.setStatus("offline");
    }, 15000);
  }
  reconnect(keys, immediate = false) {
    const parked = () =>
      this.signal.aborted ||
      this.#terminal ||
      this.#ready ||
      (typeof document !== "undefined" && document.hidden) ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    if (this.#dialing || parked()) return;
    clearTimeout(this.#retry);
    const base = Math.min(30000, 1000 * 2 ** Math.min(this.#attempt, 5));
    const cooldownRem = Math.max(0, this.#cfAuthCooldownUntil - Date.now());
    const delay = immediate
      ? cooldownRem
      : Math.max(cooldownRem, base * (0.75 + Math.random() * 0.5));
    this.#retry = setTimeout(async () => {
      if (parked() || this.#dialing) return;
      this.#dialing = true;
      this.#attempt++;
      try {
        await this.attach(keys);
      } catch (err) {
        if (this.signal.aborted) return;
        if (err.code === "REVOKED" || err.code === "IDENTITY") {
          this.#terminal = true;
          this.#media.clear();
          this.#mediaBytes = 0;
          this.reason = err.message;
          if (err.code === "REVOKED") this.onRevoke?.();
          this.setStatus(err.code === "REVOKED" ? "revoked" : "identity");
        } else if (err.code === "CF_AUTH") {
          // Anti-loop protection: do not spin on Cloudflare Access / 403 failures.
          this.#cfAuthCooldownUntil = Date.now() + 60000;
          this.reason = err.message;
          this.setStatus("offline");
        }
      } finally {
        this.#dialing = false;
        if (!parked()) this.reconnect(keys, this.#attempt === 0);
      }
    }, delay);
  }
  connectBackground(keys) {
    this.check();
    this.#ready = false;
    this.reason = "";
    this.setStatus("connecting");
    this.#grace = setTimeout(() => {
      this.#grace = null;
      if (this.signal.aborted || this.status !== "connecting") return;
      this.reason = webTr("Connection timed out; drafts are preserved locally", "连接超时，草稿保留在本机");
      this.setStatus("offline");
    }, 12000);
    const triggerImmediate = () => {
      if ((typeof document !== "undefined" && document.hidden) || this.#terminal || this.signal.aborted) return;
      clearTimeout(this.#retry);
      this.#attempt = 0;
      if (!this.#ready) {
        if (this.status === "offline") this.setStatus("connecting");
        return this.reconnect(keys, true);
      }
      if (this.#transport?.peer?.path?.type === "fallback-https") {
        this.#transport.peer.refresh?.().catch(() => {});
        this.#tryUpgradeFromFallback(keys);
        return;
      }
      if (this.#transport?.peer?.path?.type === "relay") {
        this.#transport.peer.refresh?.().catch(() => {});
        this.#transport?.rpc?.resume();
        this.#tryUpgradeFromFallback(keys);
        return;
      }
      this.#transport?.peer.refresh?.();
      this.#transport?.rpc?.resume();
    };
    const park = () => clearTimeout(this.#retry);
    this.#retryFn = triggerImmediate;
    if (isPaired(this.profile) && keys?.signing && keys?.decrypt) {
      this.#ensureWatchers(triggerImmediate, park);
      if (typeof document !== "undefined") this.reconnect(keys, true);
    }
  }
  connectBackgroundHttp(token = "") {
    this.check();
    this.#ready = false;
    this.reason = "";
    this.setStatus("connecting");
    this.#grace = setTimeout(() => {
      this.#grace = null;
      if (this.signal.aborted || this.status !== "connecting") return;
      this.reason = webTr("Node is unreachable; drafts are preserved locally", "节点暂不可达，草稿保留在本机");
      this.setStatus("offline");
    }, 12000);
    this.#watchHttp(token);
    this.retryNow();
  }
  #watchHttp(token) {
    // A mounted HTTP transport survives a network change. Revalidate it
    // with a read before publishing direct and releasing queued writes.
    const parked = () =>
      this.signal.aborted ||
      this.#terminal ||
      this.status === "auth" ||
      (this.#ready && this.status === "direct") ||
      (typeof document !== "undefined" && document.hidden) ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    const dialHttp = (immediate = false) => {
      if (this.#dialing || parked()) return;
      clearTimeout(this.#retry);
      const base = Math.min(30000, 1000 * 2 ** Math.min(this.#attempt, 5));
      this.#retry = setTimeout(async () => {
        if (parked() || this.#dialing) return;
        this.#dialing = true;
        this.#attempt++;
        try {
          if (this.#ready) {
            await this.request("/api/version", { signal: AbortSignal.timeout(12000) });
            return;
          }
          await this.connect(token, undefined, undefined, true);
          clearTimeout(this.#grace);
          this.#grace = null;
          this.reason = "";
          this.onConnected?.(null);
        } catch (err) {
          if (this.signal.aborted) return;
          if (err?.code === "AUTH" || err?.code === "VERSION") {
            clearTimeout(this.#grace);
            this.#grace = null;
            this.#terminal = true;
            this.reason = err.message;
            this.setStatus("auth");
          } else if (!this.#grace && this.status !== "offline") {
            this.reason = webTr("Node is unreachable; drafts are preserved locally", "节点暂不可达，草稿保留在本机");
            this.setStatus("offline");
          }
        } finally {
          this.#dialing = false;
          if (!parked()) dialHttp(false);
        }
      }, immediate ? 0 : base * (0.75 + Math.random() * 0.5));
    };
    const triggerImmediate = () => {
      if ((typeof document !== "undefined" && document.hidden) || this.#terminal || this.signal.aborted) return;
      clearTimeout(this.#retry);
      this.#attempt = 0;
      if (this.status === "offline") this.setStatus("connecting");
      dialHttp(true);
    };
    const park = (event) => {
      clearTimeout(this.#retry);
      if (event?.type === "offline" && this.#ready) this.recovering();
    };
    this.#retryFn = (immediate = true) => immediate ? triggerImmediate() : dialHttp(false);
    this.#ensureWatchers(triggerImmediate, park);
  }
  connectOffline(keys = "") {
    this.check();
    this.#ready = false;
    this.reason = webTr("Viewing cached data offline", "离线查看缓存");
    this.setStatus("offline");
    if (isPaired(this.profile) && keys?.signing && keys?.decrypt) {
      const resume = () => {
        if ((typeof document !== "undefined" && document.hidden) || this.#terminal || this.signal.aborted)
          return;
        clearTimeout(this.#retry);
        this.#attempt = 0;
        if (!this.#ready) return this.reconnect(keys, true);
        if (this.#transport?.peer?.path?.type === "fallback-https") {
          this.#transport.peer.refresh?.().catch(() => {});
          this.#tryUpgradeFromFallback(keys);
          return;
        }
        if (this.#transport?.peer?.path?.type === "relay") {
          this.#transport.peer.refresh?.().catch(() => {});
          this.#transport?.rpc?.resume();
          this.#tryUpgradeFromFallback(keys);
          return;
        }
        this.#transport?.peer.refresh?.();
        this.#transport?.rpc?.resume();
      };
      const park = () => clearTimeout(this.#retry);
      this.#retryFn = resume;
      this.#ensureWatchers(resume, park);
      if (typeof document !== "undefined") this.reconnect(keys);
    }
  }
  async connect(token = "", initial, connectSignal, background = false) {
    this.check();
    if (this.#transport) throw Error(webTr("Please remount the node", "请重新挂载"));
    if (!background) this.setStatus("connecting");
    if (isPaired(this.profile)) {
      if (connectSignal) {
        if (connectSignal.aborted) throw connectSignal.reason || new DirectError("CANCELLED", "");
        const onAbort = () => this.#life.abort(connectSignal.reason || new DirectError("CANCELLED", ""));
        connectSignal.addEventListener("abort", onAbort, { once: true });
        try {
          return await this.attach(token, initial);
        } finally {
          connectSignal.removeEventListener("abort", onAbort);
        }
      }
      return this.attach(token, initial);
    }
    const probe = new HttpTransport(this.profile.origin, "", this.fetchImpl);
    const signals = [this.signal, AbortSignal.timeout(12000)];
    if (connectSignal) signals.push(connectSignal);
    const signal = AbortSignal.any(signals);
    try {
      // Never supply legacy credentials to an unrecognised protocol.
      const caps = await probe.send("/api/capabilities", {}, signal);
      if (caps.status !== 404) throw new DirectError("VERSION", webTr("Unable to verify legacy endpoint; check the URL or upgrade the client", "无法确认旧版接口，请检查地址或升级客户端"));
      this.check();
      const http = new HttpTransport(
        this.profile.origin,
        token,
        this.fetchImpl,
        this.profile.mode === "embedded",
      );
      const read = async (path) => {
        this.check();
        const r = await http.send(path, {}, signal);
        if (r.status === 401 || r.status === 403) throw new DirectError("AUTH", webTr("A valid node access token is required", "需要有效的节点访问令牌"));
        if (!r.ok || !r.headers.get("content-type")?.includes("application/json"))
          throw Error(webTr("Loom API not found", "未找到 Loom API"));
        return r.json();
      };
      const auth = await read("/api/auth/status");
      if (typeof auth.required !== "boolean" || auth.authenticated !== true)
        throw new DirectError("AUTH", webTr("A valid node access token is required", "需要有效的节点访问令牌"));
      const started = performance.now();
      const state = await read("/api/state?space=main&limit=1");
      if (!Number.isInteger(state.version) || !Array.isArray(state.tasks)) throw Error(webTr("Incompatible node state format", "节点状态格式不兼容"));
      this.check();
      this.#transport = http;
      if (!background) this.#watchHttp(token);
      this.#attempt = 0;
      this.#ready = true;
      this.rtt = Math.round(performance.now() - started);
      this.setStatus("direct");
    } catch (err) {
      if (!background) this.setStatus(err.code === "AUTH" ? "auth" : "offline");
      throw err;
    }
  }
  async request(path, init = {}) {
    // A suspended LAN tab may wake before its lease timer. Fence the first
    // request (including SSE and outbox dispatch) on confirmed ownership.
    const pending = this.ensureLease?.();
    if (pending) await pending;
    this.check();
    if (
      this.frozen ||
      !this.#ready ||
      (this.status === "offline" && !["HEAD", "GET"].includes(init.method || "GET"))
    )
      throw new DirectError("OFFLINE", webTr("Not connected to a node yet", "尚未连接节点"));
    if (path.startsWith("/api/auth/")) throw new DirectError("AUTH", webTr("Sign in through node management", "请通过节点管理登录"));
    const signals = [this.signal];
    if (init.signal) signals.push(init.signal);
    if (path.split("?")[0] !== "/api/events") signals.push(AbortSignal.timeout(90000));
    const signal = AbortSignal.any(signals);
    const started = performance.now();
    let response;
    const transport = this.#transport;
    try {
      response = await transport.send(path, init, signal);
      this.check();
      if (transport !== this.#transport) throw new DirectError("STALE", webTr("Connection switched", "连接已切换"));
    } catch (err) {
      if (signal.aborted || err instanceof DirectError || transport !== this.#transport) throw err;
      if (isPaired(this.profile) && (err.code === "REVOKED" || err.code === "IDENTITY")) {
        this.#ready = false;
        this.#terminal = true;
        this.#transport = null;
        transport.clear();
        this.#media.clear();
        this.#mediaBytes = 0;
        this.reason = err.message;
        if (err.code === "REVOKED") this.onRevoke?.();
        this.setStatus(err.code === "REVOKED" ? "revoked" : "identity");
        throw err;
      }
      if (isPaired(this.profile) && err.code === "CF_AUTH") {
        this.#ready = false;
        this.#transport = null;
        transport.clear();
        this.#cfAuthCooldownUntil = Date.now() + 60000;
        this.reason = err.message;
        this.setStatus("offline");
        if (this.#keys) this.reconnect(this.#keys, false);
        throw err;
      }
      if (isPaired(this.profile) && err.code === "AUTH") {
        if (transport.peer?.path?.type === "fallback-https") {
          this.#ready = false;
          this.#transport = null;
          transport.clear();
          this.recovering();
          if (this.#keys) this.reconnect(this.#keys, true);
          throw err;
        }
        this.#ready = false;
        this.#transport?.clear();
        this.setStatus("auth");
        throw err;
      }
      // RPC pressure and individual timeouts are local to a stream.
      // Only the transport watchdog can retire the peer.
      if (transport.rpc) transport.rpc.probe();
      else if (isPaired(this.profile) && transport.peer?.path?.type === "fallback-https") {
        this.#ready = false;
        this.#transport = null;
        transport.clear();
        this.recovering();
        if (this.#keys) this.reconnect(this.#keys, false);
      } else if (!isPaired(this.profile)) {
        this.recovering();
        if (!this.#dialing) this.#retryFn?.(false);
      }
      if (!["HEAD", "GET"].includes(init.method || "GET"))
        throw new DirectError("RESULT_UNCONFIRMED", webTr("Connection interrupted; write outcome is unconfirmed", "连接中断，写入结果待确认"));
      throw err;
    }
    if (response.status === 401 || response.headers.get("content-type")?.includes("text/html")) {
      if (isPaired(this.profile) && transport.peer?.path?.type === "fallback-https") {
        if (!["HEAD", "GET"].includes(init.method || "GET")) {
          throw new DirectError("RESULT_UNCONFIRMED", webTr("Session renewed; write outcome is unconfirmed", "会话已续期，写入结果待确认"));
        }
        this.#ready = false;
        this.#transport = null;
        transport.clear();
        this.recovering();
        if (this.#keys) this.reconnect(this.#keys, false);
        throw new DirectError("OFFLINE", webTr("Fallback HTTPS session reconnecting", "备用 HTTPS 会话重连中"));
      }
      this.#ready = false;
      this.#transport.clear();
      this.setStatus("auth");
      throw new DirectError("AUTH", webTr("Please reconnect to the node", "请重新连接节点"));
    } else if (
      this.#ready &&
      (response.ok || response.status === 304) &&
      /^\/api\/(state|version)\b/.test(path)
    ) {
      if (isPaired(this.profile)) {
        if (this.#transport?.peer.send) this.rtt = Math.round(performance.now() - started);
        if (this.status === "offline" && this.#transport) this.setStatus(this.#transport.peer.path.type);
      } else {
        clearTimeout(this.#grace);
        this.#grace = null;
        this.#attempt = 0;
        this.rtt = Math.round(performance.now() - started);
        this.setStatus("direct");
      }
    }
    return response;
  }
  subscribe(path, init = {}) {
    if (isPaired(this.profile) && this.resetCursor && this.#ready) {
      this.resetCursor = false;
      // A restarted hub has a new event namespace. Force resync even if
      // the old event number happens to occur in the replacement ring.
      return Promise.resolve(
        new Response('event: resync\ndata: {"eventId":0,"reason":"boot_changed"}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
      );
    }
    const headers = new Headers(init.headers);
    headers.set("Accept", "text/event-stream");
    return this.request(path, { ...init, headers });
  }
  async resource(path) {
    this.check();
    if (this.#terminal || this.status === "auth") throw new DirectError("AUTH", webTr("Please reconnect to the node", "请重新连接节点"));
    const shared = path.startsWith("/api/artifacts/") && !/[?&]_r=/.test(path);
    if (shared && this.#downloads.has(path)) return this.#downloads.get(path);
    const cached = shared && this.#media.get(path);
    if (cached) {
      this.#media.delete(path);
      this.#media.set(path, cached);
      if (cached.immutable) return cached.blob;
    }
    const load = async () => {
      const headers = cached?.etag ? { "If-None-Match": cached.etag } : {};
      const res = await this.request(path, { headers });
      if (res.status === 304 && cached) return cached.blob;
      if (!res.ok) throw Error("HTTP " + res.status);
      const blob = await res.blob();
      this.check();
      const policy = res.headers.get("cache-control") || "";
      const immutable = /\bimmutable\b/i.test(policy);
      const etag = res.headers.get("etag");
      const limit = 80 * 1024 * 1024;
      if (shared && cached) {
        if (this.#media.delete(path)) this.#mediaBytes -= cached.blob.size;
      }
      if (shared && blob.size <= limit && (immutable || etag) && !/no-store/i.test(policy)) {
        this.#media.set(path, { blob, immutable, etag });
        this.#mediaBytes += blob.size;
        while (this.#mediaBytes > limit || this.#media.size > 128) {
          const [key, old] = this.#media.entries().next().value;
          this.#media.delete(key);
          this.#mediaBytes -= old.blob.size;
        }
      }
      return blob;
    };
    if (!shared) return load();
    const pending = load().finally(() => this.#downloads.delete(path));
    this.#downloads.set(path, pending);
    return pending;
  }
  async objectUrl(path) {
    const blob = await this.resource(path);
    this.check();
    const url = URL.createObjectURL(blob);
    this.#blobs.add(url);
    return url;
  }
  release(url) {
    if (this.#blobs.delete(url)) URL.revokeObjectURL(url);
  }
  close() {
    this.#ready = false;
    this.#life.abort();
    clearTimeout(this.#grace);
    clearTimeout(this.#retry);
    this.#retryFn = null;
    this.#downloads.clear();
    this.#media.clear();
    this.#mediaBytes = 0;
    this.#transport?.clear();
    for (const url of this.#blobs) this.release(url);
    this.setStatus("closed");
  }
}

// Native fetch, images and navigation remain untouched outside this mount.
export function hostBridge(runtime, command, report, beforeSend) {
  return {
    async fetchImpl(path, init) {
      if (path.startsWith("https://") || path.startsWith("http://127.0.0.1:") || path.startsWith("http://localhost:")) {
        return fetch(path, { ...init, credentials: "include" });
      }
      if (path.split("?")[0] === "/api/events") return runtime.subscribe(path, init);
      if (init.method === "POST" && /^\/api\/(chat|tasks\/[^/]+\/message)$/.test(path)) await beforeSend?.();
      return runtime.request(path, init);
    },
    async loadImage(img, path) {
      if (path.startsWith("data:image/")) {
        img.src = path;
        return;
      }
      const prefix = runtime.scope + runtime.epoch + ":";
      if (!path.startsWith(prefix)) throw Error("Stale image");
      const url = await runtime.objectUrl(path.slice(prefix.length));
      runtime.check();
      const release = () => runtime.release(url);
      img.addEventListener("load", release, { once: true });
      img.addEventListener("error", release, { once: true });
      img.src = url;
    },
    openUrl(path) {
      if (runtime.signal.aborted) return;
      if (path.startsWith("loom://")) return command(path);
      if (path.startsWith("/api/")) {
        runtime
          .objectUrl(path)
          .then((url) => {
            runtime.check();
            const a = document.createElement("a");
            a.download = decodeURIComponent(new URL(path, location.origin).pathname.split("/").pop());
            a.href = url;
            a.click();
            setTimeout(() => runtime.release(url), 30000);
          })
          .catch(report);
      } else if (/^https?:\/\//i.test(path)) {
        const url = new URL(path);
        if (url.origin !== location.origin && !url.pathname.startsWith("/api/"))
          window.open(url.href, "_blank", "noopener,noreferrer");
      }
    },
  };
}

function waitForForeground(signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const resume = () => {
      if (document.hidden) return;
      signal.removeEventListener("abort", cancel);
      document.removeEventListener("visibilitychange", resume);
      resolve();
    };
    document.addEventListener("visibilitychange", resume, { signal });
  });
}

// An IDB connection belongs to the browser process, not the lifetime of a
// mount. Reopen on unexpected close, including when the close event arrives
// after a failed transaction. Explicit close/versionchange is terminal.
class LocalStore {
  #db;
  #opening;
  #life = new AbortController();
  constructor(name, onVersionChange) {
    this.name = name;
    this.onVersionChange = onVersionChange;
  }
  close() {
    this.#life.abort();
    this.#db?.close();
    this.#db = null;
  }
  #open() {
    if (this.#opening) return this.#opening;
    this.#opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("kv");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (this.#life.signal.aborted) {
          db.close();
          return reject(this.#life.signal.reason);
        }
        db.onclose = () => {
          if (this.#db === db) this.#db = null;
        };
        db.onversionchange = () => {
          this.close();
          this.onVersionChange?.();
        };
        this.#db = db;
        resolve(db);
      };
    }).finally(() => {
      this.#opening = null;
    });
    return this.#opening;
  }
  // Only retry an uncommitted local transaction, never a network operation.
  // Keep the caller's promise pending (notably the outbox send barrier).
  async run(fn, mode = "readwrite", prepare) {
    const { signal } = this.#life;
    for (let attempt = 0; ; attempt++) {
      const pending = prepare?.();
      if (pending) await pending;
      signal.throwIfAborted();
      const db = this.#db || (await this.#open());
      signal.throwIfAborted();
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction("kv", mode);
          tx.onabort = () => reject(tx.error || new DOMException(webTr("Unable to write to local storage", "无法写入本机存储"), "AbortError"));
          try {
            const result = fn(tx.objectStore("kv"));
            tx.oncomplete = () => resolve(result?.result);
          } catch (err) {
            tx.abort();
            reject(err);
          }
        });
      } catch (err) {
        if (signal.aborted || !["AbortError", "InvalidStateError"].includes(err.name)) throw err;
        if (this.#db === db) {
          this.#db = null;
          db.close();
        }
        if (attempt) throw err;
        // WebKit may abort in-flight writes during suspension. A second
        // transaction while still hidden can be interrupted the same way.
        if (document.hidden) await waitForForeground(signal);
      }
    }
  }
  // Merge connection metadata and edits in one transaction so a delayed
  // welcome/rename cannot restore an old URL or recreate a deleted node.
  async updateProfile(p, edit) {
    const previous = await this.run(store => {
      const req = store.get(p.node_id);
      req.onsuccess = () => {
        if (req.result?.device_id === p.device_id) store.put(edit(req.result), p.node_id);
      };
      return req;
    });
    if (previous?.device_id !== p.device_id) throw new DirectError("REMOVED", webTr("Node was removed or signed out", "节点已移除或退出"));
  }
  read(key) {
    return this.run((store) => store.get(key), "readonly");
  }
  write(key, value) {
    return this.run((store) => store.put(value, key));
  }
}
const invalidateKey = (id) => "loom:closed:" + id;
const activeKey = "loom:active:v2";
const activeProfileKey = "active_node_id";

export function selectColdStartNode({
  mode,
  embedded,
  sessionSelected,
  durableSelected,
  rows = [],
  hasPairedKeys = () => true,
}) {
  if (mode !== "standalone" && !embedded) return null;
  if (sessionSelected === "") return null;
  const byId = (id) => (id ? rows.find((p) => p && p.node_id === id) || null : null);
  const canAutoStart = (p) => {
    if (!p) return false;
    if (p.mode === "paired") return !!hasPairedKeys(p);
    if (p.mode === "embedded") return !!embedded;
    return !p.auth_required;
  };
  const fromSession = byId(sessionSelected);
  if (fromSession && canAutoStart(fromSession)) return fromSession;
  const fromDurable = byId(durableSelected);
  if (fromDurable && canAutoStart(fromDurable)) return fromDurable;
  if (rows.length === 1 && canAutoStart(rows[0])) return rows[0];
  return null;
}

// Each window exclusively owns one recovery slot per node. Claim before
// hydrating so a duplicated tab can never dispatch its opener's outbox.
async function claimSlot(runtime, db) {
  const key = runtime.scope + "slot";
  const slots = await db.run((s) => s.getAllKeys(), "readonly");
  const preferred = sessionStorage.getItem(key);
  const candidates = new Set([
    preferred,
    ...slots.filter((s) => s.startsWith("window:")),
    "window:" + randomId(),
  ]);
  for (const slot of candidates) {
    if (!slot || !/^window:[0-9a-f]{32}$/.test(slot)) continue;
    if (navigator.locks) {
      const held = await new Promise((resolve, reject) => {
        navigator.locks
          .request(runtime.scope + slot, { ifAvailable: true }, (lock) => {
            resolve(!!lock);
            if (lock)
              return new Promise((done) => runtime.signal.addEventListener("abort", done, { once: true }));
          })
          .catch(reject);
      });
      if (!held) continue;
    } else {
      // HTTP LAN contexts may lack Web Locks. Serialize ownership in IDB.
      const owner = randomId();
      let expires = 0;
      const renew = async () => {
        let until = 0;
        await db.run((s) => {
          until = 0;
          const r = s.get("owner:" + slot);
          r.onsuccess = () => {
            // Only a new mount can claim an abandoned slot. A waking tab
            // must still own its original slot, even if the new owner left.
            if (expires ? r.result?.owner !== owner : r.result?.until > Date.now()) return;
            until = Date.now() + 30000;
            s.put({ owner, until }, "owner:" + slot);
          };
        });
        // An aborted put must never extend the in-memory lease.
        expires = until;
        return !!expires;
      };
      if (!(await renew())) continue;
      const valid = runtime.valid;
      runtime.valid = () => Date.now() < expires && valid();
      let renewing;
      const refresh = () => {
        if (!renewing) {
          renewing = renew()
            .then((held) => {
              if (!held) runtime.close();
              runtime.check();
            })
            .finally(() => {
              renewing = null;
            });
        }
        return renewing;
      };
      runtime.ensureLease = () => Date.now() >= expires && refresh();
      // Failed storage IO grants no time. The next request must renew
      // after expiry, but a transient failure need not tear down the mount.
      const timer = setInterval(() => {
        if (!renewing)
          refresh().catch((err) => {
            if (!runtime.signal.aborted) console.warn("Loom slot renewal failed", err);
          });
      }, 5000);
      runtime.signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          db.run((s) => {
            const r = s.get("owner:" + slot);
            r.onsuccess = () => {
              if (r.result?.owner === owner) s.delete("owner:" + slot);
            };
          }).catch(() => {});
        },
        { once: true },
      );
    }
    sessionStorage.setItem(key, slot);
    return slot;
  }
  throw Error(webTr("Unable to lock outbox exclusively", "无法独占发件箱"));
}

async function openPartition(runtime) {
  const db = new LocalStore(runtime.scope, () => runtime.close());
  try {
    const slot = await claimSlot(runtime, db);
    runtime.signal.addEventListener("abort", () => db.close(), { once: true });
    const saved = (await db.read(slot)) || {};
    // A delayed retry must write the latest data, never roll back a newer
    // draft, outbox or cache that arrived while the connection was down.
    let latestCache;
    const save = (state, cache) => {
      Object.assign(saved, state);
      if (cache) latestCache = cache;
      return db.run(
        (s) => {
          runtime.check();
          s.put(saved, slot);
          if (cache) s.put(latestCache, "snapshot");
        },
        "readwrite",
        runtime.ensureLease,
      );
    };
    await save({});
    return {
      saved,
      save,
      slot,
      snapshot: await db.read("snapshot"),
      // The snapshot is a rebuildable read cache. Only failed durable saves
      // (drafts and outbox) need a visible warning.
      cache: (data) => {
        latestCache = data;
        return db
          .run((store) => store.put(latestCache, "snapshot"))
          .catch((err) => {
            if (!runtime.signal.aborted) console.warn("Loom snapshot unavailable", err);
          });
      },
    };
  } catch (err) {
    db.close();
    throw err;
  }
}

const LIVE_PATH_STATUSES = new Set([
  "paired-https",
  "fallback-https",
  "lan-webrtc",
  "ipv6-webrtc",
  "p2p-webrtc",
  "relay",
  "direct",
  "embedded",
]);

export function serializeNodeProfileRow(p) {
  return {
    nodeId: String(p.node_id || ""),
    deviceId: String(p.device_id || ""),
    alias: String(p.alias || p.node_id || ""),
    origin: String(p.origin || ""),
    mode: String(p.mode || (isPaired(p) ? "paired" : "legacy")),
    signalUrl: String(p.signal_url || ""),
    stunUrls: Array.isArray(p.stun_urls) ? p.stun_urls.join(", ") : "",
    ...(p.fallback_url !== undefined ? { fallbackUrl: String(p.fallback_url) } : {}),
    lastOkAtMs: Number(p.last_ok_at || 0),
  };
}

export { LocalStore };

export async function startNodes(mountHooks) {
  const mountNode = typeof mountHooks === "function" ? mountHooks : mountHooks.mountNode;
  const mountStandalone = typeof mountHooks === "function" ? null : mountHooks.mountStandalone;
  const mode = document.querySelector("meta[name=loom-mode]")?.content;
  const embedded =
    mode === "embedded" || (mode === "standalone" && !!document.querySelector("meta[name=carafe-hmr]"));
  const shell = location.origin;
  const qrOverlay = document.getElementById("loom-qr-overlay");
  const qrVideo = document.getElementById("loom-qr-video");
  const qrClose = document.getElementById("loom-qr-close");
  const secrets = new Map();

  let current = null,
    standalone = null,
    profiles = null,
    overlayOpen = false,
    pendingAbort = null,
    epoch = 0,
    busy = false,
    qrActive = false;

  const canScanQr = Boolean(typeof window !== "undefined" && window.BarcodeDetector && navigator.mediaDevices);
  const state = {
    rows: [],
    activeId: "",
    activeStatus: "",
    activeRttMs: -1,
    activeReason: "",
    connectingId: "",
    connectingLabel: "",
    busy: false,
    errorMsg: "",
    failedNodeId: "",
    failedHasCache: false,
    failedNeedsAuth: false,
    canScanQr,
    scanningQr: false,
    canLogout: false,
    canManageDevices: false,
    allowClose: false,
    isEmbeddedHost: embedded,
  };

  function activeUiTarget() {
    if (current) return current;
    if (standalone) return standalone;
    return null;
  }

  function snapshotJson() {
    return JSON.stringify(state);
  }

  function publishState() {
    const json = snapshotJson();
    if (current) {
      current.pushNodeState?.(json);
    } else if (standalone) {
      standalone.pushState?.(json);
    }
  }

  function stopScan() {
    qrActive = false;
    if (qrVideo?.srcObject) {
      qrVideo.srcObject.getTracks().forEach((track) => track.stop());
      qrVideo.srcObject = null;
    }
    if (qrOverlay) qrOverlay.hidden = true;
    if (state.scanningQr) {
      state.scanningQr = false;
      publishState();
    }
  }
  if (qrClose) qrClose.onclick = () => stopScan();

  function cancelPending() {
    if (pendingAbort) {
      pendingAbort.abort(new DirectError("CANCELLED", ""));
      pendingAbort = null;
    }
    state.connectingId = "";
    state.connectingLabel = "";
    state.busy = false;
    publishState();
  }

  function clearError() {
    state.errorMsg = "";
    state.failedNodeId = "";
    state.failedHasCache = false;
    state.failedNeedsAuth = false;
  }

  function formatError(err) {
    if (err instanceof TypeError) {
      return webTr(
        "Unable to connect to this node; check your network, URL, or certificate and retry.",
        "无法连接此节点，请检查网络、地址或证书后重试。",
      );
    }
    return String(err?.message || err || webTr("Unknown error", "未知错误"));
  }

  function showError(err, failedProfile = null) {
    if (err?.code === "CANCELLED") return;
    state.errorMsg = formatError(err);
    if (failedProfile && err?.code !== "VERSION") {
      state.failedNodeId = failedProfile.node_id;
      state.failedHasCache = true;
      state.failedNeedsAuth = !isPaired(failedProfile) && err?.code === "AUTH";
    } else {
      state.failedNodeId = "";
      state.failedHasCache = false;
      state.failedNeedsAuth = false;
    }
    publishState();
  }

  async function refreshRows() {
    const rawRows = (await profiles.run((s) => s.getAll(), "readonly")).filter((p) => p && p.node_id);
    state.rows = rawRows.map(serializeNodeProfileRow);
    const rt = current?.runtime || null;
    state.activeId = rt ? rt.profile.node_id : "";
    state.activeStatus = rt ? String(rt.status || "") : "";
    state.activeRttMs = rt && typeof rt.rtt === "number" ? rt.rtt : -1;
    state.activeReason = rt ? String(rt.reason || "") : "";
    state.canLogout = !!current;
    state.canManageDevices = !!(rt && isPaired(rt.profile) && LIVE_PATH_STATUSES.has(rt.status));
    state.allowClose = !!current;
    return rawRows;
  }

  async function ensureStandaloneMounted() {
    if (current || standalone || !mountStandalone) return;
    standalone = await mountStandalone(snapshotJson(), (cmd) => {
      handleNodeAction(cmd);
    });
  }

  async function manage() {
    stopScan();
    await refreshRows();
    if (current) {
      overlayOpen = true;
      publishState();
      current.setNodeOverlayOpen?.(true);
    } else {
      overlayOpen = false;
      if (!standalone) {
        await ensureStandaloneMounted();
      } else {
        publishState();
      }
    }
  }

  function action(fn) {
    return async (ev) => {
      ev?.preventDefault?.();
      if (busy) return;
      busy = true;
      state.busy = true;
      clearError();
      publishState();
      try {
        await fn();
      } catch (err) {
        showError(err);
        await manage();
      } finally {
        busy = false;
        state.busy = false;
        state.connectingId = "";
        state.connectingLabel = "";
        publishState();
      }
    };
  }

  function detach() {
    overlayOpen = false;
    if (current) {
      const old = current;
      current = null;
      old.runtime.close();
      old.dispose();
    }
    sessionStorage.setItem(activeKey, "");
    history.replaceState(null, "", location.pathname);
    state.activeId = "";
    state.activeStatus = "";
    state.activeRttMs = -1;
    state.activeReason = "";
    state.canLogout = false;
    state.canManageDevices = false;
    state.allowClose = false;
  }

  async function persistCurrent() {
    const previous = current;
    previous.runtime.frozen = true;
    try {
      await previous.persist();
    } catch (err) {
      previous.runtime.frozen = false;
      throw Error(
        webTr(
          "Unable to save local drafts; kept the current node active. Please check storage space.",
          "无法保存本机草稿，已保留当前节点。请检查存储空间。",
        ),
      );
    }
  }

  async function saveDurableActive(id) {
    sessionStorage.setItem(activeKey, id || "");
    try {
      if (id) localStorage.setItem(activeKey, id);
      else localStorage.removeItem(activeKey);
    } catch {}
    try {
      await profiles.write(activeProfileKey, id || "");
    } catch {}
  }

  async function invalidate(p, remove) {
    if (current?.runtime.profile.node_id === p.node_id) {
      if (!remove) await persistCurrent();
      detach();
    }
    secrets.delete(p.node_id);
    try {
      if (localStorage.getItem(activeKey) === p.node_id) localStorage.removeItem(activeKey);
    } catch {}
    try {
      if ((await profiles.read(activeProfileKey)) === p.node_id) await profiles.write(activeProfileKey, "");
    } catch {}
    localStorage.setItem(invalidateKey(p.node_id), remove ? "removed" : randomId());
    if (remove) {
      await profiles.run((s) => {
        s.delete(p.node_id);
        if (isPaired(p)) s.delete(keyRef(p));
        if (p.mode === "embedded") s.delete("embedded");
      });
      const prefix = "loom:v2:" + p.node_id + ":" + p.device_id + ":";
      for (const storage of [localStorage, sessionStorage]) {
        for (const key of Object.keys(storage)) if (key.startsWith(prefix)) storage.removeItem(key);
      }
      await new Promise((resolve, reject) => {
        const req = indexedDB.deleteDatabase(prefix);
        req.onsuccess = resolve;
        req.onerror = () => reject(req.error);
        req.onblocked = () =>
          showError(Error(webTr("Close other tabs using this node first", "请关闭仍占用该节点的标签页")));
      });
    }
    clearError();
    await manage();
  }

  async function mountWithRuntime(p, runtime, credential, online) {
    if (current) {
      await persistCurrent();
      detach();
    }
    if (standalone) {
      const oldSolo = standalone;
      standalone = null;
      oldSolo.dispose();
    }
    runtime.check();
    const warning = document.getElementById("storage-warning");
    const storageStatus = (err) => {
      if (runtime.signal.aborted) return;
      if (warning) {
        warning.textContent = err
          ? webTr(
              "Local save failed; keep this page open and check browser storage space.",
              "本机保存失败，请保留此页面并检查浏览器存储空间。",
            )
          : "";
      }
      if (err) console.warn("Loom local save failed", err);
    };
    runtime.signal.addEventListener(
      "abort",
      () => {
        if (warning) warning.textContent = "";
      },
      { once: true },
    );
    const partition = await openPartition(runtime);
    const persistProfileOnline = (caps) =>
      profiles.updateProfile(p, (latest) => {
        const profile = { ...latest, last_ok_at: Date.now() };
        if (isPaired(p) && caps) {
          if (latest.boot_id && latest.boot_id !== caps.boot_id) runtime.resetCursor = true;
          profile.boot_id = caps.boot_id;
          profile.direct_url = caps.direct_url || "";
          if (typeof caps.pair_proof === "string" && caps.pair_proof.length > 0) {
            profile.pair_proof = caps.pair_proof;
          }
          const capsRelayUrls = normalizeRelayUrls(caps.relay_urls || []);
          if (capsRelayUrls.length > 0) {
            profile.relay_urls = capsRelayUrls;
          }
          const fallback = effectiveFallbackUrl(latest, caps);
          if (latest.fallback_url === undefined && fallback) profile.fallback_url = fallback;
        } else if (!isPaired(p) && p.mode === "legacy") {
          profile.auth_required = Boolean(credential);
        }
        return profile;
      });
    if (online) {
      await persistProfileOnline(runtime.caps);
      runtime.check();
      if (!isPaired(p)) secrets.set(p.node_id, credential);
    }
    if (isPaired(p)) {
      runtime.onRevoke = () => profiles.run((s) => s.delete(keyRef(p))).catch(storageStatus);
    }
    runtime.onConnected = (caps) => {
      persistProfileOnline(caps).catch(storageStatus);
    };
    const mounted = await mountNode(runtime, partition, {
      storageStatus,
      manage: () => manage().catch((e) => showError(e)),
      logout: action(() => invalidate(p, false)),
      onNodeAction: (cmd) => handleNodeAction(cmd),
      onRuntimeStatus: (status, rtt) => {
        if (current?.runtime !== runtime) return;
        state.activeStatus = String(status || "");
        state.activeRttMs = typeof rtt === "number" ? rtt : -1;
        state.activeReason = String(runtime.reason || "");
        state.canManageDevices = isPaired(runtime.profile) && LIVE_PATH_STATUSES.has(status);
        if (overlayOpen) publishState();
      },
      report: (err) => {
        if (!runtime.signal.aborted) {
          showError(err);
          manage().catch(() => {});
        }
      },
    });
    current = { runtime, ...mounted };
    overlayOpen = false;
    runtime.check();
    await saveDurableActive(p.node_id);
    clearError();
    await refreshRows();
    current.setNodeOverlayOpen?.(false);
    publishState();
  }

  async function activateColdStart(p) {
    let credential = "";
    if (isPaired(p)) {
      credential = await profiles.read(keyRef(p));
      if (!credential?.signing || !credential?.decrypt) {
        await manage();
        return;
      }
    } else {
      credential = secrets.get(p.node_id) || "";
    }
    const key = invalidateKey(p.node_id),
      stamp = localStorage.getItem(key);
    const runtime = new NodeRuntime(p, ++epoch, {
      shell,
      embedded,
      valid: () => stamp !== "removed" && localStorage.getItem(key) === stamp,
    });
    try {
      if (isPaired(p)) runtime.connectBackground(credential);
      else runtime.connectBackgroundHttp(credential);
      await mountWithRuntime(p, runtime, credential, false);
    } catch (err) {
      runtime.close();
      if (current?.runtime === runtime) detach();
      await manage();
      throw err;
    }
  }

  async function activateOffline(p) {
    let credential = "";
    if (isPaired(p)) credential = await profiles.read(keyRef(p));
    const key = invalidateKey(p.node_id),
      stamp = localStorage.getItem(key);
    const runtime = new NodeRuntime(p, ++epoch, {
      shell,
      embedded,
      valid: () => stamp !== "removed" && localStorage.getItem(key) === stamp,
    });
    try {
      runtime.connectOffline(credential);
      await mountWithRuntime(p, runtime, credential, false);
    } catch (err) {
      runtime.close();
      if (current?.runtime === runtime) detach();
      await manage();
      throw err;
    }
  }

  async function activate(p, credential = secrets.get(p.node_id) || "", initial) {
    if (isPaired(p)) credential = await profiles.read(keyRef(p));
    const key = invalidateKey(p.node_id),
      stamp = localStorage.getItem(key);
    const runtime = new NodeRuntime(p, ++epoch, {
      shell,
      embedded,
      valid: () => stamp !== "removed" && localStorage.getItem(key) === stamp,
    });
    const controller = new AbortController();
    pendingAbort = controller;
    state.connectingId = p.node_id;
    state.connectingLabel = "";
    publishState();
    try {
      if (isPaired(p) && (!credential?.signing || !credential?.decrypt)) {
        throw Error(webTr("Local device key is unavailable; please pair again", "本机设备密钥不可用，请重新配对"));
      }
      await runtime.connect(credential, initial, controller.signal);
      if (pendingAbort === controller) pendingAbort = null;
      await mountWithRuntime(p, runtime, credential, true);
    } catch (err) {
      if (pendingAbort === controller) pendingAbort = null;
      runtime.close();
      if (current?.runtime === runtime) detach();
      if (err?.code === "REVOKED") {
        await profiles.run((s) => s.delete(keyRef(p)));
      }
      await refreshRows();
      if (!current) await ensureStandaloneMounted();
      else {
        overlayOpen = true;
        current.setNodeOverlayOpen?.(true);
      }
      if (err?.code !== "CANCELLED") showError(err, p);
    }
  }

  async function startQrScan() {
    if (qrActive) {
      stopScan();
      return;
    }
    if (!window.BarcodeDetector || !navigator.mediaDevices) {
      showError(Error(webTr("QR scanning is not supported in this browser; paste the pairing code instead", "浏览器无法扫码，请粘贴配对码")));
      return;
    }
    if (!qrVideo || !qrOverlay) return;
    try {
      const reader = new BarcodeDetector({ formats: ["qr_code"] });
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
      });
      qrVideo.srcObject = stream;
      qrOverlay.hidden = false;
      qrActive = true;
      state.scanningQr = true;
      clearError();
      publishState();
      await qrVideo.play();
      const tick = async () => {
        if (!qrActive || !qrVideo.srcObject) return;
        try {
          const hit = (await reader.detect(qrVideo))[0];
          if (!qrActive || !qrVideo.srcObject) return;
          if (hit) {
            stopScan();
            await invitation(hit.rawValue);
            activeUiTarget()?.setScannedQr?.(hit.rawValue);
            return;
          }
          setTimeout(tick, 150);
        } catch (e) {
          stopScan();
          showError(e);
        }
      };
      tick();
    } catch (err) {
      stopScan();
      showError(err);
    }
  }

  async function loadDevices() {
    const target = activeUiTarget();
    if (!current) return;
    target?.pushDevices?.("", true, "", "");
    try {
      const response = await current.runtime.request("/api/devices");
      if (!response.ok) throw Error(webTr("Unable to load authorized devices", "无法读取授权设备列表"));
      const list = await response.json();
      target?.pushDevices?.(JSON.stringify(list), false, "", "");
    } catch (err) {
      target?.pushDevices?.("", false, formatError(err), "");
    }
  }

  async function handleNodeAction(cmd) {
    if (!cmd || typeof cmd.action !== "string") return;
    const act = cmd.action;
    if (act === "cancel") {
      cancelPending();
      return;
    }
    if (act === "stop_scan_qr") {
      stopScan();
      return;
    }
    if (act === "scan_qr") {
      await startQrScan();
      return;
    }
    if (act === "close") {
      stopScan();
      if (busy) cancelPending();
      if (current) {
        overlayOpen = false;
        current.setNodeOverlayOpen?.(false);
      }
      return;
    }
    if (act === "load_devices") {
      await loadDevices();
      return;
    }
    if (act === "revoke_device") {
      if (!current || !cmd.deviceId) return;
      try {
        const r = await current.runtime.request("/api/devices/" + cmd.deviceId, { method: "DELETE" });
        if (!r.ok) throw Error(webTr("Unable to revoke device; refresh and try again", "无法撤销设备，请刷新列表后重试"));
        await loadDevices();
      } catch (err) {
        activeUiTarget()?.pushDevices?.("", false, formatError(err), "");
      }
      return;
    }
    if (act === "invite_device") {
      if (!current) return;
      try {
        const r = await current.runtime.request("/api/pairings", { method: "POST" });
        if (!r.ok) throw Error(webTr("Unable to generate a pairing code right now", "暂时无法生成配对码"));
        const data = await r.json();
        activeUiTarget()?.pushDevices?.("", false, "", String(data.code || ""));
      } catch (err) {
        activeUiTarget()?.pushDevices?.("", false, formatError(err), "");
      }
      return;
    }
    if (act === "rename") {
      const reqId = Number(cmd.reqId || 0);
      try {
        const p = await profiles.read(cmd.nodeId);
        if (!p) throw Error(webTr("Node no longer exists", "节点已不存在"));
        const alias = String(cmd.alias || "").trim().slice(0, 48);
        if (!alias) throw Error(webTr("Node name cannot be empty", "节点名称不能为空"));
        await profiles.updateProfile(p, (row) => ({ ...row, alias }));
        await refreshRows();
        publishState();
        activeUiTarget()?.resolveAction?.(reqId, true, "");
      } catch (err) {
        activeUiTarget()?.resolveAction?.(reqId, false, formatError(err));
      }
      return;
    }
    if (act === "update_fallback") {
      const reqId = Number(cmd.reqId || 0);
      try {
        const p = await profiles.read(cmd.nodeId);
        if (!p) throw Error(webTr("Node no longer exists", "节点已不存在"));
        const norm = normalizeFallbackUrl(cmd.fallbackUrl || "");
        if (norm && !fallbackUrlValid(norm)) {
          throw Error(webTr("Fallback HTTPS URL must be an https:// origin without a path", "备用 HTTPS 地址需为不含路径的 https:// 域名"));
        }
        await profiles.updateProfile(p, (row) => ({ ...row, fallback_url: norm }));
        if (current?.runtime.profile.device_id === p.device_id && current.runtime.profile.node_id === p.node_id) {
          current.runtime.setFallbackUrl(norm);
          if (current.runtime.status === "offline") current.runtime.retryNow();
        }
        await refreshRows();
        publishState();
        activeUiTarget()?.resolveAction?.(reqId, true, "");
      } catch (err) {
        activeUiTarget()?.resolveAction?.(reqId, false, formatError(err));
      }
      return;
    }
    if (act === "update_signaling") {
      const reqId = Number(cmd.reqId || 0);
      try {
        const p = await profiles.read(cmd.nodeId);
        if (!p) throw Error(webTr("Node no longer exists", "节点已不存在"));
        const url = String(cmd.signalUrl || "").trim();
        if (!url.startsWith("wss://")) throw Error(webTr("A wss:// URL is required", "需要 WSS 地址"));
        const stunList = String(cmd.stuns || "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
        await profiles.updateProfile(p, (row) => ({ ...row, signal_url: url, stun_urls: stunList }));
        await refreshRows();
        publishState();
        activeUiTarget()?.resolveAction?.(reqId, true, "");
        const updated = await profiles.read(cmd.nodeId);
        if (updated) await action(() => activate(updated))();
      } catch (err) {
        activeUiTarget()?.resolveAction?.(reqId, false, formatError(err));
      }
      return;
    }
    if (act === "select") {
      const p = await profiles.read(cmd.nodeId);
      if (!p) return;
      if (current && current.runtime.profile.node_id === p.node_id && LIVE_PATH_STATUSES.has(current.runtime.status)) {
        stopScan();
        overlayOpen = false;
        current.setNodeOverlayOpen?.(false);
        return;
      }
      await action(() => activate(p))();
      return;
    }
    if (act === "open_offline") {
      const p = await profiles.read(cmd.nodeId);
      if (!p) return;
      if (current && current.runtime.profile.node_id === p.node_id) {
        stopScan();
        overlayOpen = false;
        current.setNodeOverlayOpen?.(false);
        return;
      }
      await action(() => activateOffline(p))();
      return;
    }
    if (act === "remove") {
      const p = await profiles.read(cmd.nodeId);
      if (!p) return;
      await action(() => invalidate(p, true))();
      return;
    }
    if (act === "logout") {
      if (!current) return;
      await action(() => invalidate(current.runtime.profile, false))();
      return;
    }
    if (act === "pair") {
      await action(async () => {
        stopScan();
        const invite = await invitation(String(cmd.code || ""));
        const manualFb = normalizeFallbackUrl(String(cmd.fallbackUrl || ""));
        if (manualFb && !fallbackUrlValid(manualFb)) {
          throw Error(webTr("Fallback HTTPS URL must be an https:// origin without a path", "备用 HTTPS 地址需为不含路径的 https:// 域名"));
        }
        const keys = await storedKeys();
        const controller = new AbortController();
        pendingAbort = controller;
        state.connectingId = "";
        state.connectingLabel = webTr("Pairing node…", "正在配对节点…");
        publishState();
        let peer;
        try {
          peer = await connectPeer({
            keys,
            invite,
            alias: String(cmd.alias || ""),
            fallback_url: manualFb,
            signal: controller.signal,
            stuns: String(cmd.stuns || "")
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
            stage: (text) => {
              state.connectingLabel = text + "…";
              publishState();
            },
            persist: async (p) => {
              if (await profiles.read(p.node_id)) {
                throw Error(webTr("This node is already added; handle existing drafts and delete the old entry first", "该节点已添加，请先处理原节点的草稿并移除旧记录"));
              }
              await profiles.run((s) => {
                s.add(keys, keyRef(p));
                s.add(p, p.node_id);
              });
              localStorage.removeItem(invalidateKey(p.node_id));
            },
          });
        } finally {
          if (pendingAbort === controller) pendingAbort = null;
        }
        try {
          await activate(peer.profile, keys, peer);
        } catch (e) {
          peer.close();
          throw e;
        }
      })();
      return;
    }
    if (act === "connect_legacy") {
      await action(async () => {
        const existing = cmd.nodeId ? await profiles.read(cmd.nodeId) : null;
        const p = existing
          ? { ...existing, alias: String(cmd.alias || "").trim() || existing.alias }
          : directProfile(String(cmd.origin || ""), String(cmd.alias || ""), shell);
        if (!existing) await profiles.write(p.node_id, p);
        const tok = String(cmd.token || "").trim() || secrets.get(p.node_id) || "";
        await activate(p, tok);
      })();
    }
  }

  window.addEventListener("storage", (event) => {
    if (!event.key?.startsWith("loom:closed:")) return;
    const id = event.key.slice("loom:closed:".length);
    secrets.delete(id);
    if (current?.runtime.profile.node_id === id) {
      const scope = current.runtime.scope;
      detach();
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith(scope)) sessionStorage.removeItem(key);
      }
      manage().catch((e) => showError(e));
    } else if (overlayOpen || standalone) {
      manage().catch((e) => showError(e));
    }
  });

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key.toLowerCase() === "j" && (e.ctrlKey || e.metaKey) && e.shiftKey) {
        e.preventDefault();
        manage().catch((err) => showError(err));
      }
    },
    true,
  );

  window.__loomNodes = {
    open: () => manage(),
    isOpen: () => Boolean(overlayOpen || (!current && standalone)),
    getState: () => ({ ...state }),
    dispatch: (cmd) => handleNodeAction(cmd),
  };

  profiles = new LocalStore("loom_profiles_v2");
  // Never adopt v1 global data into an arbitrary first profile.
  if (!localStorage.getItem("loom:migration:v2")) localStorage.setItem("loom:migration:v2", "quarantined");
  const sessionSelected = sessionStorage.getItem(activeKey);
  const rows = (await profiles.run((s) => s.getAll(), "readonly")).filter((p) => p && p.node_id);
  let durableSelected = "";
  try {
    durableSelected = localStorage.getItem(activeKey) || "";
  } catch {}
  if (!durableSelected) {
    const storedActive = await profiles.read(activeProfileKey);
    if (typeof storedActive === "string") durableSelected = storedActive;
  }
  const keyReady = new Map();
  for (const p of rows) {
    if (isPaired(p)) {
      const k = await profiles.read(keyRef(p));
      keyReady.set(p.node_id, Boolean(k?.signing && k?.decrypt));
    }
  }
  const coldTarget = selectColdStartNode({
    mode,
    embedded,
    sessionSelected,
    durableSelected,
    rows,
    hasPairedKeys: (p) => keyReady.get(p.node_id) === true,
  });
  if (coldTarget) {
    try {
      await activateColdStart(coldTarget);
      return;
    } catch (err) {
      showError(err, coldTarget);
      return;
    }
  }
  if (embedded && sessionSelected === null) {
    let local;
    await profiles.run((s) => {
      const r = s.get("embedded");
      r.onsuccess = () => {
        if (r.result) local = r.result;
        else {
          const p = directProfile(shell, webTr("Local Loom", "本机 Loom"), shell, true);
          local = p.node_id;
          s.put(p, local);
          s.put(local, "embedded");
        }
      };
    });
    const p = await profiles.read(local);
    if (p) {
      try {
        await activateColdStart(p);
        return;
      } catch (err) {
        showError(err, p);
        return;
      }
    }
  }
  await manage();
}
