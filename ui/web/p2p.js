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
  const BUFFER_LOW_WATER = 262144;
  const BUFFER_HIGH_WATER = 1048576;
  const BUFFER_WAIT_TIMEOUT_MS = 10000;
  const LARGE_BODY_THRESHOLD = 65536;
  const TTFB_TIMEOUT_SMALL_MS = 4500;
  const TTFB_TIMEOUT_LARGE_MS = 15000;
  const BODY_IDLE_TIMEOUT_MS = 12000;
  const BUFFERED_BODY_TIMEOUT_MS = 20000;
  const BUFFERED_API_MAX_BYTES = 16777216;
  const MAX_CONSECUTIVE_TTFB_TIMEOUTS = 2;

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
  let consecutiveTtfbTimeouts = 0;

  const pendingReqs = new Map();
  const pendingSendWaiters = new Set();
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
    for (const abortWaiter of Array.from(pendingSendWaiters)) {
      try { abortWaiter(new Error(reason)); } catch (_) {}
    }
    pendingSendWaiters.clear();
    for (const [id, entry] of pendingReqs.entries()) {
      pendingReqs.delete(id);
      if (entry.clearTtfb) entry.clearTtfb();
      if (entry.clearBodyTimers) entry.clearBodyTimers();
      if (entry.cleanupAbort) entry.cleanupAbort();
      if (!entry.headersResolved) {
        entry.rejectHeaders(new Error(reason));
      } else if (entry.controller) {
        try { entry.controller.error(new Error(reason)); } catch (_) {}
      }
    }
  }

  const statusListeners = new Set();
  let lastNotifiedChannel = "";
  let lastNotifiedRtt = -1;

  function mappedChannel() {
    if (state.mode === "p2p") return "p2p-webrtc";
    return state.mode || "local";
  }

  function notifyStatus(force) {
    const channel = mappedChannel();
    const rttMs = typeof state.rttMs === "number" && isFinite(state.rttMs) ? Math.round(state.rttMs) : -1;
    if (!force && channel === lastNotifiedChannel && (rttMs === lastNotifiedRtt || Math.abs(rttMs - lastNotifiedRtt) < 5)) {
      return;
    }
    lastNotifiedChannel = channel;
    lastNotifiedRtt = rttMs;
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
    consecutiveTtfbTimeouts = 0;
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

  function concatUint8Arrays(chunks, totalBytes) {
    const out = new Uint8Array(totalBytes);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return out;
  }

  async function finalizeBufferedResponse(entry) {
    try {
      const chunks = entry.bufferedChunks || [];
      const totalBytes = entry.bufferedBytes || 0;
      let bodyBytes;
      if (entry.bufferedGunzip && totalBytes > 0 && typeof DecompressionStream === "function") {
        const src = new ReadableStream({
          start(controller) {
            for (let i = 0; i < chunks.length; i++) {
              if (chunks[i].byteLength > 0) controller.enqueue(chunks[i]);
            }
            controller.close();
          },
        });
        const buf = await new Response(src.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        bodyBytes = new Uint8Array(buf);
      } else {
        bodyBytes = concatUint8Arrays(chunks, totalBytes);
      }
      if (!entry.aborted) {
        entry.headersResolved = true;
        entry.resolveHeaders(new Response(bodyBytes, { status: entry.status, headers: entry.headers }));
      }
    } catch (err) {
      if (!entry.aborted && !entry.headersResolved) {
        entry.rejectHeaders(err instanceof Error ? err : new Error(String(err || "p2p body decode error")));
      }
    }
  }

  function promoteBufferedToStream(entry, reqId) {
    entry.buffering = false;
    const prevChunks = entry.bufferedChunks || [];
    entry.bufferedChunks = null;
    entry.bufferedBytes = 0;
    const canGunzip = !!entry.bufferedGunzip;
    const stream = new ReadableStream({
      start(controller) {
        entry.controller = controller;
        for (let i = 0; i < prevChunks.length; i++) {
          if (prevChunks[i].byteLength > 0) controller.enqueue(prevChunks[i]);
        }
      },
      cancel() {
        pendingReqs.delete(reqId);
        if (entry.clearBodyTimers) entry.clearBodyTimers();
        if (entry.cleanupAbort) entry.cleanupAbort();
        if (dc && dc.readyState === "open") {
          try { dc.send(encodeFrame({ t: "abort", id: reqId })); } catch (_) {}
        }
      },
    });
    const resBody = canGunzip ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
    entry.headersResolved = true;
    entry.resolveHeaders(new Response(resBody, { status: entry.status, headers: entry.headers }));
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
      consecutiveTtfbTimeouts = 0;
      if (typeof meta.ts === "number") state.rttMs = Math.max(0, lastPongAt - meta.ts);
      notifyStatus(false);
      return;
    }
    const entry = pendingReqs.get(meta.id);
    if (!entry) return;
    if (meta.t === "res") {
      if (entry.clearTtfb) entry.clearTtfb();
      consecutiveTtfbTimeouts = 0;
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
      entry.status = status;
      entry.headers = hdrs;
      if (isNullBody) {
        pendingReqs.delete(meta.id);
        if (entry.clearBodyTimers) entry.clearBodyTimers();
        if (entry.cleanupAbort) entry.cleanupAbort();
        entry.headersResolved = true;
        entry.resolveHeaders(new Response(null, { status, headers: hdrs }));
      } else if (entry.bufferForFallback) {
        entry.buffering = true;
        entry.bufferedGunzip = canGunzip;
        entry.bufferedChunks = [];
        entry.bufferedBytes = 0;
        if (entry.armBodyTimers) entry.armBodyTimers();
      } else {
        const stream = new ReadableStream({
          start(controller) {
            entry.controller = controller;
          },
          cancel() {
            pendingReqs.delete(meta.id);
            if (entry.clearBodyTimers) entry.clearBodyTimers();
            if (entry.cleanupAbort) entry.cleanupAbort();
            if (dc && dc.readyState === "open") {
              try { dc.send(encodeFrame({ t: "abort", id: meta.id })); } catch (_) {}
            }
          },
        });
        const resBody = canGunzip ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
        if (entry.armBodyTimers) entry.armBodyTimers();
        entry.headersResolved = true;
        entry.resolveHeaders(new Response(resBody, { status, headers: hdrs }));
      }
    } else if (meta.t === "res_c") {
      if (entry.touchBodyActivity) entry.touchBodyActivity();
      if (payload && payload.byteLength > 0) {
        const copy = new Uint8Array(payload);
        if (entry.buffering) {
          entry.bufferedChunks.push(copy);
          entry.bufferedBytes += copy.byteLength;
          if (entry.bufferedBytes > BUFFERED_API_MAX_BYTES) {
            promoteBufferedToStream(entry, meta.id);
          }
        } else if (entry.controller) {
          try { entry.controller.enqueue(copy); } catch (_) {}
        }
      }
    } else if (meta.t === "res_e") {
      pendingReqs.delete(meta.id);
      if (entry.clearBodyTimers) entry.clearBodyTimers();
      if (entry.cleanupAbort) entry.cleanupAbort();
      if (entry.buffering) {
        entry.buffering = false;
        finalizeBufferedResponse(entry);
      } else if (entry.controller) {
        try { entry.controller.close(); } catch (_) {}
      }
    } else if (meta.t === "err") {
      pendingReqs.delete(meta.id);
      if (entry.clearTtfb) entry.clearTtfb();
      if (entry.clearBodyTimers) entry.clearBodyTimers();
      if (entry.cleanupAbort) entry.cleanupAbort();
      const err = new Error(meta.message || "p2p upstream error");
      if (!entry.headersResolved) entry.rejectHeaders(err);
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
      try { chan.bufferedAmountLowThreshold = BUFFER_LOW_WATER; } catch (_) {}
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
        consecutiveTtfbTimeouts = 0;
        try { chan.bufferedAmountLowThreshold = BUFFER_LOW_WATER; } catch (_) {}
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

  function isIdempotentP2pRequest(method, path, bodyBytes) {
    const m = String(method || "GET").toUpperCase();
    if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
    const rawPath = String(path || "");
    const qIdx = rawPath.indexOf("?");
    const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
    if (pathname.startsWith("/api/uploads/") && (m === "PUT" || m === "DELETE")) {
      return true;
    }
    if (m === "POST" && (pathname === "/api/chat" || /^\/api\/tasks\/[^/]+\/message$/.test(pathname))) {
      if (!bodyBytes || bodyBytes.byteLength === 0) return false;
      try {
        const parsed = JSON.parse(decoder.decode(bodyBytes));
        return Boolean(parsed && typeof parsed.client_msg_id === "string" && parsed.client_msg_id.length > 0);
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  function waitForBufferLow(chan, signal, timeoutMs) {
    if (!chan || chan !== dc || chan.readyState !== "open") {
      return Promise.reject(new Error("p2p not open"));
    }
    if (signal && signal.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    if (typeof chan.bufferedAmount !== "number" || chan.bufferedAmount < BUFFER_HIGH_WATER) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      let poll = null;
      const useListeners = typeof chan.addEventListener === "function" && typeof chan.removeEventListener === "function";
      const prevOnLow = !useListeners ? chan.onbufferedamountlow : null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (poll) { clearInterval(poll); poll = null; }
        pendingSendWaiters.delete(onTeardown);
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
        if (useListeners) {
          chan.removeEventListener("bufferedamountlow", onLow);
          chan.removeEventListener("close", onClosed);
          chan.removeEventListener("error", onClosed);
        } else if (chan.onbufferedamountlow === onLow) {
          chan.onbufferedamountlow = prevOnLow || null;
        }
      };
      const finishOk = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      const finishErr = (err) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      };
      const onLow = () => {
        if (!useListeners && typeof prevOnLow === "function") {
          try { prevOnLow.call(chan); } catch (_) {}
        }
        if (chan !== dc || chan.readyState !== "open") {
          finishErr(new Error("p2p closed during backpressure"));
        } else if (typeof chan.bufferedAmount !== "number" || chan.bufferedAmount < BUFFER_HIGH_WATER) {
          finishOk();
        }
      };
      const onClosed = () => finishErr(new Error("p2p closed during backpressure"));
      const onAbort = () => finishErr(new DOMException("Aborted", "AbortError"));
      const onTeardown = (err) => finishErr(err || new Error("p2p closed"));

      pendingSendWaiters.add(onTeardown);
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (useListeners) {
        chan.addEventListener("bufferedamountlow", onLow);
        chan.addEventListener("close", onClosed);
        chan.addEventListener("error", onClosed);
      } else {
        chan.onbufferedamountlow = onLow;
      }
      poll = setInterval(() => {
        if (chan !== dc || chan.readyState !== "open") {
          finishErr(new Error("p2p closed during backpressure"));
        } else if (typeof chan.bufferedAmount !== "number" || chan.bufferedAmount < BUFFER_HIGH_WATER) {
          finishOk();
        }
      }, 250);
      timer = setTimeout(() => {
        if (chan === dc && chan.readyState === "open" && typeof chan.bufferedAmount === "number" && chan.bufferedAmount < BUFFER_HIGH_WATER) {
          finishOk();
        } else {
          finishErr(new Error("p2p send buffer timeout"));
        }
      }, Math.max(500, timeoutMs || BUFFER_WAIT_TIMEOUT_MS));
    });
  }

  async function p2pFetch(path, init) {
    const method = ((init && init.method) || "GET").toUpperCase();
    const hdrObj = {};
    if (init && init.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => { hdrObj[k] = v; });
    }
    const acceptHdr = String(hdrObj["accept"] || "").toLowerCase();
    const rawPath = String(path || "");
    const qIdx = rawPath.indexOf("?");
    const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
    const isSse = acceptHdr.includes("text/event-stream") || pathname === "/api/events";
    if (typeof DecompressionStream === "function" && !hdrObj["accept-encoding"] && !isSse) {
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

    const chan = dc;
    if (!chan || chan.readyState !== "open") {
      throw new Error("p2p not open");
    }
    try { chan.bufferedAmountLowThreshold = BUFFER_LOW_WATER; } catch (_) {}

    const reqId = nextReqId++;
    const signal = init && init.signal;
    if (signal && signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const totalLen = bodyBytes ? bodyBytes.byteLength : 0;
    const ttfbMs = totalLen > LARGE_BODY_THRESHOLD ? TTFB_TIMEOUT_LARGE_MS : TTFB_TIMEOUT_SMALL_MS;
    const canFastFallback = isIdempotentP2pRequest(method, path, bodyBytes);
    const bufferForFallback = canFastFallback
      && !isSse
      && method === "GET"
      && !pathname.startsWith("/api/artifacts/")
      && !hdrObj["range"];

    return new Promise((resolveHeaders, rejectHeaders) => {
      let settled = false;
      let ttfbTimer = null;
      let bodyIdleTimer = null;
      let bodyTotalTimer = null;
      let sentHeader = false;
      let sentFull = false;
      const clearTtfb = () => {
        if (ttfbTimer) {
          clearTimeout(ttfbTimer);
          ttfbTimer = null;
        }
      };
      const clearBodyTimers = () => {
        if (bodyIdleTimer) {
          clearTimeout(bodyIdleTimer);
          bodyIdleTimer = null;
        }
        if (bodyTotalTimer) {
          clearTimeout(bodyTotalTimer);
          bodyTotalTimer = null;
        }
      };
      const failBodyTimeout = (reason) => {
        clearBodyTimers();
        pendingReqs.delete(reqId);
        if (entry.cleanupAbort) entry.cleanupAbort();
        if (chan === dc && chan.readyState === "open") {
          try { chan.send(encodeFrame({ t: "abort", id: reqId })); } catch (_) {}
        }
        consecutiveTtfbTimeouts++;
        const err = new Error(reason);
        if (!entry.headersResolved && !settled) {
          entry.rejectHeaders(err);
        } else if (entry.controller) {
          try { entry.controller.error(err); } catch (_) {}
        }
        if (consecutiveTtfbTimeouts >= MAX_CONSECUTIVE_TTFB_TIMEOUTS) {
          consecutiveTtfbTimeouts = 0;
          teardown(reason, true);
        }
      };
      const resetBodyIdleTimer = () => {
        if (isSse) return;
        if (bodyIdleTimer) clearTimeout(bodyIdleTimer);
        bodyIdleTimer = setTimeout(() => {
          bodyIdleTimer = null;
          failBodyTimeout("p2p body idle timeout");
        }, BODY_IDLE_TIMEOUT_MS);
      };
      const armBodyTimers = () => {
        if (isSse) return;
        resetBodyIdleTimer();
        if (bufferForFallback && !bodyTotalTimer) {
          bodyTotalTimer = setTimeout(() => {
            bodyTotalTimer = null;
            failBodyTimeout("p2p body total timeout");
          }, BUFFERED_BODY_TIMEOUT_MS);
        }
      };
      const entry = {
        headersReceived: false,
        headersResolved: false,
        aborted: false,
        bufferForFallback,
        buffering: false,
        bufferedGunzip: false,
        bufferedChunks: null,
        bufferedBytes: 0,
        status: 200,
        headers: null,
        resolveHeaders: (res) => {
          settled = true;
          clearTtfb();
          resolveHeaders(res);
        },
        rejectHeaders: (err) => {
          settled = true;
          clearTtfb();
          clearBodyTimers();
          if (err && typeof err === "object" && sentFull && !canFastFallback) {
            err.p2pNoReplay = true;
          }
          rejectHeaders(err);
        },
        clearTtfb,
        clearBodyTimers,
        armBodyTimers,
        touchBodyActivity: resetBodyIdleTimer,
        cleanupAbort: null,
        controller: null,
      };
      pendingReqs.set(reqId, entry);

      const onAbort = () => {
        entry.aborted = true;
        pendingReqs.delete(reqId);
        clearTtfb();
        clearBodyTimers();
        if (chan === dc && chan.readyState === "open") {
          try { chan.send(encodeFrame({ t: "abort", id: reqId })); } catch (_) {}
        }
        if (!entry.headersResolved && !settled) entry.rejectHeaders(new DOMException("Aborted", "AbortError"));
        else if (entry.controller) {
          try { entry.controller.error(new DOMException("Aborted", "AbortError")); } catch (_) {}
        }
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => {
          try { signal.removeEventListener("abort", onAbort); } catch (_) {}
        };
      }

      const armTtfbTimer = () => {
        if (isSse || !canFastFallback || settled || entry.headersReceived || ttfbTimer) return;
        ttfbTimer = setTimeout(() => {
          ttfbTimer = null;
          if (settled || entry.headersReceived) return;
          pendingReqs.delete(reqId);
          if (entry.cleanupAbort) entry.cleanupAbort();
          if (chan === dc && chan.readyState === "open") {
            try { chan.send(encodeFrame({ t: "abort", id: reqId })); } catch (_) {}
          }
          consecutiveTtfbTimeouts++;
          entry.rejectHeaders(new Error("p2p ttfb timeout"));
          if (consecutiveTtfbTimeouts >= MAX_CONSECUTIVE_TTFB_TIMEOUTS) {
            consecutiveTtfbTimeouts = 0;
            teardown("p2p ttfb timeout", true);
          }
        }, ttfbMs);
      };

      (async () => {
        try {
          if (totalLen <= CHUNK_SIZE) {
            await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
            if (settled || chan !== dc || chan.readyState !== "open") {
              throw new Error("p2p closed before send");
            }
            chan.send(encodeFrame({ t: "req", id: reqId, method, path, headers: hdrObj, end: true }, bodyBytes));
            sentHeader = true;
            sentFull = true;
            armTtfbTimer();
          } else {
            await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
            if (settled || chan !== dc || chan.readyState !== "open") {
              throw new Error("p2p closed before send");
            }
            chan.send(encodeFrame(
              { t: "req", id: reqId, method, path, headers: hdrObj, end: false },
              bodyBytes.subarray(0, CHUNK_SIZE)
            ));
            sentHeader = true;
            let off = CHUNK_SIZE;
            while (off < totalLen) {
              await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
              if (settled || chan !== dc || chan.readyState !== "open") {
                throw new Error("p2p closed while sending chunks");
              }
              const end = Math.min(totalLen, off + CHUNK_SIZE);
              chan.send(encodeFrame({ t: "req_c", id: reqId }, bodyBytes.subarray(off, end)));
              off = end;
            }
            await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
            if (settled || chan !== dc || chan.readyState !== "open") {
              throw new Error("p2p closed before req_e");
            }
            chan.send(encodeFrame({ t: "req_e", id: reqId }));
            sentFull = true;
            armTtfbTimer();
          }
        } catch (err) {
          pendingReqs.delete(reqId);
          clearTtfb();
          clearBodyTimers();
          if (entry.cleanupAbort) entry.cleanupAbort();
          if (sentHeader && chan === dc && chan.readyState === "open") {
            try { chan.send(encodeFrame({ t: "abort", id: reqId })); } catch (_) {}
          }
          if (!settled && !entry.headersResolved) {
            entry.rejectHeaders(err);
          }
        }
      })();
    });
  }

  window.fetch = function (input, init) {
    const apiPath = state.enabled ? parseSameOriginApiPath(input) : null;
    const isLightProbe = apiPath && (apiPath.startsWith("/api/state") || apiPath.startsWith("/api/version") || apiPath.startsWith("/api/health"));
    if (apiPath && dc && dc.readyState === "open") {
      state.p2pRequests++;
      return p2pFetch(apiPath, init).catch((err) => {
        if (err && (err.name === "AbortError" || err.p2pNoReplay)) throw err;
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
