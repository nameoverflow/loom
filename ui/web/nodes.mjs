import {
  connectPeer,
  probeDirectPeer,
  storedKeys,
  invitation,
  selectedPath,
  normalizeFallbackUrl,
  fallbackUrlValid,
  normalizeRelayUrls,
  resolveWebLang,
  webTr,
} from "./pair.mjs";
import { createDataChannelTransport } from "./p2p.js";
export const SHELL_I18N = {
  en: {
    openNodes: "Manage Loom Nodes",
    titleManage: "Loom Nodes",
    titleOnboard: "Connect your machine",
    back: "Back",
    connectingNode: "Connecting to node…",
    cancel: "Cancel",
    onboardLead: "Connect your machine in 2 steps: run Loom locally and connect end-to-end encrypted from your browser — no public IP or cloud relay required.",
    step1Title: "Install and start Loom",
    copy: "Copy",
    copied: "Copied",
    onboardHintPre: "Already installed? Run ",
    onboardHintMid: ", then run ",
    onboardHintPost: " in another terminal.",
    step2Title: "Scan QR or paste pairing code",
    addNode: "Add node",
    pairDescPre: "Run ",
    pairDescPost: " on your computer to get a 5-minute one-time pairing code (end-to-end encrypted; once authorized, this device can manage your node).",
    scanQr: "Scan QR code",
    stopScan: "Stop scanning",
    inviteLabel: "Pairing code or QR content",
    aliasOptLabel: "Node name (optional)",
    aliasPlaceholder: "Studio",
    pairAndConnect: "Pair & connect",
    moreOptions: "More options · Fallback HTTPS / Local direct",
    fallbackUrlLabel: "Fallback HTTPS URL (optional; used for reconnects after pairing)",
    stunsLabel: "Custom STUN servers (optional, comma-separated)",
    legacyDirectBtn: "Connect via local or HTTP(S) URL",
    backToPair: "← Back to QR / pairing code",
    legacyDirectTitle: "Connect via local or HTTP(S) URL",
    aliasLabel: "Node name",
    addressLabel: "Direct URL",
    addressPlaceholder: "http://127.0.0.1:7420 or https://node.example.org",
    tokenSessionLabel: "Access token (kept in this window only)",
    legacyWarning: "Legacy direct connection does not verify node keys. Verify the URL and only use HTTPS or a trusted local network. To change the URL, add a new node.",
    addAndConnect: "Add & connect",
    saveAndConnect: "Save & connect",
  },
  zh: {
    openNodes: "管理 Loom 节点",
    titleManage: "Loom 节点",
    titleOnboard: "连接你的机器",
    back: "返回",
    connectingNode: "正在连接节点…",
    cancel: "取消",
    onboardLead: "2 步连上你的机器：在本地运行 Loom，浏览器经端到端加密直连，无需公网 IP 或云端中转。",
    step1Title: "安装并启动 Loom",
    copy: "复制",
    copied: "已复制",
    onboardHintPre: "已安装？直接运行 ",
    onboardHintMid: "，并在另一终端运行 ",
    onboardHintPost: "。",
    step2Title: "扫码或粘贴配对码",
    addNode: "添加节点",
    pairDescPre: "在电脑运行 ",
    pairDescPost: " 获取 5 分钟单次配对码（端到端加密，授权后此设备可管理你的节点）。",
    scanQr: "扫码配对",
    stopScan: "停止扫码",
    inviteLabel: "配对码或二维码内容",
    aliasOptLabel: "节点名称（可选）",
    aliasPlaceholder: "工作室",
    pairAndConnect: "配对并连接",
    moreOptions: "更多选项 · 备用 HTTPS / 本地直连",
    fallbackUrlLabel: "备用 HTTPS 兜底地址（可选；配对后直连与中继均不可用时自动切换）",
    stunsLabel: "自定义 STUN 服务器（可选，逗号分隔）",
    legacyDirectBtn: "直连本地或 HTTP(S) 地址",
    backToPair: "← 返回扫码 / 配对码连接",
    legacyDirectTitle: "直连本地或 HTTP(S) 地址",
    aliasLabel: "节点名称",
    addressLabel: "直达地址",
    addressPlaceholder: "http://127.0.0.1:7420 或 https://node.example.org",
    tokenSessionLabel: "访问令牌（仅保留在当前窗口）",
    legacyWarning: "旧版直达连接，未验证节点密钥。请核对地址，使用 HTTPS 或可信本机连接。更换地址请添加新节点。",
    addAndConnect: "添加并连接",
    saveAndConnect: "保存并连接",
  },
};
const PATH_LABELS = {
  en: {
    connecting: "Reconnecting",
    "paired-https": "HTTPS direct",
    "fallback-https": "Fallback HTTPS",
    "lan-webrtc": "LAN direct",
    "ipv6-webrtc": "IPv6 direct",
    "p2p-webrtc": "P2P direct",
    relay: "Encrypted relay",
    direct: "Direct HTTP · legacy",
    embedded: "Local",
  },
  zh: {
    connecting: "正在重连",
    "paired-https": "HTTPS 直达",
    "fallback-https": "备用 HTTPS",
    "lan-webrtc": "局域网直连",
    "ipv6-webrtc": "IPv6 直连",
    "p2p-webrtc": "P2P 直连",
    relay: "加密中继",
    direct: "直达 HTTP · 旧版",
    embedded: "本机",
  },
};
function pathLabel(status) {
  const dict = PATH_LABELS[resolveWebLang()] || PATH_LABELS.en;
  return dict[status];
}
export function applyNodesDialogLocale(doc = globalThis.document, lang = resolveWebLang()) {
  if (!doc) return;
  const tr = SHELL_I18N[lang === "zh" ? "zh" : "en"] || SHELL_I18N.en;
  const openBtn = doc.getElementById?.("open-nodes");
  if (openBtn) openBtn.textContent = tr.openNodes;
  const dialog = doc.getElementById?.("nodes");
  if (!dialog) return;
  for (const el of dialog.querySelectorAll?.("[data-i18n]") || []) {
    const key = el.getAttribute?.("data-i18n");
    if (!key) continue;
    if (key === "copy" && el.dataset?.copied === "1") {
      el.textContent = tr.copied;
    } else if (key === "titleManage" && dialog.dataset?.onboarding === "1") {
      el.textContent = tr.titleOnboard;
    } else if (tr[key] !== undefined) {
      el.textContent = tr[key];
    }
  }
  for (const el of dialog.querySelectorAll?.("[data-i18n-placeholder]") || []) {
    const key = el.getAttribute?.("data-i18n-placeholder");
    if (key && tr[key] !== undefined) el.setAttribute?.("placeholder", tr[key]);
  }
}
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

const element = (tag, text, className = "") => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = text;
  return el;
};

export function formatNodeSubtitle(p, selected, runtime) {
  const suffix = "#" + String(p.node_id || "").slice(-8);
  const lang = resolveWebLang();
  if (selected && runtime) {
    const label = pathLabel(runtime.status);
    const stateText = label
      ? (p.mode === "embedded" ? webTr("Local", "本机") : label) + (runtime.rtt >= 0 ? " · " + runtime.rtt + " ms" : "")
      : webTr("Offline · ", "离线 · ") + (runtime.reason || webTr("Waiting to reconnect", "等待重连"));
    return stateText + " · " + suffix;
  }
  let base;
  if (isPaired(p)) {
    let fbHost = "";
    if (p.fallback_url && fallbackUrlValid(p.fallback_url)) {
      try {
        fbHost = new URL(normalizeFallbackUrl(p.fallback_url)).host;
      } catch {}
    }
    base =
      webTr("Encrypted direct · ", "加密直连配对 · ") +
      suffix +
      (fbHost ? webTr(" · Fallback ", " · 备用 ") + fbHost : "");
  } else if (p.mode === "embedded") base = webTr("Local · ", "本机 · ") + suffix;
  else {
    let host = p.origin || "";
    try {
      host = new URL(p.origin).host;
    } catch {}
    const proto = String(p.origin || "").startsWith("https://")
      ? webTr("HTTPS direct", "HTTPS 直达")
      : webTr("HTTP direct", "HTTP 直达");
    base = proto + (host ? " · " + host : " · " + suffix);
  }
  return p.last_ok_at
    ? base + webTr(" · Last connected ", " · 上次连接 ") + new Date(p.last_ok_at).toLocaleString(lang === "zh" ? "zh-CN" : "en-US")
    : base;
}

export { LocalStore };
export async function startNodes(mount) {
  const mode = document.querySelector("meta[name=loom-mode]")?.content;
  const embedded =
    mode === "embedded" || (mode === "standalone" && !!document.querySelector("meta[name=carafe-hmr]"));
  const shell = location.origin;
  const dialog = document.getElementById("nodes");
  const form = dialog.querySelector("form");
  const list = dialog.querySelector("section");
  const error = dialog.querySelector("[role=alert]");
  const recovery = dialog.querySelector("[data-recovery]");
  const connectingBar = dialog.querySelector("[data-connecting]");
  const connectingLabel = dialog.querySelector("[data-connecting-label]");
  const cancelBtn = dialog.querySelector("[data-cancel]");
  const emptyNotice = dialog.querySelector("[data-empty]");
  const titleEl = dialog.querySelector("#node-title");
  const installCmdEl = dialog.querySelector("[data-install-cmd]");
  const copyInstallBtn = dialog.querySelector("[data-copy-install]");
  const backToPairLink = form.querySelector("[data-back-pair]");
  const token = form.elements.token,
    alias = form.elements.alias,
    address = form.elements.address;
  const close = dialog.querySelector("[data-close]");
  const add = dialog.querySelector("[data-add]");
  const devices = dialog.querySelector("[data-devices]");
  const code = add.querySelector("[name=invitation]");
  const name = add.querySelector("[name=pairAlias]");
  const fallbackInput = add.querySelector("[name=fallbackUrl]");
  const stuns = add.querySelector("[name=stuns]");
  const video = add.querySelector("video");
  const scan = add.querySelector("[data-scan]");
  const stopScan = () => {
    video.srcObject?.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    video.hidden = true;
    scan.textContent = webTr("Scan QR code", "扫码配对");
  };
  const boot = document.getElementById("boot-loader");
  const secrets = new Map();
  let current,
    editing,
    profiles,
    pendingAbort = null,
    copyResetTimer = null,
    epoch = 0,
    busy = false;
  function clearRecovery() {
    if (recovery) {
      recovery.replaceChildren();
      recovery.hidden = true;
    }
  }
  function setConnecting(label) {
    if (!connectingBar) return;
    if (label) {
      if (connectingLabel) connectingLabel.textContent = label;
      connectingBar.hidden = false;
    } else {
      connectingBar.hidden = true;
    }
  }
  function cancelPending() {
    if (pendingAbort) {
      pendingAbort.abort(new DirectError("CANCELLED", ""));
      pendingAbort = null;
    }
    setConnecting("");
  }
  function showRecovery(p, err) {
    if (!recovery || !p || err?.code === "VERSION" || err?.code === "CANCELLED") return;
    recovery.replaceChildren();
    const offlineBtn = element("button", webTr("View cached offline", "离线查看缓存"), "btn-primary");
    offlineBtn.type = "button";
    offlineBtn.dataset.openOffline = "1";
    offlineBtn.onclick = action(() => activateOffline(p));
    const retryBtn = element("button", webTr("Retry", "重试"), "btn-secondary");
    retryBtn.type = "button";
    retryBtn.dataset.retry = "1";
    retryBtn.onclick = action(() => activate(p));
    recovery.append(offlineBtn, retryBtn);
    recovery.hidden = false;
  }
  function showError(err) {
    if (err?.code === "CANCELLED") return;
    error.textContent =
      err instanceof TypeError
        ? webTr("Unable to connect to this node; check your network, URL, or certificate and retry.", "无法连接此节点，请检查网络、地址或证书后重试。")
        : err.message;
    if (!dialog.open) dialog.showModal();
    boot?.classList.add("done");
  }
  function action(fn) {
    return async (ev) => {
      ev?.preventDefault();
      if (busy) return;
      busy = true;
      dialog.setAttribute("aria-busy", "true");
      error.textContent = "";
      clearRecovery();
      try {
        await fn();
      } catch (err) {
        showError(err);
      } finally {
        busy = false;
        setConnecting("");
        dialog.removeAttribute("aria-busy");
      }
    };
  }
  function button(parent, label, fn) {
    const b = element("button", label);
    b.type = "button";
    b.onclick = action(fn);
    parent.append(b);
    return b;
  }
  function edit(p) {
    stopScan();
    add.hidden = true;
    devices.hidden = true;
    editing = p;
    alias.value = p?.alias || "";
    address.value = p?.origin || "";
    address.readOnly = !!p;
    token.value = "";
    if (backToPairLink) backToPairLink.hidden = !!p;
    form.querySelector("button").textContent = p ? webTr("Save & connect", "保存并连接") : webTr("Add & connect", "添加并连接");
    form.hidden = false;
  }
  function addNode() {
    form.hidden = true;
    devices.hidden = true;
    add.hidden = false;
    code.focus();
  }
  async function manageDevices() {
    const { runtime } = current;
    const response = await runtime.request("/api/devices");
    if (!response.ok) throw Error(webTr("Unable to load authorized devices", "无法读取授权设备列表"));
    devices.replaceChildren(element("h3", webTr("Authorized devices", "授权设备")));
    for (const device of await response.json()) {
      const row = element(
        "p",
        (device.label || "Web") +
          " · " +
          device.device_id.slice(-8) +
          (device.revoked_at ? webTr(" · Revoked", " · 已撤销") : ""),
      );
      if (!device.revoked_at)
        button(row, webTr("Revoke", "撤销"), async () => {
          if (!confirm(webTr("Revoke " + device.device_id + "?", "确认撤销 " + device.device_id + "？"))) return;
          const r = await runtime.request("/api/devices/" + device.device_id, { method: "DELETE" });
          if (!r.ok) throw Error(webTr("Unable to revoke device; refresh and try again", "无法撤销设备，请刷新列表后重试"));
          await manageDevices();
        });
      devices.append(row);
    }
    button(devices, webTr("Invite new device", "邀请新设备"), async () => {
      const r = await runtime.request("/api/pairings", { method: "POST" });
      if (!r.ok) throw Error(webTr("Unable to generate a pairing code right now", "暂时无法生成配对码"));
      const output = element("p", webTr("The new device will receive full access. Only share this pairing code with a trusted device.", "新设备将获得完整权限。请仅向可信设备分享此配对码。"));
      output.append(element("br", ""), element("code", (await r.json()).code));
      devices.append(output);
      setTimeout(() => output.remove(), 300000);
    });
    devices.hidden = false;
  }
  async function manage() {
    applyNodesDialogLocale(document);
    stopScan();
    devices.replaceChildren();
    const rows = (await profiles.run((s) => s.getAll(), "readonly")).filter((p) => p.node_id);
    close.hidden = !current;
    const isEmpty = !rows.length;
    if (emptyNotice) emptyNotice.hidden = !isEmpty;
    if (isEmpty) dialog.dataset.onboarding = "1";
    else delete dialog.dataset.onboarding;
    if (titleEl) titleEl.textContent = isEmpty ? webTr("Connect your machine", "连接你的机器") : webTr("Loom Nodes", "Loom 节点");
    list.replaceChildren();
    for (const p of rows) {
      const selected = current?.runtime.profile.node_id === p.node_id;
      const runtime = current?.runtime;
      const row = element("div", "");
      const connect = element("button", "");
      connect.type = "button";
      connect.onclick = action(() => activate(p));
      const titleRow = element("span", "", "node-title");
      const dotClass = selected
        ? runtime?.status === "connecting"
          ? "wait"
          : pathLabel(runtime?.status)
            ? "ok"
            : "err"
        : "";
      titleRow.append(element("span", "", "node-dot" + (dotClass ? " " + dotClass : "")));
      titleRow.append(document.createTextNode(p.alias));
      if (selected) titleRow.append(element("span", webTr("Current", "当前"), "node-badge"));
      connect.append(titleRow, element("small", formatNodeSubtitle(p, selected, runtime)));
      row.append(connect);

      const actions = element("span", "", "node-actions");
      if (selected && isPaired(p)) button(actions, webTr("Devices", "管理设备"), manageDevices);
      if (isPaired(p))
        button(actions, webTr("Rename", "更名"), async () => {
          const alias = prompt(webTr("Node name", "节点名称"), p.alias)?.trim().slice(0, 48);
          if (alias) await profiles.updateProfile(p, row => ({ ...row, alias }));
          await manage();
        });
      else
        button(actions, webTr("Edit", "编辑"), () => {
          edit(p);
          alias.focus();
        });
      if (isPaired(p) && p.signal_url.startsWith("wss://")) {
        button(actions, webTr("Fallback URL", "备用地址"), async () => {
          const raw = prompt(webTr("Fallback HTTPS URL (e.g. https://loom.example.com, leave blank to clear)", "备用 HTTPS 兜底地址（如 https://loom.example.com，留空清除）"), p.fallback_url || "");
          if (raw === null) return;
          const norm = normalizeFallbackUrl(raw);
          if (norm && !fallbackUrlValid(norm)) throw Error(webTr("Fallback HTTPS URL must be an https:// origin without a path", "备用 HTTPS 地址需为不含路径的 https:// 域名"));
          await profiles.updateProfile(p, row => ({ ...row, fallback_url: norm }));
          if (current?.runtime.profile.device_id === p.device_id && current.runtime.profile.node_id === p.node_id) {
            current.runtime.setFallbackUrl(norm);
            if (current.runtime.status === "offline") current.runtime.retryNow();
          }
          await manage();
        });
        button(actions, webTr("Signaling", "信令"), async () => {
          const url = prompt(webTr("Custom WSS URL (the node's pinned public key is still verified)", "自建 WSS 地址（连接时仍会核对原节点公钥）"), p.signal_url)?.trim();
          if (!url) return;
          if (!url.startsWith("wss://")) throw Error(webTr("A wss:// URL is required", "需要 WSS 地址"));
          const stuns = prompt(webTr("STUN URLs, comma-separated", "STUN 地址，多个用逗号分隔"), p.stun_urls.join(","));
          if (stuns === null) return;
          await activate({
            ...p,
            signal_url: url,
            stun_urls: stuns
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          });
        });
      }
      const delBtn = button(actions, webTr("Delete", "删除"), async () => {
        if (!confirm(webTr("Delete local drafts, outbox, and cache for “" + p.alias + "”?", "删除「" + p.alias + "」的本机草稿、发件箱和缓存？"))) return;
        await invalidate(p, true);
      });
      delBtn.dataset.del = "1";
      row.append(actions);
      list.append(row);
    }
    form.hidden = true;
    add.hidden = !!rows.length;
    devices.hidden = true;
    const footer = element("p", "", "node-footer");
    if (rows.length) {
      const addBtn = button(footer, webTr("+ Add node", "＋ 添加节点"), addNode);
      addBtn.dataset.addNode = "1";
    }
    if (current) {
      const outBtn = button(footer, webTr("Sign out of node", "退出节点"), () => invalidate(current.runtime.profile, false));
      outBtn.dataset.logout = "1";
    }
    if (footer.childNodes.length) list.append(footer);
    if (sessionStorage.getItem("loom.ui.resume")) {
      button(list, webTr("Export legacy unassigned drafts", "导出旧版未归属草稿"), () => {
        const a = element("a", "");
        a.href = URL.createObjectURL(
          new Blob([sessionStorage.getItem("loom.ui.resume")], { type: "application/json" }),
        );
        a.download = "loom-drafts-legacy.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      });
      button(list, webTr("Discard legacy drafts", "丢弃旧版草稿"), () => {
        if (confirm(webTr("Delete legacy drafts?", "删除旧版草稿？"))) {
          sessionStorage.removeItem("loom.ui.resume");
          return manage();
        }
      });
    }
    if (localStorage.getItem("loom.outbox")) {
      button(list, webTr("Export legacy unassigned outbox", "导出旧版未归属发件箱"), () => {
        const a = element("a", "");
        a.href = URL.createObjectURL(
          new Blob([localStorage.getItem("loom.outbox")], { type: "application/json" }),
        );
        a.download = "loom-outbox-legacy.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      });
      button(list, webTr("Discard legacy outbox", "丢弃旧版发件箱"), () => {
        if (confirm(webTr("Delete legacy outbox?", "删除旧版发件箱？"))) {
          localStorage.removeItem("loom.outbox");
          return manage();
        }
      });
    }
    boot?.classList.add("done");
    if (!dialog.open) dialog.showModal();
  }
  function detach() {
    if (current) {
      const old = current;
      current = null;
      old.runtime.close();
      old.dispose();
    }
    sessionStorage.setItem(activeKey, "");
    history.replaceState(null, "", location.pathname);
    close.hidden = true;
  }
  async function persistCurrent() {
    const previous = current;
    previous.runtime.frozen = true;
    try {
      await previous.persist();
    } catch (err) {
      previous.runtime.frozen = false;
      throw Error(webTr("Unable to save local drafts; kept the current node active. Please check storage space.", "无法保存本机草稿，已保留当前节点。请检查存储空间。"));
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
        req.onblocked = () => showError(Error(webTr("Close other tabs using this node first", "请关闭仍占用该节点的标签页")));
      });
    }
    await manage();
  }
  async function mountWithRuntime(p, runtime, credential, online) {
    if (current) {
      await persistCurrent();
      detach();
    }
    runtime.check();
    const warning = document.getElementById("storage-warning");
    const storageStatus = (err) => {
      if (runtime.signal.aborted) return;
      warning.textContent = err ? webTr("Local save failed; keep this page open and check browser storage space.", "本机保存失败，请保留此页面并检查浏览器存储空间。") : "";
      if (err) console.warn("Loom local save failed", err);
    };
    runtime.signal.addEventListener(
      "abort",
      () => {
        warning.textContent = "";
      },
      { once: true },
    );
    const partition = await openPartition(runtime);
    const persistProfileOnline = caps => profiles.updateProfile(p, latest => {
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
    const mounted = await mount(runtime, partition, {
      storageStatus,
      manage: action(manage),
      logout: action(() => invalidate(p, false)),
      report: (err) => {
        if (!runtime.signal.aborted) showError(err);
      },
    });
    current = { runtime, ...mounted };
    runtime.check();
    await saveDurableActive(p.node_id);
    close.hidden = false;
    token.value = "";
    clearRecovery();
    dialog.close();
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
    setConnecting(webTr("Connecting to “" + p.alias + "”…", "正在连接「" + p.alias + "」…"));
    try {
      if (isPaired(p) && (!credential?.signing || !credential?.decrypt))
        throw Error(webTr("Local device key is unavailable; please pair again", "本机设备密钥不可用，请重新配对"));
      await runtime.connect(credential, initial, controller.signal);
      if (pendingAbort === controller) pendingAbort = null;
      await mountWithRuntime(p, runtime, credential, true);
    } catch (err) {
      if (pendingAbort === controller) pendingAbort = null;
      runtime.close();
      if (current?.runtime === runtime) detach();
      await manage();
      if (err?.code === "CANCELLED") return;
      if (!isPaired(p) && err?.code === "AUTH") {
        edit(p);
        token.focus();
      } else if (err?.code === "REVOKED") {
        await profiles.run((s) => s.delete(keyRef(p)));
      }
      showRecovery(p, err);
      throw err;
    }
  }
  if (copyInstallBtn && installCmdEl) {
    copyInstallBtn.onclick = async () => {
      const cmd = (installCmdEl.textContent || "").trim();
      if (!cmd) return;
      let ok = false;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(cmd);
          ok = true;
        }
      } catch {}
      if (!ok) {
        try {
          const ta = document.createElement("textarea");
          ta.value = cmd;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          dialog.append(ta);
          ta.select();
          ok = document.execCommand("copy");
          ta.remove();
        } catch {}
      }
      if (ok) {
        clearTimeout(copyResetTimer);
        copyInstallBtn.textContent = webTr("Copied", "已复制");
        copyInstallBtn.dataset.copied = "1";
        copyResetTimer = setTimeout(() => {
          copyInstallBtn.textContent = webTr("Copy", "复制");
          delete copyInstallBtn.dataset.copied;
        }, 1800);
      }
    };
  }
  if (backToPairLink) {
    backToPairLink.onclick = (e) => {
      e.preventDefault();
      addNode();
    };
  }
  add.querySelector("[data-legacy]").onclick = action(() => {
    edit(null);
    alias.focus();
  });
  scan.onclick = action(async () => {
    if (video.srcObject) {
      stopScan();
      return;
    }
    if (!window.BarcodeDetector || !navigator.mediaDevices) throw Error(webTr("QR scanning is not supported in this browser; paste the pairing code instead", "浏览器无法扫码，请粘贴配对码"));
    const reader = new BarcodeDetector({ formats: ["qr_code"] });
    video.srcObject = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
    });
    if (!dialog.open) {
      stopScan();
      return;
    }
    video.hidden = false;
    scan.textContent = webTr("Stop scanning", "停止扫码");
    try {
      await video.play();
    } catch (err) {
      stopScan();
      throw err;
    }
    const tick = async () => {
      if (!video.srcObject) return;
      try {
        const hit = (await reader.detect(video))[0];
        if (!video.srcObject) return;
        if (hit) {
          stopScan();
          await invitation(hit.rawValue);
          code.value = hit.rawValue;
          name.focus();
          return;
        }
        setTimeout(tick, 150);
      } catch (e) {
        stopScan();
        showError(e);
      }
    };
    tick();
  });
  const pair = action(async () => {
    stopScan();
    const invite = await invitation(code.value);
    const manualFb = normalizeFallbackUrl(fallbackInput?.value || "");
    if (manualFb && !fallbackUrlValid(manualFb)) throw Error(webTr("Fallback HTTPS URL must be an https:// origin without a path", "备用 HTTPS 地址需为不含路径的 https:// 域名"));
    if (!confirm(webTr("Pair via " + new URL(invite.r).host + "? This device will be able to start workers, change settings, and manage other devices.", "通过 " + new URL(invite.r).host + " 配对？此设备可启动 Worker、修改设置和管理其他设备。"))) return;
    const keys = await storedKeys();
    const controller = new AbortController();
    pendingAbort = controller;
    setConnecting(webTr("Pairing node…", "正在配对节点…"));
    let peer;
    try {
      peer = await connectPeer({
        keys,
        invite,
        alias: name.value,
        fallback_url: manualFb,
        signal: controller.signal,
        stuns: stuns.value
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        stage: (text) => setConnecting(text + "…"),
        persist: async (p) => {
          if (await profiles.read(p.node_id)) throw Error(webTr("This node is already added; handle existing drafts and delete the old entry first", "该节点已添加，请先处理原节点的草稿并移除旧记录"));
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
    code.value = name.value = "";
    if (fallbackInput) fallbackInput.value = "";
    try {
      await activate(peer.profile, keys, peer);
    } catch (e) {
      peer.close();
      throw e;
    }
  });
  add.querySelector("[data-pair]").onclick = pair;
  code.onkeydown = (e) => {
    if (e.key === "Enter") pair(e);
  };
  form.onsubmit = action(async () => {
    const p = editing
      ? { ...editing, alias: alias.value.trim() || editing.alias }
      : directProfile(address.value, alias.value, shell);
    if (!editing) await profiles.write(p.node_id, p);
    if (
      p.origin.startsWith("http:") &&
      p.mode !== "embedded" &&
      token.value &&
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(p.origin).hostname) &&
      !confirm(webTr("HTTP sends tokens and workspace content in cleartext. Confirm this is a trusted network and continue?", "HTTP 会明文传输令牌和工作内容。确认这是可信网络并继续连接？"))
    )
      return;
    await activate(p, token.value.trim() || secrets.get(p.node_id) || "");
  });
  if (cancelBtn) {
    cancelBtn.onclick = () => cancelPending();
  }
  dialog.oncancel = (e) => {
    if (!current) {
      e.preventDefault();
      if (busy) cancelPending();
      return;
    }
    if (busy) cancelPending();
  };
  close.onclick = () => {
    if (!current) return;
    if (busy) cancelPending();
    dialog.close();
  };
  dialog.onclose = () => {
    clearTimeout(copyResetTimer);
    if (copyInstallBtn) {
      copyInstallBtn.textContent = webTr("Copy", "复制");
      delete copyInstallBtn.dataset.copied;
    }
    cancelPending();
    stopScan();
    code.value = "";
    if (fallbackInput) fallbackInput.value = "";
    devices.replaceChildren();
    token.value = "";
    error.textContent = "";
    clearRecovery();
  };
  window.addEventListener("storage", (event) => {
    if (!event.key?.startsWith("loom:closed:")) return;
    const id = event.key.slice("loom:closed:".length);
    secrets.delete(id);
    if (current?.runtime.profile.node_id === id) {
      const scope = current.runtime.scope;
      detach();
      for (const key of Object.keys(sessionStorage))
        if (key.startsWith(scope)) sessionStorage.removeItem(key);
      manage().catch(showError);
    } else if (dialog.open) manage().catch(showError);
  });
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key.toLowerCase() === "j" && (e.ctrlKey || e.metaKey) && e.shiftKey) action(manage)(e);
    },
    true,
  );
  const syncShellLocale = () => {
    applyNodesDialogLocale(document);
    if (dialog.open && !busy && profiles) {
      manage().catch(() => {});
    }
  };
  applyNodesDialogLocale(document);
  window.addEventListener("loom:langchange", syncShellLocale);
  window.addEventListener("languagechange", () => {
    try {
      if ((localStorage.getItem("loom.langPref") || "system") === "system") {
        if (window.__loomResolveLangChrome && window.__loomApplyLangChrome) {
          window.__loomApplyLangChrome(window.__loomResolveLangChrome().eff);
        } else {
          syncShellLocale();
        }
      }
    } catch {}
  });
  document.getElementById("open-nodes").onclick = action(manage);
  await action(async () => {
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
      return activateColdStart(coldTarget);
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
      if (p) return activateColdStart(p);
    }
    await manage();
  })();
}
