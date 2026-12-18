# `loom-relay` — Pure-Sidra Encrypted Dumb Relay (Phase 1)

`loom-relay` is a single-binary, zero-external-daemon pure-Sidra WSS relay that forwards end-to-end encrypted (`X25519 + AES-128-GCM`) Loom RPC frames only between short-lived Ticket-authorized node/device pairs.

## 1. Build Standalone Single Binary

```sh
# Linux (on VPS or CI)
(cd relay && sidra build --release -o ../build/loom-relay)

# macOS (always pass deployment target)
(cd relay && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o ../build/loom-relay)
```

Or reuse the built-in subcommand directly from the `loom` binary:

```sh
loom relay serve --listen 127.0.0.1:8443 --ticket-secret "$LOOM_RELAY_TICKET_SECRET"
```

## 2. Configure `signal.loomd.dev` Whitelist (`cf-signal/`)

Set environment variables & secrets in `cf-signal`:

```sh
cd cf-signal
wrangler secret put RELAY_TICKET_SECRET          # >= 16 bytes shared secret (or RELAY_TICKET_ED25519_KEY)
```

In `cf-signal/wrangler.toml` (`[vars]`):

```toml
RELAY_URL = "wss://relay.loomd.dev/v1/relay"
RELAY_ALLOW_OWNERS = "ln1_your_node_id_here"
# Optional node -> owner mapping:
# RELAY_NODE_OWNERS = "ln1_node_a:owner_alice,ln1_node_b:owner_alice"
```

Non-whitelisted nodes receive `403 RELAY_NOT_WHITELISTED` and stay direct-only (or use their own self-hosted `relay_url`).

## 3. Deploy on Linux VPS (systemd + Caddy / Nginx)

```sh
chmod +x deploy/loom-relay/install.sh
sudo LOOM_RELAY_TICKET_SECRET="<same-secret-as-cf-signal>" ./deploy/loom-relay/install.sh ./build/loom-relay
```

Then place `Caddyfile.example` or `nginx.conf.example` in front for WSS on port 443 (or pass `--listen 0.0.0.0:443 --tls-cert <pem> --tls-key <key>` for native TLS 1.3).

Verify `/healthz`:

```sh
curl -s http://127.0.0.1:8443/healthz
```

## 4. Self-Hosted Relay in `loom.toml`

Users running their own `loom-relay` can bypass the public whitelist and 5 MB public transfer cap in `~/.loom/loom.toml`:

```toml
[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws"
relay_enabled = true
relay_url = "wss://relay.example.org/v1/relay"
relay_secret = "<shared-secret-matching-your-loom-relay>"
relay_max_transfer_bytes = 5242880 # applied on public relay; waived on self-hosted relay
```

## 5. Four Hard Cost Gates

| Gate | Default | Flag / Env |
| --- | --- | --- |
| Per-node token bucket rate limit | `1 MiB/s` (2 MiB burst) | `--rate-limit-bps` / `LOOM_RELAY_RATE_LIMIT_BPS` |
| Idle eviction (no business frames) | `300s` (5 min) | `--idle-timeout-sec` / `LOOM_RELAY_IDLE_TIMEOUT_SEC` |
| Single-frame size cap | `65536` (64 KiB) | `--max-frame-bytes` / `LOOM_RELAY_MAX_FRAME_BYTES` |
| Monthly global traffic breaker | `500 GiB` (80% warn / 95% cutoff, keeps `owner` tier) | `--monthly-cap-gb`, `--warn-pct`, `--cutoff-pct`, `--state-file` |
