# Loom signaling

Deploy this Worker to its own host. Leave the static shell and every existing
Tunnel route alone. A compatible self-hosted WSS implementation can replace it.

Official relay discovery and ticket issuance live in `cloud.loomd.dev` (not in
`cf-signal`). By default `cf-signal` operates as pure free signaling forwarding:
`GET /` and `GET /v1/info` omit `relay_urls`, and `POST /relay/ticket` /
`POST /v1/relay/ticket` return `410 RELAY_TICKETS_MOVED`. During zero-downtime
migration, setting `LEGACY_RELAY_TICKETS = "true"` temporarily keeps the legacy
anonymous whitelist relay endpoints active; unset it (or set `"false"`) once
clients have signed in to `cloud.loomd.dev`.

## Local validation and optional deployment

Pure-Sidra (`cloudflare.sdr @ 78ec822eaeeb5ce2c34c5ec60b08171d84f1aef6`) compiled to WasmGC (`build/cf_signal.wasm`) with a thin platform glue shell in `src/worker.mjs`.

Use Sidra and Node 22 or later in this directory.

~~~sh
sidra check
sidra verify
sidra test
sidra build --target wasm-gc
npm ci
npm test
npx wrangler@4 deploy --dry-run
~~~

The checked-in Worker serves `wss://signal.loomd.dev/v1/ws` and accepts browser
connections from `https://app.loomd.dev`. Native nodes can omit Origin.
For a new deployment change the Worker name, custom domain and rate-limit
namespace in wrangler.toml. Set ORIGINS to the exact shell origins, separated
by commas without spaces.

~~~toml
[vars]
ORIGINS = "https://app.example.org"
~~~

Run **npx wrangler@4 deploy** only in the target account. Set the node's
remote.signal_url to wss://YOUR-WORKER/v1/ws. A reverse proxy can strip a
custom path prefix before forwarding upgrades. Disable access logs for queries,
frame bodies and request traces. No KV, D1, R2, account, TURN or origin binding
is needed. The SQLite-backed Durable Object uses a single alarm for deadlines.
WebSocket attachments hold only live handshake state and rate counters.
No frame payloads or room records are written to SQLite.

## Wire contract

GET / or /v1/info returns the version, frame size and attempt TTL. Upgrade
GET /v1/ws?room=... with a full node ID or i_ followed by the invite ID.
The challenge expires in 10 seconds. The node signs a bind covering the
socket nonce, room and public key. Bind uses the domain loom/signal/1/bind,
a zero byte and canonical UTF-8 JSON excluding sig. The node sends ping every
30 seconds for a 90 second lease. The runtime auto-replies without waking
the room. Only pending handshakes schedule alarms. On the next real event,
the room checks the runtime's last auto-response timestamp before routing. The client echoes its challenge in join,
waits for joined, then sends a single encrypted offer. The node sends one
encrypted answer. Invitation rooms additionally require pair.init followed by
pair.accept before the offer. The invitation contains exactly one transport
in paths, ["dc"], ["quic"], or ["relay"]. The signed HPKE exchange carries SDP
for WebRTC, numeric UDP endpoints, ALPN and a SHA-256 certificate pin for QUIC,
or ephemeral key material for encrypted relay fallback. All transports share the
same frame budget and routing rules.
Only canonical JSON text is accepted. See `src/wire.sdr`, `src/room.sdr` and the local tests for
exact keys, lengths and direction checks.

The room forgets the route after the answer, either disconnect or 60 seconds.
The WebSocket Hibernation API restores active routes from socket attachments
on wake. A disconnected socket requires a fresh handshake. There is no history,
arbitrary send or offline queue. Rate limits are 30 upgrades
per IP per minute at the edge, 12 joins per room per minute and eight pending
routes. Each attempt allows up to 72 KiB, with 32 KiB per frame and 2 KiB per
pairing message. Five failed invitation attempts require a new ticket.

The host sees IP addresses, room identifiers, timing and sizes. It cannot
inspect HPKE ciphertext. Official clients send only handshake data here. Once
connected they send requests, events and attachments over the authenticated
DataChannel or QUIC streams. Removing the Worker interrupts new connections only.
