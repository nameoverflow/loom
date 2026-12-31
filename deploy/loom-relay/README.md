# `loom-relay` — Pure-Sidra Encrypted Dumb Relay

`loom-relay` is a single-binary, zero-external-daemon pure-Sidra WSS relay that forwards end-to-end encrypted Loom RPC frames only between short-lived ticket-authorized node/device pairs.

It refuses to start unless configured with either `--ticket-pubkey` (official Ed25519 cloud-ticket mode) or `--ticket-secret` / `--ticket-secret-file` (self-hosted HS256 mode).

## 1. Build Standalone Single Binary

```sh
# Linux (on VPS or CI)
(cd relay && sidra build --release -o ../build/loom-relay)

# macOS (always pass deployment target)
(cd relay && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o ../build/loom-relay)
```

Or reuse the built-in subcommand directly from the `loom` binary:

```sh
loom relay serve --listen 127.0.0.1:8443 --ticket-pubkey "$LOOM_RELAY_TICKET_PUBKEY"
```

## 2. Official `cloud.loomd.dev` Mode (`--ticket-pubkey`, Default)

Official relay discovery and short-lived Ed25519 ticket issuance live in `cloud.loomd.dev` (not in `cf-signal`, which operates as pure free signaling and returns `410 RELAY_TICKETS_MOVED` on legacy ticket endpoints).

When started with `--ticket-pubkey` / `LOOM_RELAY_TICKET_PUBKEY`, `loom-relay` enforces **strict ticket-only forwarding**:
- Every data connection must present a valid Ed25519 ticket issued by `cloud.loomd.dev` (`t: "auth"` with `lrt1.*`).
- Ticketless shortcuts (`t: "standby"`, `t: "direct_dial"`, `t: "auth_direct"`) and missing tickets are rejected immediately with WebSocket close `4003` and `code: "RELAY_AUTH_REQUIRED"`.
- No shared secret is stored on the relay host — only the 32-byte base64url Ed25519 public key.

Deploy on Linux VPS (systemd + Caddy / Nginx):

```sh
chmod +x deploy/loom-relay/install.sh
sudo LOOM_RELAY_TICKET_PUBKEY="<base64url-32-byte-ed25519-pubkey-from-cloud.loomd.dev>" \
  ./deploy/loom-relay/install.sh ./build/loom-relay
```

`install.sh` writes `LOOM_RELAY_TICKET_PUBKEY` and `LOOM_RELAY_AUTH_ARGS=--ticket-pubkey <pubkey>` into `/etc/loom-relay/env`.

Place `Caddyfile.example` or `nginx.conf.example` in front for WSS on port 443 (or pass `--listen 0.0.0.0:443 --tls-cert <pem> --tls-key <key>` for native TLS 1.3), then verify:

```sh
curl -s http://127.0.0.1:8443/healthz
```

## 3. Self-Hosted Single-Owner Mode (`--ticket-secret`, Accountless)

Users running their own private `loom-relay` do not need a `cloud.loomd.dev` account and bypass the 5 MB public relay transfer cap.

Deploy on Linux VPS:

```sh
sudo LOOM_RELAY_TICKET_SECRET="<>=16 byte shared secret>" \
  ./deploy/loom-relay/install.sh ./build/loom-relay
# Or let install.sh generate a secret at /etc/loom-relay/ticket.secret:
sudo LOOM_RELAY_SELF_HOSTED=1 ./deploy/loom-relay/install.sh ./build/loom-relay
```

Configure `~/.loom/loom.toml` on your node:

```toml
[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws"
relay_enabled = true
relay_url = "wss://relay.example.org/v1/relay"
relay_secret = "<shared-secret-matching-/etc/loom-relay/ticket.secret>"
relay_max_transfer_bytes = 5242880 # applied on public relay; waived on self-hosted relay
```

## 4. Tiered Cloud Quotas & Anti-Abuse Gates

`loom-relay` enforces verified tiered rate, concurrency, transfer, and monthly quota profiles by ticket tier (`standard`, `pro`, `owner` / `self_hosted`). All `owner`, `self_hosted`, and `--unlimited-owners` allowlisted accounts bypass per-account/IP rate limits, concurrency caps, per-transfer caps, and monthly cutoff. Idle token buckets are evicted after 10 minutes of inactivity.

| Tier | Account rate | IP rate | Concurrent (acct / IP) | Single-transfer cap | Monthly breaker |
| --- | --- | --- | --- | --- | --- |
| `standard` (`free`) | `200 KiB/s` | `400 KiB/s` | `8` / `16` | `5 MiB` | Cuts off at `95%` |
| `pro` | `2 MiB/s` (`4 MiB/s` node) | `4 MiB/s` | `32` / `64` | `50 MiB` | Hard stop at `100%` |
| `owner` / `self_hosted` | Unlimited | Unlimited | Unlimited | Unlimited (`0`) | Exempt |

| Gate | Default | Flag / Env |
| --- | --- | --- |
| Per-node token bucket rate limit | `1 MiB/s` (2 MiB burst) | `--rate-limit-bps` / `LOOM_RELAY_RATE_LIMIT_BPS` |
| Per-account rate limit (non-owner) | `200 KiB/s` | `--account-rate-kib` / `LOOM_RELAY_ACCOUNT_RATE_KIB` |
| Per-account burst bucket (non-owner) | `2048 KiB` (`2 MiB`) | `--account-burst-kib` / `LOOM_RELAY_ACCOUNT_BURST_KIB` |
| Per-account concurrent sessions (non-owner) | `8` | `--max-account-sessions` / `LOOM_RELAY_MAX_ACCOUNT_SESSIONS` |
| Per-IP rate limit (non-owner) | `400 KiB/s` | `--ip-rate-kib` / `LOOM_RELAY_IP_RATE_KIB` |
| Per-IP burst bucket (non-owner) | `4096 KiB` (`4 MiB`) | `--ip-burst-kib` / `LOOM_RELAY_IP_BURST_KIB` |
| Per-IP concurrent connections (non-owner) | `16` | `--max-ip-conns` / `LOOM_RELAY_MAX_IP_CONNS` |
| Unlimited owner allowlist (exempt from acct/IP caps) | empty | `--unlimited-owners` / `LOOM_RELAY_UNLIMITED_OWNERS` (comma-separated `ownerId`s) |
| Trust proxy headers (`X-Real-IP` / `X-Forwarded-For`) | loopback peers only (`false`) | `--trust-proxy-headers` / `LOOM_RELAY_TRUST_PROXY_HEADERS` |
| Idle eviction (no business frames) | `300s` (5 min) | `--idle-timeout-sec` / `LOOM_RELAY_IDLE_TIMEOUT_SEC` |
| Single-frame size cap | `65536` (64 KiB) | `--max-frame-bytes` / `LOOM_RELAY_MAX_FRAME_BYTES` |
| Monthly global traffic breaker | `500 GiB` (80% warn / 95% cutoff, keeps `owner` tier) | `--monthly-cap-gb`, `--warn-pct`, `--cutoff-pct`, `--state-file` |

> **Proxy header trust:** `X-Real-IP` (preferred) and the rightmost valid IP in `X-Forwarded-For` are trusted only when the listener/peer is loopback (`127.0.0.1` / `::1`) or `--trust-proxy-headers` is explicitly enabled. Direct non-loopback connections ignore client-supplied proxy headers.
