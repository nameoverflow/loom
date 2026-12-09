// Loom transparent WebRTC DataChannel P2P transport (progressive upgrade + instant CF Tunnel fallback).
// Loaded before Carafe boots so all `/api/*` REST calls, `/api/events` SSE streams, and `/api/artifacts/*`
// images automatically route over P2P once ICE+DTLS+SCTP connects, while keeping CF Tunnel as zero-wait fallback.
(function () {
  "use strict";
  if (typeof window === "undefined" || typeof window.fetch !== "function" || typeof window.RTCPeerConnection !== "function") {
    return;
  }

  const nativeFetch = window.fetch.bind(window);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const ICE_SERVERS = [
    { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.miwifi.com:3478", "stun:stun.l.google.com:19302"] },
  ];
  const CHUNK_SIZE = 32768;

  function isLocalHost(host) {
    if (!host) return true;
    const h = host.toLowerCase();
    if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".local")) return true;
    if (h.startsWith("192.168.") || h.startsWith("10.")) return true;
    const m = /^172\.(\d+)\./.exec(h);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n >= 16 && n <= 31) return true;
    }
    return false;
  }

  function resolveEnabled() {
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.get("p2p") === "0") return false;
      if (qs.get("p2p") === "1") return true;
    } catch (_) {}
    return !isLocalHost(location.hostname);
  }

  function encodeFrame(meta, payloadBytes) {
    const metaBytes = encoder.encode(JSON.stringify(meta));
    const plen = payloadBytes ? payloadBytes.byteLength : 0;
    const out = new Uint8Array(4 + metaBytes.byteLength + plen);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, metaBytes.byteLength, false);
    out.set(metaBytes, 4);
    if (plen > 0) out.set(payloadBytes, 4 + metaBytes.byteLength);
    return out;
  }

  function decodeFrame(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (u8.byteLength < 4) return null;
    const mlen = new DataView(u8.buffer, u8.byteOffset, 4).getUint32(0, false);
    if (mlen <= 0 || 4 + mlen > u8.byteLength) return null;
    const meta = JSON.parse(decoder.decode(u8.subarray(4, 4 + mlen)));
    const payload = u8.subarray(4 + mlen);
    return { meta, payload };
  }

  function parseSameOriginApiPath(input) {
    try {
      const raw = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : "");
      if (!raw) return null;
      const u = new URL(raw, location.href);
      if (u.origin !== location.origin) return null;
      if (!u.pathname.startsWith("/api/")) return null;
      if (u.pathname.startsWith("/api/p2p/")) return null;
      return u.pathname + u.search;
    } catch (_) {
      return null;
    }
  }

  let pc = null;
  let dc = null;
  let connecting = false;
  let nextReqId = 1;
  let pingTimer = null;
  let reconnectTimer = null;
  let reconnectDelayMs = 2000;
  let lastPongAt = 0;

  const pendingReqs = new Map();
  const state = {
    enabled: resolveEnabled(),
    mode: "local", // "local" | "relay" | "connecting" | "p2p"
    rttMs: null,
    peerId: "",
    srflx: "",
    p2pRequests: 0,
    relayRequests: 0,
    lastError: "",
  };

  function failAllPending(reason) {
    for (const [id, entry] of pendingReqs.entries()) {
      pendingReqs.delete(id);
      if (!entry.headersReceived) {
        entry.rejectHeaders(new Error(reason));
      } else if (entry.controller) {
        try { entry.controller.error(new Error(reason)); } catch (_) {}
      }
    }
  }

  const statusListeners = new Set();

  function mappedChannel() {
    if (state.mode === "p2p") return "p2p-webrtc";
    return state.mode || "local";
  }

  function notifyStatus() {
    const channel = mappedChannel();
    const rttMs = typeof state.rttMs === "number" && isFinite(state.rttMs) ? Math.round(state.rttMs) : -1;
    for (const fn of statusListeners) {
      try { fn(channel, rttMs); } catch (_) {}
    }
  }

  function teardown(reason, scheduleRetry) {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (dc) {
      try { dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null; dc.close(); } catch (_) {}
      dc = null;
    }
    if (pc) {
      try { pc.oniceconnectionstatechange = pc.onconnectionstatechange = null; pc.close(); } catch (_) {}
      pc = null;
    }
    connecting = false;
    state.mode = state.enabled ? "relay" : "local";
    state.rttMs = null;
    if (reason) state.lastError = reason;
    notifyStatus();
    failAllPending(reason || "p2p closed");
    if (scheduleRetry && state.enabled && !document.hidden) {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const wait = reconnectDelayMs;
      reconnectDelayMs = Math.min(30000, Math.round(reconnectDelayMs * 1.6));
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, wait);
    }
  }

  function handleMessage(ev) {
    let parsed;
    try {
      parsed = decodeFrame(ev.data);
    } catch (_) {
      return;
    }
    if (!parsed || !parsed.meta) return;
    const { meta, payload } = parsed;
    if (meta.t === "pong") {
      lastPongAt = Date.now();
      if (typeof meta.ts === "number") state.rttMs = Math.max(0, lastPongAt - meta.ts);
      notifyStatus();
      return;
    }
    const entry = pendingReqs.get(meta.id);
    if (!entry) return;
    if (meta.t === "res") {
      entry.headersReceived = true;
      const hdrs = new Headers();
      if (meta.headers && typeof meta.headers === "object") {
        for (const [k, v] of Object.entries(meta.headers)) {
          if (typeof v === "string") {
            try { hdrs.set(k, v); } catch (_) {}
          }
        }
      }
      const status = meta.status || 200;
      const isNullBody = status === 101 || status === 204 || status === 205 || status === 304;
      const enc = (hdrs.get("content-encoding") || "").toLowerCase();
      const canGunzip = !isNullBody && enc.includes("gzip") && typeof DecompressionStream === "function";
      if (canGunzip) {
        hdrs.delete("content-encoding");
        hdrs.delete("content-length");
      }
      hdrs.set("X-Loom-Transport", "p2p");
      if (isNullBody) {
        entry.resolveHeaders(new Response(null, { status, headers: hdrs }));
      } else {
        const stream = new ReadableStream({
          start(controller) {
            entry.controller = controller;
          },
          cancel() {
            pendingReqs.delete(meta.id);
            if (dc && dc.readyState === "open") {
              try { dc.send(encodeFrame({ t: "abort", id: meta.id })); } catch (_) {}
            }
          },
        });
        const resBody = canGunzip ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
        entry.resolveHeaders(new Response(resBody, { status, headers: hdrs }));
      }
    } else if (meta.t === "res_c") {
      if (entry.controller && payload && payload.byteLength > 0) {
        try { entry.controller.enqueue(new Uint8Array(payload)); } catch (_) {}
      }
    } else if (meta.t === "res_e") {
      pendingReqs.delete(meta.id);
      if (entry.controller) {
        try { entry.controller.close(); } catch (_) {}
      }
    } else if (meta.t === "err") {
      pendingReqs.delete(meta.id);
      const err = new Error(meta.message || "p2p upstream error");
      if (!entry.headersReceived) entry.rejectHeaders(err);
      else if (entry.controller) {
        try { entry.controller.error(err); } catch (_) {}
      }
    }
  }

  async function gatherOffer(conn) {
    const offer = await conn.createOffer();
    await conn.setLocalDescription(offer);
    if (conn.iceGatheringState === "complete") return conn.localDescription.sdp;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        conn.removeEventListener("icegatheringstatechange", onState);
        conn.removeEventListener("icecandidate", onCand);
        resolve();
      };
      const timer = setTimeout(finish, 1500);
      const onState = () => { if (conn.iceGatheringState === "complete") finish(); };
      const onCand = (e) => {
        if (!e.candidate) finish();
      };
      conn.addEventListener("icegatheringstatechange", onState);
      conn.addEventListener("icecandidate", onCand);
    });
    return conn.localDescription.sdp;
  }

  async function connect() {
    if (!state.enabled || connecting) return;
    if (dc && dc.readyState === "open") return;
    connecting = true;
    state.mode = "connecting";
    notifyStatus();
    try {
      const conn = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      pc = conn;
      const chan = conn.createDataChannel("loom-http", { ordered: true });
      chan.binaryType = "arraybuffer";
      dc = chan;

      conn.oniceconnectionstatechange = () => {
        if (conn !== pc) return;
        const st = conn.iceConnectionState;
        if (st === "failed" || st === "closed") teardown("ice " + st, true);
      };
      chan.onmessage = handleMessage;
      chan.onclose = () => { if (chan === dc) teardown("datachannel closed", true); };
      chan.onerror = () => { if (chan === dc) teardown("datachannel error", true); };
      chan.onopen = () => {
        if (chan !== dc) return;
        connecting = false;
        reconnectDelayMs = 2000;
        state.mode = "p2p";
        state.lastError = "";
        lastPongAt = Date.now();
        notifyStatus();
        try { chan.send(encodeFrame({ t: "ping", ts: Date.now() })); } catch (_) {}
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (!dc || dc.readyState !== "open") return;
          if (Date.now() - lastPongAt > 35000) {
            teardown("p2p ping timeout", true);
            return;
          }
          try { dc.send(encodeFrame({ t: "ping", ts: Date.now() })); } catch (_) {}
        }, 12000);
      };

      const offerSdp = await gatherOffer(conn);
      if (conn !== pc) return;
      const sigRes = await nativeFetch("/api/p2p/signal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "offer", sdp: offerSdp }),
        cache: "no-store",
      });
      if (!sigRes.ok) {
        teardown("signal HTTP " + sigRes.status, true);
        return;
      }
      const ans = await sigRes.json();
      if (conn !== pc || !ans || !ans.sdp) {
        teardown("invalid signal answer", true);
        return;
      }
      state.peerId = ans.peerId || "";
      state.srflx = ans.srflx || "";
      await conn.setRemoteDescription({ type: "answer", sdp: ans.sdp });

      // Bound handshake wait so symmetric NAT falls back cleanly without hanging
      setTimeout(() => {
        if (conn === pc && (!dc || dc.readyState !== "open")) {
          teardown("ice connect timeout", true);
        }
      }, 6500);
    } catch (err) {
      teardown(String(err || "p2p connect error"), true);
    }
  }

  async function p2pFetch(path, init) {
    const method = ((init && init.method) || "GET").toUpperCase();
    const hdrObj = {};
    if (init && init.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => { hdrObj[k] = v; });
    }
    const acceptHdr = String(hdrObj["accept"] || "").toLowerCase();
    if (typeof DecompressionStream === "function" && !hdrObj["accept-encoding"] && !acceptHdr.includes("text/event-stream")) {
      hdrObj["accept-encoding"] = "gzip";
    }
    let bodyBytes = null;
    if (init && init.body != null && method !== "GET" && method !== "HEAD") {
      if (typeof init.body === "string") {
        bodyBytes = encoder.encode(init.body);
      } else if (init.body instanceof Uint8Array) {
        bodyBytes = init.body;
      } else if (init.body instanceof ArrayBuffer) {
        bodyBytes = new Uint8Array(init.body);
      } else if (typeof Blob !== "undefined" && init.body instanceof Blob) {
        bodyBytes = new Uint8Array(await init.body.arrayBuffer());
      } else {
        bodyBytes = encoder.encode(String(init.body));
      }
    }

    if (!dc || dc.readyState !== "open") {
      throw new Error("p2p not open");
    }

    const reqId = nextReqId++;
    const signal = init && init.signal;
    if (signal && signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    return new Promise((resolveHeaders, rejectHeaders) => {
      const entry = { headersReceived: false, resolveHeaders, rejectHeaders, controller: null };
      pendingReqs.set(reqId, entry);

      const onAbort = () => {
        pendingReqs.delete(reqId);
        if (dc && dc.readyState === "open") {
          try { dc.send(encodeFrame({ t: "abort", id: reqId })); } catch (_) {}
        }
        if (!entry.headersReceived) rejectHeaders(new DOMException("Aborted", "AbortError"));
        else if (entry.controller) {
          try { entry.controller.error(new DOMException("Aborted", "AbortError")); } catch (_) {}
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      try {
        const totalLen = bodyBytes ? bodyBytes.byteLength : 0;
        if (totalLen <= CHUNK_SIZE) {
          dc.send(encodeFrame({ t: "req", id: reqId, method, path, headers: hdrObj, end: true }, bodyBytes));
        } else {
          let off = 0;
          dc.send(encodeFrame(
            { t: "req", id: reqId, method, path, headers: hdrObj, end: false },
            bodyBytes.subarray(0, CHUNK_SIZE)
          ));
          off = CHUNK_SIZE;
          while (off < totalLen) {
            const end = Math.min(totalLen, off + CHUNK_SIZE);
            dc.send(encodeFrame({ t: "req_c", id: reqId }, bodyBytes.subarray(off, end)));
            off = end;
          }
          dc.send(encodeFrame({ t: "req_e", id: reqId }));
        }
      } catch (err) {
        pendingReqs.delete(reqId);
        rejectHeaders(err);
      }
    });
  }

  window.fetch = function (input, init) {
    const apiPath = state.enabled ? parseSameOriginApiPath(input) : null;
    const isLightProbe = apiPath && (apiPath.startsWith("/api/state") || apiPath.startsWith("/api/version") || apiPath.startsWith("/api/health"));
    if (apiPath && dc && dc.readyState === "open") {
      state.p2pRequests++;
      return p2pFetch(apiPath, init).catch((err) => {
        if (err && err.name === "AbortError") throw err;
        // Seamless automatic fallback to CF Tunnel HTTP!
        state.relayRequests++;
        return nativeFetch(input, init);
      });
    }
    if (apiPath) state.relayRequests++;
    if (isLightProbe || (!state.enabled && typeof input === "string" && (input.startsWith("/api/state") || input.startsWith("/api/version") || input.startsWith("/api/health")))) {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      return nativeFetch(input, init).then((res) => {
        if (res && (res.ok || res.status === 304) && state.mode !== "p2p") {
          const dt = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
          state.rttMs = Math.max(0, Math.round(dt));
          notifyStatus();
        }
        return res;
      });
    }
    return nativeFetch(input, init);
  };

  window.__loomP2P = {
    state,
    isReady: () => !!(dc && dc.readyState === "open"),
    getStatus: () => ({
      channel: mappedChannel(),
      rttMs: typeof state.rttMs === "number" && isFinite(state.rttMs) ? Math.round(state.rttMs) : -1,
    }),
    onStatus: (fn) => {
      if (typeof fn !== "function") return () => {};
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    reconnect: () => { teardown("manual reconnect", false); reconnectDelayMs = 2000; connect(); },
    disable: () => { state.enabled = false; teardown("disabled", false); },
    nativeFetch,
  };

  if (state.enabled) {
    state.mode = "relay";
    notifyStatus();
    // Start P2P handshake in background immediately after first paint/boot tick
    setTimeout(connect, 150);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.enabled) {
        if (!dc || dc.readyState !== "open") {
          reconnectDelayMs = 2000;
          connect();
        } else {
          try { dc.send(encodeFrame({ t: "ping", ts: Date.now() })); } catch (_) {}
        }
      }
    });
    window.addEventListener("online", () => {
      if (state.enabled && (!dc || dc.readyState !== "open")) {
        reconnectDelayMs = 2000;
        connect();
      }
    });
  }
})();
