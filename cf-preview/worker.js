// Loom Isolated Preview Static Host (`preview.loomd.dev`).
// Serves ONLY the thin preview frame, Service Worker, and WebSocket shim.
// Zero user/service traffic ever passes through this Worker.

const ROUTES = {
  "/_loom/frame": { asset: "/_loom/frame.html", type: "text/html; charset=utf-8" },
  "/_loom/frame.html": { asset: "/_loom/frame.html", type: "text/html; charset=utf-8" },
  "/_loom/sw.js": { asset: "/_loom/sw.js", type: "text/javascript; charset=utf-8", sw: true },
  "/_loom/socket.js": { asset: "/_loom/socket.js", type: "text/javascript; charset=utf-8" },
};

export default {
  async fetch(request, env) {
    if (request.headers.has("Upgrade")) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { "Cache-Control": "no-store" } });
    }
    const url = new URL(request.url);
    const hit = Object.prototype.hasOwnProperty.call(ROUTES, url.pathname) ? ROUTES[url.pathname] : null;
    if (!hit) {
      const notFoundUrl = new URL("/404.html", url);
      const res404 = await env.ASSETS.fetch(new Request(notFoundUrl, { method: request.method }));
      const headers = new Headers(res404.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(res404.body, { status: 404, headers });
    }
    const assetUrl = new URL(hit.asset, url);
    const assetRes = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method }));
    const headers = new Headers(assetRes.headers);
    headers.set("Content-Type", hit.type);
    headers.set("Cache-Control", "no-cache, no-transform");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    if (hit.sw) {
      headers.set("Service-Worker-Allowed", "/");
    }
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  },
};
