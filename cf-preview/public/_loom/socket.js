// Loom Isolated Preview WebSocket Shim (`/_loom/socket.js`).
// Injected first into previewed HTML documents so dev-server WebSockets
// (Vite HMR, Next.js Fast Refresh, Astro, custom WS) targeting the preview host
// tunnel transparently through `/_loom/frame` -> Loom WebUI -> `loomd` loopback.
// External WebSocket origins continue using the browser's native WebSocket.

(() => {
  const link = (() => {
    try {
      for (let w = window; w !== w.parent; ) {
        w = w.parent;
        if (w.location.pathname !== "/_loom/frame" && w.location.pathname !== "/_loom/frame.html") continue;
        if (typeof w.loomPreviewSocket === "function") return w.loomPreviewSocket;
      }
    } catch {}
    return null;
  })();
  if (!link) return;

  const NativeWebSocket = window.WebSocket;
  const live = new Set();

  class LoomPreviewWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url, protocols) {
      super();
      const to = new URL(url, location.href);
      if (to.protocol === "http:" || to.protocol === "https:") {
        to.protocol = to.protocol === "http:" ? "ws:" : "wss:";
      }
      if (to.protocol !== "ws:" && to.protocol !== "wss:") {
        throw new DOMException("The URL's scheme must be either 'ws' or 'wss': " + url, "SyntaxError");
      }
      if (to.host !== location.host) {
        return new NativeWebSocket(url, protocols);
      }

      this.url = to.href;
      this.readyState = 0;
      this.protocol = "";
      this.extensions = "";
      this.bufferedAmount = 0;
      this.binaryType = "blob";
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this._sending = Promise.resolve();

      const asked = protocols === undefined ? [] : [].concat(protocols).map(String);
      this._link = link(to.pathname + to.search, asked, {
        open: (protocol) => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.protocol = protocol || "";
          this._fire(new Event("open"));
        },
        message: (data) => {
          if (this.readyState !== 1) return;
          let got = data;
          if (typeof got !== "string") {
            const bytes = new Uint8Array(got.length);
            bytes.set(got);
            got = this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
          }
          this._fire(new MessageEvent("message", { data: got, origin: location.origin }));
        },
        close: (code, reason, failed) => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          live.delete(this);
          try {
            if (failed) this._fire(new Event("error"));
            const ev = typeof CloseEvent === "function"
              ? new CloseEvent("close", { code: code || 1000, reason: reason || "", wasClean: !failed })
              : new Event("close");
            this._fire(ev);
          } catch {}
        },
      });
      live.add(this);
    }

    _fire(event) {
      const handler = this["on" + event.type];
      if (typeof handler === "function") handler.call(this, event);
      this.dispatchEvent(event);
    }

    send(data) {
      if (this.readyState === 0) {
        throw new DOMException("WebSocket is still in CONNECTING state.", "InvalidStateError");
      }
      if (this.readyState !== 1) return;
      this._sending = this._sending.then(async () => {
        if (this.readyState !== 1) return;
        if (typeof data === "string") {
          this._link.send(data);
          return;
        }
        const buffer = data instanceof Blob
          ? await data.arrayBuffer()
          : ArrayBuffer.isView(data)
            ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
            : data.slice(0);
        this._link.send(new Uint8Array(buffer));
      });
    }

    close(code, reason) {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this._link.close(code ?? 1000, reason ?? "");
    }
  }

  Object.assign(LoomPreviewWebSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  addEventListener("pagehide", () => {
    for (const sock of [...live]) sock.close(1001, "");
  });
  window.WebSocket = LoomPreviewWebSocket;

  // Support blob: Worker / SharedWorker WebSocket tunneling (e.g. HMR reconnect workers).
  const WORKER_SHIM = `(() => {
    const Native = self.WebSocket;
    let relay = null;
    const queued = [];
    const sockets = new Map();
    let next = 0;
    const post = (m) => (relay ? relay.postMessage(m) : queued.push(m));
    const take = (ev) => {
      if (!(ev.data && ev.data.loomPreviewSockets instanceof MessagePort)) return;
      ev.stopImmediatePropagation();
      relay = ev.data.loomPreviewSockets;
      relay.onmessage = ({ data }) => sockets.get(data.id)?._on(data);
      for (const m of queued.splice(0)) relay.postMessage(m);
    };
    if (typeof SharedWorkerGlobalScope !== "undefined" && self instanceof SharedWorkerGlobalScope) {
      self.addEventListener("connect", (ev) => {
        const port = ev.ports[0];
        port.addEventListener("message", take);
        port.start();
      });
    } else {
      self.addEventListener("message", take);
    }
    class WorkerPreviewSocket extends EventTarget {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url, protocols) {
        super();
        const here = new URL(location.origin);
        const to = new URL(url, location.protocol === "blob:" ? here : location.href);
        if (to.host !== here.host) return new Native(url, protocols);
        this.url = to.href; this.readyState = 0; this.protocol = ""; this.extensions = "";
        this.bufferedAmount = 0; this.binaryType = "blob";
        this.onopen = this.onmessage = this.onerror = this.onclose = null;
        this._id = ++next;
        sockets.set(this._id, this);
        post({ open: this._id, url: to.href, protocols: protocols === undefined ? [] : [].concat(protocols).map(String) });
      }
      _on(data) {
        if (data.opened && this.readyState === 0) {
          this.readyState = 1; this.protocol = data.protocol || "";
          this._fire(new Event("open"));
        } else if (data.message !== undefined && this.readyState === 1) {
          const got = typeof data.message === "string" || this.binaryType === "arraybuffer" ? data.message : new Blob([data.message]);
          this._fire(new MessageEvent("message", { data: got }));
        } else if (data.close && this.readyState !== 3) {
          this.readyState = 3; sockets.delete(this._id);
          if (data.failed) this._fire(new Event("error"));
          this._fire(new CloseEvent("close", { code: data.code, reason: data.reason, wasClean: !data.failed }));
        }
      }
      _fire(ev) {
        const fn = this["on" + ev.type];
        if (typeof fn === "function") fn.call(this, ev);
        this.dispatchEvent(ev);
      }
      send(data) {
        if (this.readyState === 0) throw new DOMException("WebSocket is still in CONNECTING state.", "InvalidStateError");
        if (this.readyState === 1) post({ id: this._id, send: data });
      }
      close(code, reason) {
        if (this.readyState >= 2) return;
        this.readyState = 2;
        post({ id: this._id, close: [code ?? 1000, reason ?? ""] });
      }
    }
    Object.assign(WorkerPreviewSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    self.WebSocket = WorkerPreviewSocket;
  })();\n`;

  const relayWorkerPort = (port) => {
    const open = new Map();
    port.onmessage = ({ data }) => {
      if (data.open !== undefined) {
        let sock;
        try { sock = new LoomPreviewWebSocket(data.url, data.protocols); }
        catch { return port.postMessage({ id: data.open, close: true, code: 1006, reason: "", failed: true }); }
        sock.binaryType = "arraybuffer";
        open.set(data.open, sock);
        sock.onopen = () => port.postMessage({ id: data.open, opened: true, protocol: sock.protocol });
        sock.onmessage = (ev) => port.postMessage({ id: data.open, message: ev.data });
        sock.onclose = (ev) => {
          open.delete(data.open);
          port.postMessage({ id: data.open, close: true, code: ev.code, reason: ev.reason, failed: !ev.wasClean });
        };
      } else if (data.send !== undefined) {
        open.get(data.id)?.send(data.send);
      } else if (data.close) {
        open.get(data.id)?.close(data.close[0], data.close[1]);
      }
    };
  };

  const injectWorkerShim = (code) => {
    const strict = /^\s*(["'])use strict\1;?/.exec(code);
    return strict ? strict[0] + "\n" + WORKER_SHIM + code.slice(strict[0].length) : WORKER_SHIM + code;
  };

  const wrapWorker = (Native, shared) => {
    const Wrapped = function (url, options) {
      const href = String(url);
      if (!new.target || !href.startsWith("blob:")) return new Native(url, options);
      let code;
      try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", href, false);
        xhr.send();
        code = xhr.responseText;
      } catch {
        return new Native(url, options);
      }
      const w = new Native(URL.createObjectURL(new Blob([injectWorkerShim(code)], { type: "text/javascript" })), options);
      const { port1, port2 } = new MessageChannel();
      relayWorkerPort(port1);
      (shared ? w.port : w).postMessage({ loomPreviewSockets: port2 }, [port2]);
      return w;
    };
    Wrapped.prototype = Native.prototype;
    return Wrapped;
  };

  if (window.Worker) window.Worker = wrapWorker(window.Worker, false);
  if (window.SharedWorker) window.SharedWorker = wrapWorker(window.SharedWorker, true);
})();
