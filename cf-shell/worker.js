// Cloudflare Worker external static shell for Loom (`loom.hcyue.me/*`).
// Cloudflare Access runs before this Worker, protecting both static assets and tunnel traffic.
// Static WebUI files are served directly from Cloudflare's edge (`X-Loom-Shell: cf-edge`);
// `/api/*` and `/__hmr` pass through to the existing Cloudflare Tunnel origin (for P2P signaling + fallback).

const STATIC_PATHS = new Set([
  "/",
  "/index.html",
  "/host.js",
  "/p2p.js",
  "/loom_ui.mjs",
  "/loom_ui.wasm",
  "/manifest.json",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if ((request.method === "GET" || request.method === "HEAD") && STATIC_PATHS.has(url.pathname)) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404) {
        const headers = new Headers(assetRes.headers);
        headers.set("X-Loom-Shell", "cf-edge");
        if (url.pathname === "/" || url.pathname === "/index.html") {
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
    }
    return fetch(request);
  },
};
