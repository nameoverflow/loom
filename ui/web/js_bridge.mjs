// Universal zero-dependency JS/Web host bridge for `sidra-lang/js.sdr`.
// Works across Browsers (Safari / iOS WKWebView), Node.js, and Cloudflare Workers,
// with both `--target wasm-gc` (`extraImports = bridge.imports`) and `--target js`.

function bytesToBase64(v) {
  const u = v instanceof Uint8Array
    ? v
    : ArrayBuffer.isView(v)
      ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
      : v instanceof ArrayBuffer
        ? new Uint8Array(v)
        : new Uint8Array(0);
  if (u.length === 0) return "";
  let bin = "";
  for (let i = 0; i < u.length; i += 0x8000) {
    bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * Create an isolated handle table & `env.*` import bridge for `sidra-lang/js.sdr`.
 * Sentinel handles: `0 = null/undefined`, `1 = globalThis` (never freed by `js_drop`).
 */
export function createJsBridge(globalObj = globalThis) {
  const table = new Map([[0, undefined], [1, globalObj]]);
  const listeners = new Map();
  const timers = new Map();
  const intervals = new Map();
  let nextId = 2;
  let exports = null;

  const get = (h) => table.get(Number(h));
  const alloc = (v) => {
    if (v === null || v === undefined) return 0n;
    const id = nextId++;
    table.set(id, v);
    return BigInt(id);
  };
  const take = (h) => {
    const id = Number(h);
    const v = table.get(id);
    if (id >= 2) table.delete(id);
    return v;
  };
  const resolveArgs = (argsH) => {
    if (!argsH || argsH.length === 0) return [];
    const out = new Array(argsH.length);
    for (let i = 0; i < argsH.length; i++) out[i] = table.get(Number(argsH[i]));
    return out;
  };
  const resume = (cid, ok, valH) => {
    if (!exports || typeof exports.__js_resume !== "function") {
      throw new Error("js.sdr bridge: exports.__js_resume not attached");
    }
    exports.__js_resume(cid, ok, valH);
  };
  const invokeCb = (cid, argH) => {
    if (!exports || typeof exports.__js_callback !== "function") {
      throw new Error("js.sdr bridge: exports.__js_callback not attached");
    }
    exports.__js_callback(cid, argH);
  };
  const callFn = (cid, argsH) => {
    if (!exports || typeof exports.__js_call_fn !== "function") {
      throw new Error("js.sdr bridge: exports.__js_call_fn not attached");
    }
    return exports.__js_call_fn(cid, argsH);
  };

  const env = {
    js_global: (name) => (name === "" ? 1n : alloc(globalObj[name])),
    js_get: (h, prop) => { const o = get(h); return o == null ? 0n : alloc(o[prop]); },
    js_set: (h, prop, valH) => { const o = get(h); if (o != null) o[prop] = get(valH); },
    js_delete: (h, prop) => { const o = get(h); return o != null ? Boolean(delete o[prop]) : false; },
    js_has: (h, prop) => { const o = get(h); return o != null && prop in Object(o); },
    js_typeof: (h) => { const v = get(h); return v === null ? "null" : typeof v; },
    js_is_nullish: (h) => get(h) == null,
    js_strict_eq: (aH, bH) => get(aH) === get(bH),
    js_instanceof: (h, ctorH) => {
      const c = get(ctorH);
      return typeof c === "function" && get(h) instanceof c;
    },
    js_obj_keys: (h) => { const o = get(h); return alloc(o != null ? Object.keys(o) : []); },
    js_define_prop: (objH, prop, getH, setH) => {
      const o = get(objH);
      if (o == null) return;
      const desc = { configurable: true, enumerable: true };
      const getter = get(getH), setter = get(setH);
      if (typeof getter === "function") desc.get = getter;
      if (typeof setter === "function") desc.set = setter;
      Object.defineProperty(o, prop, desc);
    },
    js_call: (targetH, method, argsH) => {
      const target = get(targetH);
      const args = resolveArgs(argsH);
      return alloc(method === "" ? target(...args) : target[method](...args));
    },
    js_try_call: (targetH, method, argsH) => {
      try {
        const target = get(targetH);
        const args = resolveArgs(argsH);
        return alloc([true, method === "" ? target(...args) : target[method](...args)]);
      } catch (e) {
        return alloc([false, e]);
      }
    },
    js_new: (ctorH, argsH) => alloc(Reflect.construct(get(ctorH), resolveArgs(argsH))),
    js_try_new: (ctorH, argsH) => {
      try {
        return alloc([true, Reflect.construct(get(ctorH), resolveArgs(argsH))]);
      } catch (e) {
        return alloc([false, e]);
      }
    },
    js_from_str: (s) => alloc(String(s)),
    js_to_str: (h) => {
      const v = get(h);
      if (v == null) return "";
      return v instanceof Error ? (v.message ? `${v.name}: ${v.message}` : String(v)) : String(v);
    },
    js_from_int: (n) => alloc(Number(n)),
    js_to_int: (h) => { const n = Number(get(h)); return BigInt(Number.isFinite(n) ? Math.trunc(n) : 0); },
    js_from_float: (f) => alloc(Number(f)),
    js_to_float: (h) => Number(get(h)),
    js_from_bool: (b) => alloc(Boolean(b)),
    js_to_bool: (h) => Boolean(get(h)),
    js_from_bytes: (u8) => alloc(u8 instanceof Uint8Array ? u8 : Uint8Array.from(u8)),
    js_to_bytes: (h) => bytesToBase64(get(h)),
    js_obj_new: () => alloc({}),
    js_arr_new: () => alloc([]),
    js_arr_len: (h) => { const a = get(h); return BigInt(a != null && typeof a.length === "number" ? a.length : 0); },
    js_arr_get: (h, idx) => { const a = get(h); return a == null ? 0n : alloc(a[Number(idx)]); },
    js_arr_push: (h, valH) => { const a = get(h); if (Array.isArray(a)) a.push(get(valH)); },
    js_deferred: () => {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return alloc({ promise, resolve, reject });
    },
    js_await: (promiseH, cbId) => {
      const cid = BigInt(cbId);
      Promise.resolve(get(promiseH)).then(
        (v) => resume(cid, 1n, alloc(v)),
        (e) => resume(cid, 0n, alloc(e)),
      );
    },
    js_on: (targetH, event, cbId) => {
      const target = get(targetH), idNum = Number(cbId), cid = BigInt(cbId);
      const fn = (ev) => invokeCb(cid, alloc(ev));
      listeners.set(idNum, { target, event, fn });
      if (target && typeof target.addEventListener === "function") target.addEventListener(event, fn);
    },
    js_off: (cbId) => {
      const idNum = Number(cbId), entry = listeners.get(idNum);
      if (entry) {
        if (entry.target && typeof entry.target.removeEventListener === "function") {
          entry.target.removeEventListener(entry.event, entry.fn);
        }
        listeners.delete(idNum);
      }
    },
    js_fn: (cbId) => {
      const cid = BigInt(cbId);
      return alloc(function (...args) {
        const resH = callFn(cid, alloc(args));
        if (resH < 0n) {
          const errId = -resH;
          throw errId >= 2n ? take(errId) : new Error("js.sdr closure error");
        }
        return take(resH);
      });
    },
    js_set_timeout: (delayMs, cbId) => {
      const idNum = Number(cbId), cid = BigInt(cbId);
      const tid = globalObj.setTimeout(() => { timers.delete(idNum); invokeCb(cid, 0n); }, Number(delayMs));
      timers.set(idNum, tid);
      return cid;
    },
    js_clear_timeout: (timerId) => {
      const idNum = Number(timerId), tid = timers.get(idNum);
      if (tid !== undefined) { globalObj.clearTimeout(tid); timers.delete(idNum); }
    },
    js_set_interval: (delayMs, cbId) => {
      const idNum = Number(cbId), cid = BigInt(cbId);
      const tid = globalObj.setInterval(() => { invokeCb(cid, 0n); }, Number(delayMs));
      intervals.set(idNum, tid);
      return cid;
    },
    js_clear_interval: (intervalId) => {
      const idNum = Number(intervalId), tid = intervals.get(idNum);
      if (tid !== undefined) { globalObj.clearInterval(tid); intervals.delete(idNum); }
    },
    js_drop: (h) => { const id = Number(h); if (id >= 2) table.delete(id); },
    js_live_count: () => BigInt(table.size - 2),
  };

  return {
    env,
    imports: { env },
    attach(target) {
      exports = target?.exports ?? target?.wasmExports ?? target;
      return exports;
    },
    installGlobal() { Object.assign(globalObj, env); },
    put(v) { return alloc(v); },
    get(h) { return get(h); },
    take(h) { return take(h); },
    liveCount() { return table.size - 2; },
  };
}

const _coreCache = new Map();

/**
 * Single-entry Web loader directly binding `loom_ui.mjs` + `js_bridge.mjs`.
 * Zero forwarding shell files; caches one shared core instance per URL.
 */
export async function loadLoomWeb(mjsUrl) {
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  const key = mjsUrl || (isNode ? "default:node" : "default:web");
  if (_coreCache.has(key)) return _coreCache.get(key);

  const pending = (async () => {
    const _bridge = createJsBridge();
    const candidates = mjsUrl
      ? [new URL(mjsUrl, import.meta.url)]
      : isNode
        ? [new URL("./loom_ui.mjs?core=1", import.meta.url), new URL("../build/web/loom_ui.mjs?core=1", import.meta.url)]
        : [new URL("./loom_ui.mjs?core=1", import.meta.url)];
    let mod;
    let lastErr;
    for (const url of candidates) {
      try {
        mod = await import(url.href);
        const inst = await mod.instantiate(undefined, _bridge.imports);
        _bridge.attach(inst.exports);
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr !== undefined) throw lastErr;

    const _invoke = (op, ...args) => {
      const h = _bridge.put(args);
      const r = mod.loom_web_invoke(op, h);
      _bridge.take(h);
      if (r < 0n) throw _bridge.take(-r);
      return _bridge.take(r);
    };

    const callCore = (op, payload = {}) => {
      const res = JSON.parse(mod.loom_web_call(op, JSON.stringify(payload)));
      if (!res.ok) throw Object.assign(Error(res.msg || "protocol error"), { code: res.code || "IDENTITY" });
      return res.val;
    };

    class DirectError extends Error {
      constructor(code, message) { super(message); this.code = code; }
    }
    class P2pTransport {
      constructor(peer, notify) { _invoke("nodes.p2pTransport.init", this, peer, notify); }
      send(path, init, signal) { return _invoke("nodes.p2pTransport.send", this, path, init, signal); }
      clear() { return _invoke("nodes.p2pTransport.clear", this); }
    }
    class HttpTransport {
      constructor(origin, token, fetchImpl, embedded = false) { _invoke("nodes.httpTransport.init", this, origin, token, fetchImpl, embedded); }
      send(path, init, signal) { return _invoke("nodes.httpTransport.send", this, path, init, signal); }
      clear() { return _invoke("nodes.httpTransport.clear", this); }
    }
    class NodeRuntime {
      constructor(profile, epoch, opts) { _invoke("nodes.rt.init", this, profile, epoch, opts); }
      get signal() { return _invoke("nodes.rt.getSignal", this); }
      get frozen() { return _invoke("nodes.rt.getFrozen", this); }
      set frozen(v) { _invoke("nodes.rt.setFrozen", this, v); }
      get resetCursor() { return _invoke("nodes.rt.getResetCursor", this); }
      set resetCursor(v) { _invoke("nodes.rt.setResetCursor", this, v); }
      check() { return _invoke("nodes.rt.check", this); }
      setStatus(status) { return _invoke("nodes.rt.setStatus", this, status); }
      setFallbackUrl(raw) { return _invoke("nodes.rt.setFallbackUrl", this, raw); }
      attach(keys, initial) { return _invoke("nodes.rt.attach", this, keys, initial); }
      retryNow() { return _invoke("nodes.rt.retryNow", this); }
      recovering() { return _invoke("nodes.rt.recovering", this); }
      reconnect(keys, immediate = false) { return _invoke("nodes.rt.reconnect", this, keys, immediate); }
      connectBackground(keys) { return _invoke("nodes.rt.connectBackground", this, keys); }
      connectBackgroundHttp(token = "") { return _invoke("nodes.rt.connectBackgroundHttp", this, token); }
      connectOffline(keys = "") { return _invoke("nodes.rt.connectOffline", this, keys); }
      connect(token = "", initial, connectSignal, background = false) { return _invoke("nodes.rt.connect", this, token, initial, connectSignal, background); }
      request(path, init = {}) { return _invoke("nodes.rt.request", this, path, init); }
      subscribe(path, init = {}) { return _invoke("nodes.rt.subscribe", this, path, init); }
      resource(path) { return _invoke("nodes.rt.resource", this, path); }
      objectUrl(path) { return _invoke("nodes.rt.objectUrl", this, path); }
      release(url) { return _invoke("nodes.rt.release", this, url); }
      close() { return _invoke("nodes.rt.close", this); }
    }
    class LocalStore {
      constructor(name, onVersionChange) { _invoke("nodes.store.init", this, name, onVersionChange); }
      close() { return _invoke("nodes.store.close", this); }
      run(fn, mode = "readwrite", prepare) { return _invoke("nodes.store.run", this, fn, mode, prepare); }
      updateProfile(p, edit) { return _invoke("nodes.store.updateProfile", this, p, edit); }
      read(key) { return _invoke("nodes.store.read", this, key); }
      write(key, value) { return _invoke("nodes.store.write", this, key, value); }
    }

    _invoke("nodes.registerCtors", DirectError, NodeRuntime, LocalStore);

    return {
      _bridge,
      _core: mod,
      _invoke,
      callCore,
      DirectError,
      P2pTransport,
      HttpTransport,
      NodeRuntime,
      LocalStore,
      createDataChannelTransport: (channel) => _invoke("p2p.createTransport", channel),
      directProfile: (address, alias, shell, embedded = false) => _invoke("nodes.directProfile", address, alias, shell, embedded),
      effectiveFallbackUrl: (profile, caps) => _invoke("nodes.effectiveFallbackUrl", profile, caps),
      serializeNodeProfileRow: (p) => _invoke("nodes.serializeNodeProfileRow", p),
      selectColdStartNode: (opts) => _invoke("nodes.selectColdStartNode", opts) ?? null,
      hostBridge: (runtime, command, report, beforeSend) => _invoke("nodes.hostBridge", runtime, command, report, beforeSend),
      startNodes: (mountHooks) => _invoke("nodes.startNodes", mountHooks),
      encode: (b) => _invoke("pair.encode", b),
      resolveWebLang: () => _invoke("pair.resolveWebLang"),
      webTr: (en, zh) => _invoke("pair.webTr", en, zh),
      msg: (key, extra = "") => _invoke("pair.msg", key, extra),
      canonical: (v) => _invoke("pair.canonical", v),
      keyId: (prefix, ed) => _invoke("pair.keyId", prefix, ed),
      normalizeFallbackUrl: (raw) => _invoke("pair.normalizeFallbackUrl", raw),
      normalizeRelayUrl: (raw) => _invoke("pair.normalizeRelayUrl", raw),
      relayUrlValid: (raw) => _invoke("pair.relayUrlValid", raw),
      normalizeRelayUrls: (list) => _invoke("pair.normalizeRelayUrls", list),
      pairProofFresh: (proofRaw, nodeId, deviceId) => _invoke("pair.pairProofFresh", proofRaw, nodeId, deviceId),
      fallbackUrlValid: (raw) => _invoke("pair.fallbackUrlValid", raw),
      fingerprint: (sdp) => _invoke("pair.fingerprint", sdp),
      trimOfferSdp: (sdp) => _invoke("pair.trimOfferSdp", sdp),
      invitation: (input) => _invoke("pair.invitation", input),
      deviceKeys: () => _invoke("pair.deviceKeys"),
      sign: (keys, domain, m) => _invoke("pair.sign", keys, domain, m),
      verify: (ed, domain, signed) => _invoke("pair.verify", ed, domain, signed),
      mac: (inv, domain, m) => _invoke("pair.mac", inv, domain, m),
      sealBox: (x, info, aad, input) => _invoke("pair.sealBox", x, info, aad, input),
      openBox: (keys, info, aad, enc, ct) => _invoke("pair.openBox", keys, info, aad, enc, ct),
      installAnswer: (pc, sdp, signal) => _invoke("pair.installAnswer", pc, sdp, signal),
      selectedPath: (pc) => _invoke("pair.selectedPath", pc),
      routeThreeTierWeb: (opts) => _invoke("pair.routeThreeTierWeb", opts),
      probeDirectPeer: (opts) => _invoke("pair.probeDirectPeer", opts),
      pairWithRelayFallback: (opts) => _invoke("pair.pairWithRelayFallback", opts),
      connectPeer: (opts) => _invoke("pair.connectPeer", opts),
      relayDirectPeer: (opts, relayUrl, timeoutMs = 8000) => _invoke("pair.relayDirectPeer", opts, relayUrl, timeoutMs),
      relayMultiDirectPeer: (opts, relayUrls, timeoutMs = 8000) => _invoke("pair.relayMultiDirectPeer", opts, relayUrls, timeoutMs),
      relayPeer: (opts, timeoutMs = 10000) => _invoke("pair.relayPeer", opts, timeoutMs),
      fallbackHttpsPeer: (profile, keys, fbOrigin, signal, fetchImpl) => _invoke("pair.fallbackHttpsPeer", profile, keys, fbOrigin, signal, fetchImpl),
      storedKeys: () => _invoke("pair.storedKeys"),
      persistableDeviceKeys: (keys) => _invoke("pair.persistableDeviceKeys", keys),
      restoreDeviceKeys: (record) => _invoke("pair.restoreDeviceKeys", record),
    };
  })();

  _coreCache.set(key, pending);
  try {
    return await pending;
  } catch (err) {
    _coreCache.delete(key);
    throw err;
  }
}
