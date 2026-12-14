export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.loomd.dev") {
      url.protocol = "https:";
      url.host = "loomd.dev";
      return Response.redirect(url.href, 301);
    }
    const asset = await env.ASSETS.fetch(request);
    if (url.pathname === "/install.sh") {
      const response = new Response(asset.body, asset);
      response.headers.set("Content-Type", "text/plain; charset=utf-8");
      response.headers.set("Cache-Control", "no-cache, no-transform");
      response.headers.set("X-Content-Type-Options", "nosniff");
      return response;
    }
    if (!asset.headers.get("Content-Type")?.startsWith("text/html")) return asset;
    const response = new Response(asset.body, asset);
    response.headers.set("Cache-Control", "no-cache, no-transform");
    return response;
  },
};
