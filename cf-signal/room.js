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
      Array.isArray(m.paths) && m.paths.length === 1 && ["dc", "quic", "relay"].includes(m.paths[0]) &&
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

// Only socket metadata survives hibernation. Never attach frames or write room data to SQLite.
export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    this.sockets = new Map();
    this.routes = new Map();
    for (const ws of ctx.getWebSockets()) {
      const state = ws.deserializeAttachment();
      if (!state || state.phase === "closed") continue;
      this.sockets.set(ws, state);
      if (state.phase === "node") {
        this.host = ws;
        this.policy = state.policy;
      } else if (state.policy && !this.host) this.policy = state.policy;
      if (state.phase === "device") this.routes.set(state.sid, ws);
    }
  }

  save(ws, state) {
    ws.serializeAttachment(state);
    this.sockets.set(ws, state);
  }

  close(ws, code = 1008) {
    const state = this.sockets.get(ws);
    if (!state) return;
    this.sockets.delete(ws);
    ws.serializeAttachment({ phase: "closed" });
    if (this.host === ws) {
      this.host = null;
      for (const device of this.routes.values()) this.close(device);
      // Keep the key pin and join limits across a rebind while challenges are pending.
      for (const [pending, challenge] of this.sockets) {
        challenge.policy = this.policy;
        this.save(pending, challenge);
      }
    } else if (state.phase === "device") {
      this.routes.delete(state.sid);
      if (this.host && state.room.startsWith("i_") && code !== 1000) {
        const host = this.sockets.get(this.host);
        host.policy.failures++;
        this.save(this.host, host);
      }
    }
    try {
      ws.close(code);
    } catch {}
  }

  webSocketClose(ws) {
    this.close(ws);
  }
  webSocketError(ws) {
    this.close(ws);
  }

  expire() {
    const now = Date.now();
    for (const [ws, state] of this.sockets) {
      // Auto-replies never run JS. Check freshness lazily on actual room traffic.
      const last = state.phase === "node" && this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (now >= Math.max(state.deadline, last ? last.getTime() + 90000 : 0)) this.close(ws);
    }
  }

  // A single alarm replaces per-socket timers, which would pin the object in memory.
  // Only incomplete handshakes require an alarm. An idle node must stay asleep.
  async alarm() {
    this.expire();
    const pending = [...this.sockets.values()].filter(s => s.phase !== "node");
    if (pending.length) await this.ctx.storage.setAlarm(Math.min(...pending.map(s => s.deadline)));
  }

  async fetch(req) {
    this.expire();
    if (this.sockets.size >= 20) return new Response(null, { status: 429 });
    const room = new URL(req.url).searchParams.get("room");
    const [client, ws] = Object.values(new WebSocketPair());
    const nonce = random(),
      id = random(),
      deadline = Date.now() + 10000;
    this.ctx.acceptWebSocket(ws);
    this.save(ws, {
      phase: "challenge",
      room,
      nonce,
      id,
      deadline,
      policy: this.host ? undefined : this.policy,
    });
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > deadline) await this.ctx.storage.setAlarm(deadline);
    ws.send(text({ t: "challenge", v: 1, ws: id, nonce, ttl: 10 }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, data) {
    this.expire();
    const state = this.sockets.get(ws);
    if (!state) return;
    const { phase, room } = state;
    const close = (code) => this.close(ws, code);
    const send = (m) => ws.send(text(m));
    try {
      if (typeof data !== "string") return close();
      const n = bytes(data).length;
      if (n > 32768) return close(1009);
      const m = JSON.parse(data);
      if (text(m) !== data) return close();
      if (phase === "challenge") {
        if (m.v !== 1 || m.nonce !== state.nonce || m.ws !== state.id || m.room !== room) return close();
        if (m.t === "bind") {
          state.phase = "binding";
          if (!(await verifyBind(m)) || !this.sockets.has(ws) || Date.now() >= state.deadline)
            return close();
          if (this.policy && this.policy.ed !== m.ed) return close();
          this.policy ??= { ed: m.ed, joins: [], failures: 0 };
          // Immediately evict any stale/half-open host socket owned by the same verified node
          // so daemon reconnects never hit a 90s zombie-socket lockout.
          if (this.host && this.host !== ws) this.close(this.host, 4000);
          this.host = ws;
          this.save(ws, { phase: "node", room, deadline: Date.now() + 90000, policy: this.policy });
          if (this.sockets.size === 1) await this.ctx.storage.deleteAlarm();
          return send({ t: "bound", lease: 90, heartbeat: 20 });
        }
        if (m.t !== "join" || !exact(m, "nonce room sid t v ws") || !token(m.sid, 22)) return close();
        const host = this.sockets.get(this.host);
        if (host) host.policy.joins = host.policy.joins.filter((x) => x > Date.now() - 60000);
        if (
          !host ||
          host.policy.joins.length >= 24 ||
          this.routes.size >= 12 ||
          this.routes.has(m.sid) ||
          host.policy.failures >= 5
        ) {
          send({ t: "error", code: "UNAVAILABLE", retry_after: 5 });
          return close();
        }
        host.policy.joins.push(Date.now());
        this.save(this.host, host);
        this.save(ws, {
          phase: "device",
          room,
          sid: m.sid,
          deadline: Date.now() + 60000,
          step: node(room) ? 2 : 0,
          total: 0,
        });
        this.routes.set(m.sid, ws);
        return send({ t: "joined", sid: m.sid });
      }
      if (phase !== "node" && phase !== "device") return close();
      const device = this.routes.get(m.sid);
      if (!device && phase === "node" && (m.t === "answer" || m.t === "pair.accept")) return;
      const route = this.sockets.get(device);
      if (!route || (phase === "device" && ws !== device) || (route.step % 2 === 1) !== (phase === "node"))
        return close();
      if ((route.step < 2 && n > 2048) || (route.total += n) > 73728) return close(1009);
      if (!validFrame(m, ["pair.init", "pair.accept", "offer", "answer"][route.step], room)) return close();
      (phase === "node" ? device : this.host).send(data);
      if (++route.step === 4) this.close(device, 1000);
      else this.save(device, route);
    } catch {
      close();
    }
  }
}
