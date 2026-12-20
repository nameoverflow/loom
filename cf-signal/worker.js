export { Room } from "./room.js";
import { handleRelayTicketRequest, parseRelayUrls } from "./relay_ticket.js";
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const deny = (status = 404) => new Response(null, { status });
    if ((u.pathname === "/relay/ticket" || u.pathname === "/v1/relay/ticket") && !u.search) {
      return handleRelayTicketRequest(req, env);
    }
    if (req.method !== "GET") return deny(405);
    if ((u.pathname === "/" || u.pathname === "/v1/info") && !u.search && !req.headers.has("Upgrade")) {
      const relayUrls = parseRelayUrls(env);
      const info = { versions: [1], max_frame: 32768, attempt_ttl_s: 60 };
      if (relayUrls.length > 0) info.relay_urls = relayUrls;
      return Response.json(info);
    }
    const room = u.searchParams.get("room");
    if (
      u.pathname !== "/v1/ws" ||
      req.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
      u.search !== "?room=" + room ||
      !/^(ln1_[a-z2-7]{52}|i_[A-Za-z0-9_-]{22})$/.test(room)
    )
      return deny();
    const origin = req.headers.get("Origin");
    if (origin && env.ORIGINS && !env.ORIGINS.split(",").includes(origin)) return deny(403);
    if (
      env.UPGRADES &&
      !(await env.UPGRADES.limit({ key: req.headers.get("CF-Connecting-IP") || "unknown" })).success
    )
      return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
    return env.ROOM.get(env.ROOM.idFromName(room)).fetch(req);
  },
};
