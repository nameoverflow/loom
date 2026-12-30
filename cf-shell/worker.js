// Only the static asset binding is reachable from this Worker.
const STATIC_CONTENT_TYPES = {
  "/": "text/html; charset=utf-8",
  "/index.html": "text/html; charset=utf-8",
  "/host.js": "text/javascript; charset=utf-8",
  "/js_bridge.mjs": "text/javascript; charset=utf-8",
  "/media-sw.js": "text/javascript; charset=utf-8",
  "/loom_ui.mjs": "text/javascript; charset=utf-8",
  "/loom_ui.wasm": "application/wasm",
  "/ui-version.json": "application/json; charset=utf-8",
  "/manifest.json": "application/manifest+json; charset=utf-8",
  "/apple-touch-icon.png": "image/png",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
  "/privacy": "text/html; charset=utf-8",
  "/privacy/": "text/html; charset=utf-8",
  "/privacy/index.html": "text/html; charset=utf-8",
  "/support": "text/html; charset=utf-8",
  "/support/": "text/html; charset=utf-8",
  "/support/index.html": "text/html; charset=utf-8",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.has("Upgrade")) return new Response(null, { status: 404 });
    if (url.pathname === "/favicon.ico" && (request.method === "GET" || request.method === "HEAD")) {
      return Response.redirect(new URL("/icon-192.png", url), 302);
    }
    const contentType = Object.prototype.hasOwnProperty.call(STATIC_CONTENT_TYPES, url.pathname)
      ? STATIC_CONTENT_TYPES[url.pathname]
      : null;
    if ((request.method === "GET" || request.method === "HEAD") && contentType) {
      const assetRes = await env.ASSETS.fetch(request);
      const headers = new Headers(assetRes.headers);
      headers.set("Content-Type", contentType);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; font-src 'self' https://cdn.jsdelivr.net; connect-src 'self' https: http: wss:; frame-src 'self' https://preview.loomd.dev http://localhost:* http://127.0.0.1:* https:; img-src 'self' blob: data:; media-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      );
      headers.set("X-Loom-Shell", "cf-edge");
      if (url.pathname === "/media-sw.js") {
        headers.set("Service-Worker-Allowed", "/");
      }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        // Keep the stamped shell byte-identical and prevent analytics script injection.
        headers.set("Cache-Control", "no-store, no-transform");
      } else if (url.pathname.startsWith("/privacy") || url.pathname.startsWith("/support")) {
        headers.set("Cache-Control", "public, max-age=300");
      } else if (url.pathname === "/ui-version.json") {
        headers.set("Cache-Control", "no-store");
      } else if (
        url.pathname.endsWith(".js") ||
        url.pathname.endsWith(".mjs") ||
        url.pathname.endsWith(".wasm")
      ) {
        headers.set("Cache-Control", "no-cache");
      }
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    return new Response(null, { status: contentType ? 405 : 404, headers: { "Cache-Control": "no-store" } });
  },
};
