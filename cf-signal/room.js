// Ordinary (non-hibernating) sockets. On eviction both endpoints must rebind.
const bytes = (s) => new TextEncoder().encode(s);
const b64 = (b) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const decode = (s) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const random = () => b64(crypto.getRandomValues(new Uint8Array(16)));
const token = (s, n) => typeof s === "string" && s.length === n && /^[A-Za-z0-9_-]+$/.test(s);
const exact = (m, fields) => Object.keys(m).sort().join(" ") === fields;
const text = (m) => JSON.stringify(m, Object.keys(m).sort());
const node = (s) => /^ln1_[a-z2-7]{52}$/.test(s);
const device = (s) => /^ld1_[a-z2-7]{52}$/.test(s);
async function verifyBind(m) {
  const { sig, ...base } = m;
  if (!exact(m, "ed nonce role room sig t v ws") || m.role !== "node" || !token(sig, 86) || !token(m.ed, 43))
    return false;
  const pk = decode(m.ed);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", pk));
  let id = "ln1_";
  for (let i = 0; i < 256; i += 5)
    id += "abcdefghijklmnopqrstuvwxyz234567"[
      (((hash[i >> 3] << 8) | (hash[(i >> 3) + 1] || 0)) >> (11 - (i % 8))) & 31
    ];
  if (node(m.room) && id !== m.room) return false;
  return crypto.subtle.verify(
    "Ed25519",
    await crypto.subtle.importKey("raw", pk, "Ed25519", false, ["verify"]),
    decode(sig),
    bytes("loom/signal/1/bind\0" + text(base)),
  );
}
export function validFrame(m, expected, room) {
  if (m.v !== 1 || m.t !== expected || !token(m.sid, 22) || !token(m.sig, 86)) return false;
  if (expected === "offer" || expected === "answer") {
    const offer = expected === "offer";
    return (
      exact(m, "ct enc exp from prev sid sig t to v") &&
      token(m.enc, 43) &&
      Number.isSafeInteger(m.exp) &&
      (offer
        ? device(m.from) && node(m.to) && (!node(room) || m.to === room)
        : node(m.from) && device(m.to) && (!node(room) || m.from === room)) &&
      (offer && node(room) ? m.prev === "" : token(m.prev, 43)) &&
      typeof m.ct === "string" &&
      m.ct.length >= 22 &&
      m.ct.length <= 32768 &&
      /^[A-Za-z0-9_-]+$/.test(m.ct)
    );
  }
  if (
    !room.startsWith("i_") ||
    m.rid !== room.slice(2) ||
    !token(m.c, 22) ||
    !token(m.ed, 43) ||
    !token(m.x, 43) ||
    !token(m.mac, 43)
  )
    return false;
  if (expected === "pair.init")
    return (
      exact(m, "c ed mac paths r rid sid sig t v versions x") &&
      JSON.stringify(m.versions) === "[1]" &&
      JSON.stringify(m.paths) === '["dc"]' &&
      typeof m.r === "string" &&
      /^wss:\/\/[a-z0-9.-]+(:\d+)?\/[a-zA-Z0-9_./-]+$/.test(m.r)
    );
  return (
    expected === "pair.accept" &&
    exact(m, "c ed exp mac node prev rid s sid sig t v x") &&
    token(m.s, 22) &&
    token(m.prev, 43) &&
    node(m.node) &&
    Number.isSafeInteger(m.exp)
  );
}
export class Room {
  constructor() {
    this.routes = new Map();
    this.joins = [];
    this.failures = 0;
    this.open = 0;
  }
  fetch(req) {
    if (this.open >= 20) return new Response(null, { status: 429 });
    const room = new URL(req.url).searchParams.get("room");
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    this.open++;
    const send = (m) => ws.send(text(m));
    const nonce = random(),
      id = random();
    let phase = "challenge",
      sid,
      timer,
      deadline;
    const close = (code = 1008) => {
      if (phase === "closed") return;
      phase = "closed";
      this.open--;
      clearTimeout(timer);
      if (this.host === ws) {
        this.host = null;
        for (const route of this.routes.values()) route.close();
      }
      if (sid && this.routes.get(sid)?.ws === ws) {
        if (room.startsWith("i_") && code !== 1000) this.failures++;
        this.routes.delete(sid);
      }
      try {
        ws.close(code);
      } catch {}
    };
    const lease = (ms) => {
      deadline = Date.now() + ms;
      clearTimeout(timer);
      timer = setTimeout(() => close(), ms);
    };
    lease(10000);
    send({ t: "challenge", v: 1, ws: id, nonce, ttl: 10 });
    ws.addEventListener("close", () => close());
    ws.addEventListener("error", () => close());
    ws.addEventListener("message", async ({ data }) => {
      try {
        if (Date.now() >= deadline || typeof data !== "string") return close();
        const n = bytes(data).length;
        if (n > 32768) return close(1009);
        const m = JSON.parse(data);
        if (text(m) !== data) return close();
        if (phase === "challenge") {
          if (m.v !== 1 || m.nonce !== nonce || m.ws !== id || m.room !== room) return close();
          if (m.t === "bind") {
            phase = "binding";
            if (!(await verifyBind(m)) || phase !== "binding" || this.host || (this.ed && this.ed !== m.ed))
              return close();
            this.host = ws;
            this.ed = m.ed;
            phase = "node";
            lease(90000);
            return send({ t: "bound", lease: 90, heartbeat: 30 });
          }
          if (m.t !== "join" || !exact(m, "nonce room sid t v ws") || !token(m.sid, 22)) return close();
          this.joins = this.joins.filter((x) => x > Date.now() - 60000);
          if (
            !this.host ||
            this.joins.length >= 12 ||
            this.routes.size >= 8 ||
            this.routes.has(m.sid) ||
            this.failures >= 5
          ) {
            send({ t: "error", code: "UNAVAILABLE", retry_after: 5 });
            return close();
          }
          this.joins.push(Date.now());
          phase = "device";
          sid = m.sid;
          lease(60000);
          this.routes.set(sid, { ws, close, deadline, step: node(room) ? 2 : 0, total: 0 });
          return send({ t: "joined", sid });
        }
        if (phase === "node" && data === '{"t":"ping"}') {
          lease(90000);
          return send({ t: "pong" });
        }
        if (phase !== "node" && phase !== "device") return close();
        const route = this.routes.get(m.sid);
        if (!route && phase === "node" && (m.t === "answer" || m.t === "pair.accept")) return; // reply raced a disconnect
        if (
          !route ||
          Date.now() >= route.deadline ||
          (phase === "device" && sid !== m.sid) ||
          (route.step % 2 === 1) !== (phase === "node")
        )
          return close();
        if ((route.step < 2 && n > 2048) || (route.total += n) > 73728) return close(1009);
        if (!validFrame(m, ["pair.init", "pair.accept", "offer", "answer"][route.step], room)) return close();
        (phase === "node" ? route.ws : this.host).send(data);
        if (++route.step === 4) route.close(1000);
      } catch {
        close();
      }
    });
    return new Response(null, { status: 101, webSocket: client });
  }
}
