// Cloudflare Worker external static shell for Loom (`loom.hcyue.me/*`).
// Cloudflare Access runs before this Worker, protecting both static assets and tunnel traffic.
// Static WebUI files are served directly from Cloudflare's edge (`X-Loom-Shell: cf-edge`);
// `/api/*` passes through to the existing Cloudflare Tunnel origin (for P2P signaling + fallback).

const STATIC_CONTENT_TYPES = {
  "/": "text/html; charset=utf-8",
  "/index.html": "text/html; charset=utf-8",
  "/host.js": "text/javascript; charset=utf-8",
  "/p2p.js": "text/javascript; charset=utf-8",
  "/loom_ui.mjs": "text/javascript; charset=utf-8",
  "/loom_ui.wasm": "application/wasm",
  "/ui-version.json": "application/json; charset=utf-8",
  "/manifest.json": "application/manifest+json; charset=utf-8",
  "/apple-touch-icon.png": "image/png",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The tunnel knows nothing about the asset deployment serving this page.
    if (url.pathname === "/__hmr" || url.pathname.startsWith("/__hmr/")) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const contentType = Object.prototype.hasOwnProperty.call(STATIC_CONTENT_TYPES, url.pathname)
      ? STATIC_CONTENT_TYPES[url.pathname]
      : null;
    if ((request.method === "GET" || request.method === "HEAD") && contentType) {
      const assetRes = await env.ASSETS.fetch(request);
      const headers = new Headers(assetRes.headers);
      headers.set("Content-Type", contentType);
      headers.set("X-Loom-Shell", "cf-edge");
      if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/ui-version.json") {
        headers.set("Cache-Control", "no-store");
      } else if (url.pathname.endsWith(".js") || url.pathname.endsWith(".mjs") || url.pathname.endsWith(".wasm")) {
        headers.set("Cache-Control", "no-cache");
      }
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    return fetch(request);
  },
};
