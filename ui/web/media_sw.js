// Loom Media Stream Service Worker (`/media-sw.js`) — minimal platform host glue.
// Intercepts same-origin `/__loom_media__/<token>/<name>` requests from `<video>` / `<audio>`
// and streams HTTP `Range: bytes=...` (`206 Partial Content`) over a MessagePort to the controlling
// Loom page (pure-Sidra `web_video_player.sdr`), which forwards them via the active paired transport.

const MEDIA_PREFIX = "/__loom_media__/";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || !url.pathname.startsWith(MEDIA_PREFIX)) return;
  if (event.request.method !== "GET" && event.request.method !== "HEAD") return;

  const rest = url.pathname.slice(MEDIA_PREFIX.length);
  const slash = rest.indexOf("/");
  const token = slash >= 0 ? rest.slice(0, slash) : rest;
  if (!token) return;

  event.respondWith(
    (async () => {
      const client =
        (event.clientId && (await self.clients.get(event.clientId))) ||
        (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))[0];
      if (!client) return new Response(null, { status: 503 });

      const ch = new MessageChannel();
      const range = event.request.headers.get("range") || "";
      return await new Promise((resolve) => {
        let resolved = false;
        let controller = null;
        let closed = false;

        const finish = (resp) => {
          if (!resolved) {
            resolved = true;
            resolve(resp);
          }
        };

        const cleanup = () => {
          if (!closed) {
            closed = true;
            try { ch.port1.postMessage({ type: "cancel" }); } catch {}
            try { ch.port1.close(); } catch {}
          }
        };

        ch.port1.onmessage = (ev) => {
          const msg = ev.data;
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "head") {
            const headers = new Headers(msg.headers || {});
            const status = msg.status || 200;
            if (event.request.method === "HEAD" || status === 204 || status === 304) {
              cleanup();
              finish(new Response(null, { status, headers }));
              return;
            }
            const stream = new ReadableStream({
              start(ctrl) { controller = ctrl; },
              cancel() { cleanup(); },
            });
            finish(new Response(stream, { status, headers }));
          } else if (msg.type === "chunk") {
            if (controller && msg.data instanceof Uint8Array && msg.data.byteLength > 0) {
              try { controller.enqueue(msg.data); } catch { cleanup(); }
            }
          } else if (msg.type === "end") {
            if (controller) {
              try { controller.close(); } catch {}
              controller = null;
            }
            closed = true;
            try { ch.port1.close(); } catch {}
          } else if (msg.type === "error") {
            if (!resolved) {
              finish(new Response(null, { status: msg.status || 502 }));
            } else if (controller) {
              try { controller.error(new Error(msg.message || "stream error")); } catch {}
              controller = null;
            }
            closed = true;
            try { ch.port1.close(); } catch {}
          }
        };

        client.postMessage(
          { type: "loom-media-fetch", token, method: event.request.method, range },
          [ch.port2],
        );
      });
    })(),
  );
});
