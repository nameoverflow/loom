export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.loomd.dev") {
      url.protocol = "https:";
      url.host = "loomd.dev";
      return Response.redirect(url.href, 301);
    }
    return env.ASSETS.fetch(request);
  },
};
