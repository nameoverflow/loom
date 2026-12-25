// Ultra-thin ESM passthrough for Loom NodeRuntime, LocalStore & NodeManager (`nodes.mjs`).
// Zero business logic: all runtime lifecycle, IndexedDB, Web Locks, transports & DOM bindings run in pure Sidra WasmGC via `js.sdr`.
import { _invoke } from "./pair.mjs";

export class DirectError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class P2pTransport {
  constructor(peer, notify) { _invoke("nodes.p2pTransport.init", this, peer, notify); }
  send(path, init, signal) { return _invoke("nodes.p2pTransport.send", this, path, init, signal); }
  clear() { return _invoke("nodes.p2pTransport.clear", this); }
}

export class HttpTransport {
  constructor(origin, token, fetchImpl, embedded = false) { _invoke("nodes.httpTransport.init", this, origin, token, fetchImpl, embedded); }
  send(path, init, signal) { return _invoke("nodes.httpTransport.send", this, path, init, signal); }
  clear() { return _invoke("nodes.httpTransport.clear", this); }
}

export class NodeRuntime {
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

export class LocalStore {
  constructor(name, onVersionChange) { _invoke("nodes.store.init", this, name, onVersionChange); }
  close() { return _invoke("nodes.store.close", this); }
  run(fn, mode = "readwrite", prepare) { return _invoke("nodes.store.run", this, fn, mode, prepare); }
  updateProfile(p, edit) { return _invoke("nodes.store.updateProfile", this, p, edit); }
  read(key) { return _invoke("nodes.store.read", this, key); }
  write(key, value) { return _invoke("nodes.store.write", this, key, value); }
}

_invoke("nodes.registerCtors", DirectError, NodeRuntime, LocalStore);

export const directProfile = (address, alias, shell, embedded = false) => _invoke("nodes.directProfile", address, alias, shell, embedded);
export const effectiveFallbackUrl = (profile, caps) => _invoke("nodes.effectiveFallbackUrl", profile, caps);
export const serializeNodeProfileRow = (p) => _invoke("nodes.serializeNodeProfileRow", p);
export const selectColdStartNode = (opts) => _invoke("nodes.selectColdStartNode", opts) ?? null;
export const hostBridge = (runtime, command, report, beforeSend) => _invoke("nodes.hostBridge", runtime, command, report, beforeSend);
export const startNodes = (mountHooks) => _invoke("nodes.startNodes", mountHooks);
