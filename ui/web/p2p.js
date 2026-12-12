// Data plane only. The owner must supply its own channel. No discovery,
// reconnect or HTTP capability is available to this transport.
export function createDataChannelTransport(channel) {
  "use strict";
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const CHUNK_SIZE = 12288;
  const BUFFER_LOW_WATER = 65536;
  const BUFFER_HIGH_WATER = 262144;
  const BUFFER_WAIT_TIMEOUT_MS = 10000;
  const LARGE_BODY_THRESHOLD = 65536;
  const TTFB_TIMEOUT_SMALL_MS = 10000;
  const TTFB_TIMEOUT_LARGE_MS = 15000;
  const BODY_IDLE_TIMEOUT_MS = 30000;
  const BUFFERED_BODY_TIMEOUT_MS = 90000;
  const BUFFERED_API_MAX_BYTES = 16777216;

  function encodeFrame(meta, payloadBytes) {
    const metaBytes = encoder.encode(JSON.stringify(meta));
    const plen = payloadBytes ? payloadBytes.byteLength : 0;
    if (metaBytes.length > 4096 || 4 + metaBytes.length + plen > 16384) throw Error("oversize RPC frame");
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
    if (u8.length > 16384 || mlen > 4096 || mlen <= 0 || 4 + mlen > u8.byteLength) return null;
    const meta = JSON.parse(decoder.decode(u8.subarray(4, 4 + mlen)));
    const payload = u8.subarray(4 + mlen);
    return { meta, payload };
  }

  let dc = channel;
  let nextReqId = 1;
  let totalCredit = 262144;
  let nextHeader = Promise.resolve();
  const wake = new Set();
  function release(id, credit) {
    if (!dc || dc.readyState !== "open" || !credit) return;
    dc.send(encodeFrame({ t: "window", id, credit }));
    dc.send(encodeFrame({ t: "window", id: 0, credit }));
  }
  async function reserve(entry, n) {
    const end = Date.now() + 30000;
    while (totalCredit < n || entry.credit < n) {
      if (!dc || entry.aborted || Date.now() >= end) throw Error("send window closed");
      await new Promise((resolve) => {
        const resume = () => {
          clearTimeout(timer);
          wake.delete(resume);
          resolve();
        };
        const timer = setTimeout(resume, 250);
        wake.add(resume);
      });
    }
    entry.credit -= n;
    totalCredit -= n;
    entry.reserved = n;
  }
  let pingTimer = null;
  // Only probes actually sent while scheduled count as misses. Background
  // throttling and sleep can put the first callback minutes behind schedule.
  let lastRx = 0;
  let receivedFrames = 0;
  let lastTick = 0;
  let probeTimer = null;
  function resume() {
    if (probeTimer || !dc) return;
    misses = 0;
    let attempts = 0;
    const verify = () => {
      probeTimer = null;
      if (!dc || globalThis.document?.hidden) return;
      const started = performance.now();
      const before = receivedFrames;
      probe();
      probeTimer = setTimeout(() => {
        probeTimer = null;
        if (!dc || globalThis.document?.hidden || receivedFrames !== before) return;
        // Another sleep while probing must not count against this channel.
        if (performance.now() - started > 9000) return resume();
        if (++attempts >= 3) teardown("resume probe timeout");
        else verify();
      }, 4500);
    };
    verify();
  }
  let misses = 0;
  function probe(force = true) {
    if (!dc || dc.readyState !== "open") return;
    const now = performance.now();
    if (now - lastTick > 30000) misses = 0;
    lastTick = now;
    if (!force && (globalThis.document?.hidden || now - lastRx < 15000)) return;
    if (!force && misses >= 3) return teardown("p2p ping timeout");
    if (!force) misses++;
    try {
      dc.send(encodeFrame({ t: "ping", id: 0, ts: Date.now() }));
    } catch {
      teardown("ping failed");
    }
  }

  const pendingReqs = new Map();
  const pendingSendWaiters = new Set();
  const state = {
    mode: "connecting",
    rttMs: null,
    lastError: "",
  };

  function failAllPending(reason) {
    for (const abortWaiter of Array.from(pendingSendWaiters)) {
      try {
        abortWaiter(new Error(reason));
      } catch (_) {}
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
        try {
          entry.controller.error(new Error(reason));
        } catch (_) {}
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
    if (
      !force &&
      channel === lastNotifiedChannel &&
      (rttMs === lastNotifiedRtt || Math.abs(rttMs - lastNotifiedRtt) < 5)
    ) {
      return;
    }
    lastNotifiedChannel = channel;
    lastNotifiedRtt = rttMs;
    for (const fn of statusListeners) {
      try {
        fn(channel, rttMs);
      } catch (_) {}
    }
  }

  function teardown(reason) {
    clearTimeout(probeTimer);
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (dc) {
      try {
        dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null;
        dc.close();
      } catch (_) {}
      dc = null;
    }
    state.mode = "offline";
    state.rttMs = null;
    if (reason) state.lastError = reason;
    notifyStatus();
    failAllPending(reason || "p2p closed");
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
      const bodyBytes = concatUint8Arrays(chunks, totalBytes);
      const body = entry.compressed
        ? new Response(bodyBytes).body.pipeThrough(new DecompressionStream("gzip"))
        : bodyBytes;
      if (!entry.aborted) {
        entry.headersResolved = true;
        entry.resolveHeaders(new Response(body, { status: entry.status, headers: entry.headers }));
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
    const stream = new ReadableStream({
      start(controller) {
        entry.controller = controller;
        for (let i = 0; i < prevChunks.length; i++) {
          if (prevChunks[i].byteLength > 0) controller.enqueue(prevChunks[i]);
        }
      },
      pull() {
        release(reqId, entry.held);
        entry.held = 0;
      },
      cancel() {
        release(reqId, entry.held);
        entry.held = 0;
        pendingReqs.delete(reqId);
        if (entry.clearBodyTimers) entry.clearBodyTimers();
        if (entry.cleanupAbort) entry.cleanupAbort();
        if (dc && dc.readyState === "open") {
          try {
            dc.send(encodeFrame({ t: "abort", id: reqId }));
          } catch (_) {}
        }
      },
    });
    const resBody = entry.compressed ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
    entry.headersResolved = true;
    entry.resolveHeaders(new Response(resBody, { status: entry.status, headers: entry.headers }));
  }

  function handleMessage(ev) {
    let parsed;
    try {
      parsed = decodeFrame(ev.data);
    } catch (_) {
      return teardown("malformed frame");
    }
    if (!parsed || !parsed.meta) return teardown("invalid frame");
    lastRx = performance.now();
    receivedFrames++;
    misses = 0;
    const { meta, payload } = parsed;
    if (meta.t === "window") {
      if (!Number.isInteger(meta.credit) || meta.credit <= 0 || meta.credit > 65536)
        return teardown("invalid window");
      if (meta.id === 0) totalCredit += meta.credit;
      else {
        const stream = pendingReqs.get(meta.id);
        if (stream) stream.credit += meta.credit;
        if (stream?.credit > 65536) return teardown("invalid stream credit");
      }
      if (totalCredit > 262144) return teardown("invalid session credit");
      for (const resume of [...wake]) resume();
      return;
    }
    if (meta.t === "pong") {
      const lastPongAt = Date.now();
      if (typeof meta.ts === "number") state.rttMs = Math.max(0, lastPongAt - meta.ts);
      notifyStatus(false);
      return;
    }
    const entry = pendingReqs.get(meta.id);
    if (!entry) {
      if (meta.t === "res_c" || meta.t === "blob") release(meta.id, payload.length);
      return;
    }
    if (
      (meta.t === "res_c" || meta.t === "blob" || meta.t === "res_e") &&
      (!entry.headersReceived || meta.off !== entry.received)
    )
      return teardown("invalid response offset");
    if (meta.t === "res" && entry.headersReceived) return teardown("duplicate response");
    if (
      meta.t === "blob" &&
      (!entry.blob || meta.n !== payload.length || entry.received + payload.length > entry.length)
    )
      return teardown("invalid blob frame");
    if (entry.blob && (meta.t === "res_c" || (meta.t === "res_e" && entry.length !== entry.received)))
      return teardown("invalid blob length");
    if (meta.t === "res") {
      entry.blob = meta.body === "blob";
      entry.length = meta.len;
      if (entry.blob && (!Number.isSafeInteger(entry.length) || entry.length < 0))
        return teardown("invalid blob declaration");
      if (entry.clearTtfb) entry.clearTtfb();
      entry.headersReceived = true;
      const hdrs = new Headers();
      if (meta.headers && typeof meta.headers === "object") {
        for (const [k, v] of Object.entries(meta.headers)) {
          if (typeof v === "string") {
            try {
              hdrs.set(k, v);
            } catch (_) {}
          }
        }
      }
      const status = meta.status || 200;
      const isNullBody = status === 101 || status === 204 || status === 205 || status === 304;
      const enc = (hdrs.get("content-encoding") || "").toLowerCase();
      if (enc === "gzip" && entry.gzip) {
        entry.compressed = true;
        hdrs.delete("content-length");
        hdrs.delete("content-encoding");
      } else if (enc && enc !== "identity") return teardown("unnegotiated content encoding");
      hdrs.set("X-Loom-Transport", "p2p");
      entry.status = status;
      entry.headers = hdrs;
      if (isNullBody) {
        pendingReqs.delete(meta.id);
        if (entry.clearBodyTimers) entry.clearBodyTimers();
        if (entry.cleanupAbort) entry.cleanupAbort();
        entry.headersResolved = true;
        entry.resolveHeaders(new Response(null, { status, headers: hdrs }));
      } else if (entry.bufferResponse) {
        entry.buffering = true;
        entry.bufferedChunks = [];
        entry.bufferedBytes = 0;
        if (entry.armBodyTimers) entry.armBodyTimers();
      } else {
        const stream = new ReadableStream({
          start(controller) {
            entry.controller = controller;
          },
          pull() {
            release(meta.id, entry.held);
            entry.held = 0;
          },
          cancel() {
            release(meta.id, entry.held);
            entry.held = 0;
            pendingReqs.delete(meta.id);
            if (entry.clearBodyTimers) entry.clearBodyTimers();
            if (entry.cleanupAbort) entry.cleanupAbort();
            if (dc && dc.readyState === "open") {
              try {
                dc.send(encodeFrame({ t: "abort", id: meta.id }));
              } catch (_) {}
            }
          },
        });
        const resBody = entry.compressed ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
        if (entry.armBodyTimers) entry.armBodyTimers();
        entry.headersResolved = true;
        entry.resolveHeaders(new Response(resBody, { status, headers: hdrs }));
      }
    } else if (meta.t === "res_c" || meta.t === "blob") {
      if (entry.touchBodyActivity) entry.touchBodyActivity();
      if (payload && payload.byteLength > 0) {
        entry.received += payload.length;
        const copy = new Uint8Array(payload);
        if (entry.buffering) release(meta.id, payload.length);
        if (entry.buffering) {
          entry.bufferedChunks.push(copy);
          entry.bufferedBytes += copy.byteLength;
          if (entry.bufferedBytes > BUFFERED_API_MAX_BYTES) {
            promoteBufferedToStream(entry, meta.id);
          }
        } else if (entry.controller) {
          try {
            entry.held += copy.length;
            entry.controller.enqueue(copy);
            if (entry.controller.desiredSize > 0) {
              release(meta.id, entry.held);
              entry.held = 0;
            }
          } catch (_) {}
        }
      }
    } else if (meta.t === "res_e") {
      release(meta.id, entry.held);
      entry.held = 0;
      pendingReqs.delete(meta.id);
      if (entry.clearBodyTimers) entry.clearBodyTimers();
      if (entry.cleanupAbort) entry.cleanupAbort();
      if (entry.buffering) {
        entry.buffering = false;
        finalizeBufferedResponse(entry);
      } else if (entry.controller) {
        try {
          entry.controller.close();
        } catch (_) {}
      }
    } else if (meta.t === "err") {
      release(meta.id, entry.held);
      entry.held = 0;
      pendingReqs.delete(meta.id);
      if (entry.clearTtfb) entry.clearTtfb();
      if (entry.clearBodyTimers) entry.clearBodyTimers();
      if (entry.cleanupAbort) entry.cleanupAbort();
      const err = new Error(meta.message || "p2p upstream error");
      if (!entry.headersResolved) entry.rejectHeaders(err);
      else if (entry.controller) {
        try {
          entry.controller.error(err);
        } catch (_) {}
      }
    }
  }

  if (dc) {
    dc.binaryType = "arraybuffer";
    dc.onmessage = handleMessage;
    dc.onclose = () => teardown("datachannel closed");
    dc.onerror = () => teardown("datachannel error");
    dc.onopen = () => {
      dc.bufferedAmountLowThreshold = BUFFER_LOW_WATER;
      state.mode = "p2p";
      lastRx = performance.now();
      notifyStatus();
      pingTimer = setInterval(() => probe(false), 20000);
      probe();
    };
    if (dc.readyState === "open") dc.onopen();
  } else state.mode = "offline";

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
      const useListeners =
        typeof chan.addEventListener === "function" && typeof chan.removeEventListener === "function";
      const prevOnLow = !useListeners ? chan.onbufferedamountlow : null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (poll) {
          clearInterval(poll);
          poll = null;
        }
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
          try {
            prevOnLow.call(chan);
          } catch (_) {}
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
      timer = setTimeout(
        () => {
          if (
            chan === dc &&
            chan.readyState === "open" &&
            typeof chan.bufferedAmount === "number" &&
            chan.bufferedAmount < BUFFER_HIGH_WATER
          ) {
            finishOk();
          } else {
            finishErr(new Error("p2p send buffer timeout"));
          }
        },
        Math.max(500, timeoutMs || BUFFER_WAIT_TIMEOUT_MS),
      );
    });
  }

  async function p2pFetch(path, init) {
    const method = ((init && init.method) || "GET").toUpperCase();
    if (!/^\/api\//.test(path) || /[\r\n\\#]/.test(path)) throw Error("invalid API path");
    const hdrObj = {};
    if (init && init.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        if (["accept", "content-type", "if-none-match", "range", "if-range", "last-event-id"].includes(k))
          hdrObj[k] = v;
      });
    }
    const acceptHdr = String(hdrObj["accept"] || "").toLowerCase();
    const rawPath = String(path || "");
    const qIdx = rawPath.indexOf("?");
    const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
    const isSse = acceptHdr.includes("text/event-stream") || pathname === "/api/events";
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
    try {
      chan.bufferedAmountLowThreshold = BUFFER_LOW_WATER;
    } catch (_) {}

    if (bodyBytes?.length > 2097152) throw Error("use chunked uploads");
    const sha256 = bodyBytes?.length
      ? btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bodyBytes))))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replace(/=+$/, "")
      : "";
    if (nextReqId > 2147483647 || pendingReqs.size >= 16) throw Error("request limit");
    const reqId = nextReqId++;
    const signal = init && init.signal;
    if (signal && signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const binary = hdrObj["content-type"] === "application/octet-stream";
    const totalLen = bodyBytes ? bodyBytes.byteLength : 0;
    const ttfbMs = totalLen > LARGE_BODY_THRESHOLD ? TTFB_TIMEOUT_LARGE_MS : TTFB_TIMEOUT_SMALL_MS;
    const idempotent = isIdempotentP2pRequest(method, path, bodyBytes);
    const bufferResponse =
      idempotent && !isSse && method === "GET" && !pathname.startsWith("/api/artifacts/") && !hdrObj["range"];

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
        release(reqId, entry.held);
        entry.held = 0;
        clearBodyTimers();
        pendingReqs.delete(reqId);
        if (entry.cleanupAbort) entry.cleanupAbort();
        if (chan === dc && chan.readyState === "open") {
          try {
            chan.send(encodeFrame({ t: "abort", id: reqId }));
          } catch (_) {}
        }
        const err = new Error(reason);
        if (!entry.headersResolved && !settled) {
          entry.rejectHeaders(err);
        } else if (entry.controller) {
          try {
            entry.controller.error(err);
          } catch (_) {}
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
        if (bufferResponse && !bodyTotalTimer) {
          bodyTotalTimer = setTimeout(() => {
            bodyTotalTimer = null;
            failBodyTimeout("p2p body total timeout");
          }, BUFFERED_BODY_TIMEOUT_MS);
        }
      };
      const entry = {
        gzip: bufferResponse && typeof DecompressionStream === "function",
        credit: 65536,
        received: 0,
        held: 0,
        reserved: 0,
        headersReceived: false,
        headersResolved: false,
        aborted: false,
        bufferResponse,
        buffering: false,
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
          if (err && typeof err === "object" && sentFull && !idempotent) {
            err.code = "RESULT_UNCONFIRMED";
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
        release(reqId, entry.held);
        entry.held = 0;
        entry.aborted = true;
        pendingReqs.delete(reqId);
        clearTtfb();
        clearBodyTimers();
        if (chan === dc && chan.readyState === "open") {
          try {
            chan.send(encodeFrame({ t: "abort", id: reqId }));
          } catch (_) {}
        }
        if (!entry.headersResolved && !settled)
          entry.rejectHeaders(new DOMException("Aborted", "AbortError"));
        else if (entry.controller) {
          try {
            entry.controller.error(new DOMException("Aborted", "AbortError"));
          } catch (_) {}
        }
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch (_) {}
        };
      }

      const armTtfbTimer = () => {
        if (isSse || !idempotent || settled || entry.headersReceived || ttfbTimer) return;
        ttfbTimer = setTimeout(() => {
          ttfbTimer = null;
          if (settled || entry.headersReceived) return;
          pendingReqs.delete(reqId);
          if (entry.cleanupAbort) entry.cleanupAbort();
          if (chan === dc && chan.readyState === "open") {
            try {
              chan.send(encodeFrame({ t: "abort", id: reqId }));
            } catch (_) {}
          }
          entry.rejectHeaders(new Error("p2p ttfb timeout"));
        }, ttfbMs);
      };

      // Keep initial request headers in id order even if a large stream
      // temporarily consumes the entire connection window.
      const before = nextHeader;
      let unblock;
      nextHeader = new Promise((resolve) => {
        unblock = resolve;
      });
      (async () => {
        try {
          await before;
          if (entry.aborted || !dc) throw Error("cancelled");
          await reserve(entry, Math.min(totalLen, CHUNK_SIZE));
          if (totalLen <= CHUNK_SIZE) {
            await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
            if (settled || chan !== dc || chan.readyState !== "open") {
              throw new Error("p2p closed before send");
            }
            chan.send(
              encodeFrame(
                {
                  t: "req",
                  id: reqId,
                  method,
                  path,
                  headers: hdrObj,
                  gzip: entry.gzip,
                  body: binary ? "blob" : "bytes",
                  len: totalLen,
                  sha256,
                  end: true,
                },
                bodyBytes,
              ),
            );
            sentHeader = true;
            entry.reserved = 0;
            unblock();
            sentFull = true;
            armTtfbTimer();
          } else {
            await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
            if (settled || chan !== dc || chan.readyState !== "open") {
              throw new Error("p2p closed before send");
            }
            chan.send(
              encodeFrame(
                {
                  t: "req",
                  id: reqId,
                  method,
                  path,
                  headers: hdrObj,
                  gzip: entry.gzip,
                  body: binary ? "blob" : "bytes",
                  len: totalLen,
                  sha256,
                  end: false,
                },
                bodyBytes.subarray(0, CHUNK_SIZE),
              ),
            );
            sentHeader = true;
            entry.reserved = 0;
            unblock();
            let off = CHUNK_SIZE;
            while (off < totalLen) {
              await reserve(entry, Math.min(totalLen - off, CHUNK_SIZE));
              await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
              if (settled || chan !== dc || chan.readyState !== "open") {
                throw new Error("p2p closed while sending chunks");
              }
              const end = Math.min(totalLen, off + CHUNK_SIZE);
              chan.send(
                encodeFrame(
                  { t: binary ? "blob" : "req_c", n: end - off, off, id: reqId },
                  bodyBytes.subarray(off, end),
                ),
              );
              entry.reserved = 0;
              off = end;
            }
            await waitForBufferLow(chan, signal, BUFFER_WAIT_TIMEOUT_MS);
            if (settled || chan !== dc || chan.readyState !== "open") {
              throw new Error("p2p closed before req_e");
            }
            chan.send(encodeFrame({ t: "req_e", off, id: reqId }));
            sentFull = true;
            armTtfbTimer();
          }
        } catch (err) {
          pendingReqs.delete(reqId);
          clearTtfb();
          clearBodyTimers();
          if (entry.cleanupAbort) entry.cleanupAbort();
          totalCredit += entry.reserved;
          unblock();
          if (sentHeader && chan === dc && chan.readyState === "open") {
            try {
              chan.send(encodeFrame({ t: "abort", id: reqId }));
            } catch (_) {}
          }
          if (!settled && !entry.headersResolved) {
            entry.rejectHeaders(err);
          }
        }
      })();
    });
  }

  return {
    state,
    request: p2pFetch,
    resume,
    probe,
    close: () => teardown("closed"),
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
  };
}
