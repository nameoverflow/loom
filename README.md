# Loom

A lightweight, **sessionless, task-centric personal agent** written in pure **Sidra (`.sdr`)** — distilled from first principles into a single zero-Docker native binary with an embedded WebUI powered by [`sidra-lang/web.sdr`](https://github.com/sidra-lang/web.sdr) and Carafe WasmGC.

## Core Design

1. **Sessionless Async Router + Restrained Persistent Spaces ("Isolate Attention, Share Capabilities") + Isolated CLI Tasks**:
   - Supports the default `"main"` Space (`sessions/router.jsonl`, 100% backward-compatible) plus long-lived domain Spaces (`spaces.json`, `sessions/router_<id>.jsonl`, `spaces/<id>/MEMORY.md`) with independent concurrent Router actors/locks, Space-scoped Tasks & wake routing, optional default `workdir`/`model`/`thinking_level`/`instructions`, and shared accounts, MCP, Skills, IM channels, and cross-space read-only `search(space="all")`.
   - Each Space's continuous, interruptible Router handles quick lookups (`read_file`, `http_request`, `web_search`, `search`, `memory_update`) and delegates real coding, shell, browser, or multi-step work to isolated external CLI Workers (`task_create`, `task_send`, `task_cancel`, `trigger_create`).
   - **Explicit Egress (`send_message`)**: Plain assistant text stays silent internal thought; every user-visible reply or proactive cross-channel IM delivery goes explicitly through `send_message(text, files?, channel?)`.
   - **Writes-First Proactive Wake**: When a background Task finishes, needs input, or a Trigger fires, Router wakes automatically and posts a concise update.
2. **Clean 4+1 Task State Machine & Crash Recovery**:
   - Task states are simply `Running` | `NeedsInput(question)` | `Done` | `Failed(err)` | `Cancelled` — no mandatory exact-version approval ceremony.
   - Sending a follow-up message (`task_send` or direct Task chat) to `Running`, `NeedsInput`, `Done`, or `Failed` cleanly resumes the Worker (`--resume` on its CLI session); only `Cancelled` rejects follow-ups.
   - On restart, orphaned `Running` Job tasks recover safely to `NeedsInput` rather than silently hanging or blindly re-executing side effects.
3. **Pure External CLI Workers + Native MCP Passthrough (`src/cli_worker.sdr`, `src/mcp.sdr`, `src/runtime.sdr`)**:
   - Delegates execution directly to `cli:agy`, `cli:claude`, `cli:pi`, `cli:codex` (or custom commands via `$LOOM_TASK_PROMPT`) over piped `sys.proc.spawn` streaming with a Stall Watchdog (silent model/protocol hang detection when no tool call is open) and a configurable sliding inactivity timeout `cli_worker_timeout_ms` (default 30 min without output; `0` disables while keeping the Stall Watchdog).
   - Persists `cliSessionId` (`conversation_id` / `session_id` / `thread_id`) for true `--resume`, streams live progress over SSE, serializes concurrent follow-ups via per-task `MVar` locks, and terminates child process groups (`SigTerm` -> `SigKill`) on `cancel`.
   - Passes `[[mcp_servers]]` straight into each CLI's native MCP runtime: `agy --settings`, `claude --mcp-config`, Pi MCP registration, and `codex -c mcp_servers.*` (including `@playwright/mcp` browser automation and the included zero-dependency macOS Computer Use MCP server in `tools/macos-computer-use/`).
   - Optional `isolate_branch: true` on `task_create` spins up an isolated `git worktree` under `<dataDir>/worktrees/<tid>` on branch `loom/<tid>`, previewable in WebUI via `GET /api/tasks/:tid/diff`.
4. **Unified Trigger Primitive (`TriggerTask`, `src/schedule.sdr`, `src/daemon.sdr`)**:
   - One `Trigger` model covers one-shot reminders (`at` / `in_minutes`), recurring schedules (`cron` with 5-field expressions, `@hourly`/`@daily`/`@weekly`/`@monthly`, and timezone offsets), and periodic watchers (`every` / `interval_ms`).
   - Optional zero-token shell guard (`guard_cmd`): runs the shell check locally at 0 tokens and only wakes the Worker/Router when stdout digest changes, auto-pausing into `NeedsInput` after 3 consecutive guard failures.
5. **Anti-Amnesia & Flat Markdown Skills (`src/handover.sdr`, `src/skills.sdr`)**:
   - **Zero-LLM Context Handover** triggers only on real context pressure (`context_soft_cap`), model switch, or manual handover (no 5-minute cold-cache amnesia), paired with unified `search` across Router history and all Task transcripts plus 4 KB replaceable `WORKSPACE_MEMORY.md` and optional read-only `[[external_memories]]` mounts (e.g. still.fail & Hermes `§`-delimited memories with `exclude_contains` filtering).
   - **Flat `skills/` Directory + Read-Only `[[external_skills]]` Mounts**: Plain `<dataDir>/skills/<id>/SKILL.md` files (with starter `office-docs` auto-seeded if absent) plus optional read-only external skill directories (`max_depth`, hidden-dir skip, glob `exclude`, priority dedup `local > external`), hot-reloaded on every turn into both Router and fresh CLI Worker sessions as a `(name, path, description)` index; local Loom skills are projected via safe symlinks into `agy`, `codex`, and `claude`.
6. **Multi-Account Quota Pool & 6-Platform IM Gateway (`src/accounts.sdr`, `src/im.sdr`, `src/im_send.sdr`)**:
   - `still.fail`-compatible multi-account urgency-weighted load balancing, quota inspection, sticky sessions, and automatic 429/auth failover across `agy`, `claude`, `pi`, `codex`, `openai`, and `anthropic`.
   - Built-in IM adapters for WeChat Personal iLink Bot (QR scan, zero public IP), Telegram long polling, Slack Socket Mode, WeCom AI Bot WebSocket, Feishu Event Webhook, and generic signed Webhook — with per-channel allowlists, direct chat/thread-to-Task binding (`/bind <task_id>`, `/unbind`), and zero-token slash commands (`/status`, `/tasks`, `/cancel`, `/handover`, `/accounts`).
7. **Focused 5-View Pure-Flat Carafe WasmGC WebUI (`ui/`, `src/webui.sdr`)**:
   - Five focused views: **Router** (main chat + Handover + Needs Input cards), **Task** (isolated transcript + Git Diff + follow-up composer), **Accounts**, **IM**, and **Settings** (with Workspace Memory & Trigger tick built in).
   - Pure-flat solid fills and crisp 1px borders (zero gradients, zero drop shadows), with Markdown tables/code, `$$...$$`-only LaTeX math, inline Mermaid/SVG, native interactive `viz` widgets, Auth Gate (`auth_token` / `LOOM_AUTH_TOKEN`), and `loom service install|uninstall|status` for macOS LaunchAgent supervision.

## Module Architecture (`src/`)

- `types.sdr` — Closed domain ADTs (`TaskStatus`, `TaskKind`/`TriggerSpec`, `WorkerBackend`, `AttachmentRef`, `McpServerConfig`, `TurnSource`, `ImReplyTarget`) and pure state transitions
- `schedule.sdr` — Zero-dependency pure Sidra civil calendar, timezone offset detection, and 5-field Cron evaluator/validator
- `media.sdr` — `SafeArtifactName` opaque boundary, binary-safe RFC 4648 Base64 codec (`ImmArray Int`), and `file_ref` attachment I/O
- `runtime.sdr` — `Send`-safe `RuntimeHub` (interruptible Router actor state, per-task `MVar` locks, live worker & active `Child` process-group registry, SSE progress, outbound IM sinks)
- `accounts.sdr` — Multi-account CLI home isolation, quota parsing, urgency-weighted scheduling, and sticky/failover pool
- `im_send.sdr` / `im.sdr` — Outbound & inbound IM adapters (WeChat iLink, Telegram, Slack, WeCom, Feishu, Webhook), durable receipts, thread bindings, and zero-token slash commands
- `cli_worker.sdr` / `mcp.sdr` — Streaming external CLI Worker engine (`agy`, `claude`, `pi`, `codex`, custom) with `--resume` and native MCP config passthrough
- `dev_tools.sdr` — Git worktree isolation/diff, thin `http_request`, and webhook notifier
- `store.sdr` — `loom.toml`, append-only JSONL transcripts, atomic Task JSON, monotonic ID allocation, memory & notifications
- `provider.sdr` — OpenAI/Anthropic HTTP/HTTPS (with multimodal image blocks), CLI providers (`agy`/`pi`/`codex`/`claude`), and `mock`
- `worker.sdr` / `router.sdr` / `daemon.sdr` / `handover.sdr` / `skills.sdr` / `webui.sdr` / `main.sdr`

## Quick Start

```sh
# Run backend & headless UI test suites (25 backend tests + Carafe UI spec)
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# Build single native binary
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom

# Build optional macOS native Computer Use MCP server
MACOSX_DEPLOYMENT_TARGET=14.0 swiftc -O -target arm64-apple-macosx14.0 \
  tools/macos-computer-use/main.swift \
  -framework AppKit -framework ApplicationServices -framework CoreGraphics \
  -o build/loom-macos-computer-use

# Start built-in WebUI + background Trigger/Watchdog daemon
./build/loom serve --host 127.0.0.1 --port 7420

# Start persistent full-stack live-reload supervisor (UI HMR + backend auto-build, drain-before-swap & auto-rollback)
./build/loom dev --source ~/code/loom --host 127.0.0.1 --port 7420

# Install / check / remove macOS LaunchAgent (~/Library/LaunchAgents/com.loom.agent.plist)
# Pass `--dev --source ~/code/loom` for always-on dogfooding & safe self-improvement (optional `--test-gate`)
./build/loom service install --dev --source ~/code/loom --host 127.0.0.1 --port 7420
./build/loom service status
./build/loom service uninstall

# Start WebUI HMR only (requires Python 3 and Sidra, watches ui/src + ui/web)
./build/loom serve --host 127.0.0.1 --port 7420 --hmr --ui-dir ui

# CLI commands
./build/loom chat
./build/loom tasks
./build/loom search "keyword"
./build/loom show t1
./build/loom send t1 "please also add tests"
./build/loom trigger-tick
./build/loom handover "moving to next milestone"
./build/loom wechat-login
./build/loom accounts --refresh
./build/loom account-login agy_work
./build/loom daemon
```

## Multi-Account Load Balancing (`[[accounts]]`)

```toml
[[accounts]]
id = "agy_1"
name = "Personal Google"
provider = "agy"
home = "~/.stillfail/homes/cyhwang1021-gmail-com"

[[accounts]]
id = "agy_2"
name = "Secondary Google"
provider = "agy"
home = "~/.loom/accounts/agy_2"

[[accounts]]
id = "anthropic_fallback"
name = "Anthropic API Fallback"
provider = "anthropic"
api_key = "sk-ant-..."
model = "claude-sonnet-4-6"
billed_per_use = true
fallback = true
priority = 1
```

### Google AI Ultra via Pi

Install the official Pi CLI (tested with 1.10.0). Add an isolated account and run
`loom account-login pi-ultra`. Pi stores and renews its OAuth credentials in
`~/.loom/homes/pi-ultra/pi/`. Sign in again when Google requires it.

```toml
[[accounts]]
id = "pi-ultra"
provider = "pi"
home = "homes/pi-ultra"
max_concurrent_sessions = 8
# Optional per-account exclusions
disabled_models = ["gemini-4-carbon", "gemini-3.5-flash-lite"]
```

The Router and Workers can select Pi for Gemini 4 Hydrogen, Neon and Carbon
and Gemini 3.5 Flash-Lite. The example enables Hydrogen and Neon.
Pi uses `google-ai-ultra/<model>` and a separate `--thinking` option.
All four models share the [Google partner allowance](https://ai.dev/connect),
independent of Antigravity. Scheduled checks use `pi auth check`.
`loom accounts --probe-pi` sends one small request per enabled Pi account,
consuming allowance. For isolated profiles, a successful request is reported
as `quota=ok` for one hour. Otherwise Pi reports no balance (`unsupported`).
No remaining percentage or reset time is inferred.

Pi Router exposes Loom's orchestration and lookup tools plus read-only `grep`,
`find` and `ls`. Use `search` for Loom history and `web_search` for the web
via `search_cli`. Pi Workers also get the configured external MCP servers and
native coding tools. Delegate browser, desktop and shell work to a Worker.

Router `read_file` returns text and image pixels for PNG, JPEG, WebP and GIF
files up to 2 MiB. Use a smaller crop or preview for larger local files.
Pi receives uploaded images directly on prompts and steers, preferring Loom's
compressed previews (up to six images, 2 MiB each and 4 MiB total per input).
Run `python3 tests/pi_vision_spec.py` to check both paths with a local Google
Interactions fixture and a temporary Pi profile.

## Configuration (`~/.loom/loom.toml`)

```toml
# Official CLI providers (zero extra API key needed, reuses your local logged-in CLI):
provider = "agy"                  # "agy" | "codex" | "claude" | "pi" | "openai" | "anthropic" | "mock"
model = ""                        # optional model override; empty uses CLI default
search_cli = "auto"               # "auto" | "agy" | "codex" | "claude" (used by `web_search` tool)
default_worker_backend = "cli:agy" # "cli:agy" | "cli:claude" | "cli:pi" | "cli:codex"
cli_worker_timeout_ms = 1800000   # 30 min sliding inactivity timeout without output (0 = disabled)
notify_macos = false              # optional osascript fallback for headless CLI use (WebUI uses native browser notifications)
notify_webhook = ""               # optional Feishu bot or generic JSON webhook URL
auth_token = ""                   # optional WebUI/API bearer/cookie token (or set LOOM_AUTH_TOKEN)
context_soft_cap = 120000
max_tool_output_bytes = 12288

# MCP servers passed directly into `agy --settings`, `claude --mcp-config`, Pi MCP registration, and `codex -c`:
[[mcp_servers]]
name = "browser"
command = "npx"
args = ["-y", "@playwright/mcp@latest", "--headless", "--user-data-dir", "/Users/you/.loom/browser-profile"]
[mcp_servers.env]
PLAYWRIGHT_SKIP_BROWSER_GC = "1"

[[mcp_servers]]
name = "macos"
command = "/Users/you/.local/bin/loom-macos-computer-use"
args = []

# Optional built-in IM channels (`loom serve` runs pull/WS channels automatically):
# 0. WeChat Personal iLink Bot (QR scan, auto-loaded from ~/.loom/wechat_*.json):
#    Run `./build/loom wechat-login [name] [--space <space_id>]` or click "Connect WeChat" in WebUI -> IM tab.
# 1. Telegram / 2. Slack Socket Mode / 3. WeCom AI Bot WS / 4. Feishu Webhook / 5. Generic Webhook
#    Configured via [[im_channels]] entries (supports optional `default_space = "<space_id>"`).
```

## Direct nodes and the static WebUI

### Pair a browser or Apple device

Keep Loom bound to 127.0.0.1. Pairing is opt-in. To use the
[standalone WebUI](https://app.loomd.dev/) with Loom's public signaling
service, add this table to loom.toml. For [self-hosted signaling](cf-signal/README.md),
replace the URL with your own endpoint.

~~~toml
[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws"
stun_urls = []
max_peers = 8
quic = true
ipv6 = true
~~~

Run **loom serve**, then **loom pair** in a second terminal using the
same data directory. Open the trusted WebUI, scan the terminal QR or paste
the complete L1 code including the server suffix. Treat the code like a
temporary password. It expires after five minutes and can be redeemed once.
Every paired device, including previously paired devices, can start Workers
with the node's OS permissions, change settings, and invite or revoke devices.
Only pair devices you fully trust. The legacy **--owner** flag is optional and
has no effect.

- **loom pair cancel** cancels all pending invitations.
- **loom devices** lists public identities and revocation history.
- **loom devices revoke FULL_DEVICE_ID** revokes a device. If you revoke all
  devices, run **loom pair** locally to reconnect. Removing a browser profile
  only erases local data.
- Back up identity/ and devices.json together. Never run two nodes with the
  same private keys. Do not restore an old grant table over newer revocations.
- The browser needs a secure context and non-exportable Ed25519 and X25519
  keys that survive IndexedDB round trips. If the storage probe fails, use
  Chrome or another supported browser. An incompatible browser cannot enroll.
- Without STUN, LAN hosts and usable IPv6 interfaces still work. For NAT traversal
  configure a STUN binding server on the node and in the browser's advanced
  settings. TURN is rejected. An offline indication means direct connectivity
  failed. Drafts stay local. Check the node, local network permission and UDP.
  There is no automatic HTTP or relay fallback.
- Disable remote access by setting enabled to false. The node keeps its identity
  and grant table. Set `quic = false` to keep WebRTC only or `ipv6 = false`
  to limit both listeners to IPv4. An explicit legacy bookmark is independent.

### Native Apple direct connections

Use a **self-hosted copy of the updated cf-signal** for initial testing. The
previous version accepts only WebRTC invitations. Updating a node or the
static site alone does not update a deployed signaling service.

1. Start the node with the WSS settings above, then run `loom pair`. In
   **添加 Loom**, scan that invitation or paste the full code. Grant camera
   permission for scanning and local network access for LAN connections.
   Enter your own STUN addresses on both sides for IPv4 traversal, for
   example `stun:stun.example.org:3478`. An empty list sends no STUN discovery.
2. The device checks the node signing key, encrypted answer and ephemeral
   certificate pin. It proves possession of its own keys on the QUIC control
   stream using the signed transcript and the [TLS exporter](https://www.rfc-editor.org/rfc/rfc9266.html).
   The node applies the same device permissions as WebRTC to every stream.
3. Hosts on the LAN including ULA get the first attempt. Global IPv6 follows
   at 250 ms and IPv4 server-reflexive candidates at 600 ms. The first
   authenticated path wins. Browser ICE still controls final WebRTC nomination.
   If direct UDP fails, check local network access, IPv6, STUN and firewall
   rules. There is no automatic fallback to HTTP, TURN or a Tunnel.
4. The device-only Keychain record holds the keys, node identity and WSS
   settings. The profile list in Application Support contains only public
   metadata. Reopen the saved node after an interrupted grant. The private
   profile directory caches the last working QUIC endpoint and certificate pin
   for up to a day. On path changes the client probes the existing connection
   first, then tries the pinned address with a fresh signed handshake. Only a
   failed direct attempt requires signaling. A boot change resets
   replay cursors while keeping drafts and queued messages. After six failed
   attempts, foreground the app or select the node again. A revoked device
   needs a new invitation. Remove its old profile only after saving local drafts.

Build an iPhone app with `./scripts/build_ios.sh`. Verify that the output
includes a provisioning profile and an Apple Development signature. For a
local macOS Metal build use the shared Apple entry point under ios/.

~~~sh
cd ios
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --target macos-app --release -o build/mac/Loom.app
codesign --verify --deep --strict build/mac/Loom.app
build/mac/Loom.app/Contents/MacOS/Loom --smoke
~~~

This macOS development bundle uses ad hoc signing and the local OpenSSL 3.6+
installation. Distribution signing, notarization and clean-machine testing
are separate release checks.

### Safari key storage

[WebKit 328001](https://bugs.webkit.org/show_bug.cgi?id=328001) was fixed in
[326139@main](https://commits.webkit.org/326139@main). Test the actual engine
instead of inferring support from a Safari version. Before contacting a node,
Loom tests structured cloning and IndexedDB readback, checks that both private
keys remain non-exportable, then signs and decrypts with the restored keys.
Wrapping an exportable X25519 key would allow private-key extraction during
enrollment. Passkeys also do not supply the same X25519 decryption identity.
If the probe fails or times out, use the native app or a compatible browser.
No private bytes, bearer token or alternative key type are stored as a workaround.

### Optional signed HTTPS

For a direct TLS endpoint without signaling, use the following **alternative**
table with an origin you control, a matching certificate chain and an
unencrypted private key readable only by the node owner. This opens a separate
TLS 1.3 listener on the specified numeric interface and origin port. The
browser must trust the certificate. The configured address must reach the node
directly. Do not put a CDN or Tunnel in front of it.

~~~toml
[remote]
enabled = true
direct_urls = ["https://node.example.org:8443"]
bind = "127.0.0.1"
tls_cert = "/absolute/path/fullchain.pem"
tls_key = "/absolute/path/key.pem"
allowed_web_origins = ["https://app.example.org"]
~~~

Set bind to the intended network interface when remote access is required.
This version accepts one direct origin. With signal_url also configured, new
invitations select WebRTC or native QUIC. A signed challenge, proof of key possession and
per-request HTTP signatures protect the dedicated TLS entry point. Legacy
cookies and API tokens grant no access here.

When both endpoints are enabled, the signed WebRTC welcome advertises the
dedicated HTTPS origin. A returning browser can exchange a fresh encrypted
offer at `/v1/offer` there before opening a signaling WebSocket. This route
requires the original device signature and cannot redeem an invitation.
With WSS alone the browser probes its existing DataChannel on resume. A new
PeerConnection still needs signaling because ICE credentials, port and signed
SDP are per attempt. The browser never replays a cached SDP.

### Legacy bookmarks


Open the node's own WebUI for a same-origin session. The standalone site opens its node picker without probing its host. In **高级设置**, select **使用旧版直达地址**, then **添加并连接** with a name, an exact HTTP(S) origin such as `https://node.example.org`, and the node's access token. Use HTTPS outside a trusted development network. The browser can block insecure requests from an HTTPS page.

For a cross-origin WebUI, set both top-level keys in the **node's** `loom.toml` before any tables.

```toml
auth_token = "replace-with-a-private-random-value"
allowed_web_origins = ["https://app.example.org"]
```

Use the actual static site's origin including any non-default port and no trailing slash. The browser uses a Bearer token held in memory and refuses redirects. A legacy connection requires a missing capabilities endpoint (HTTP 404) and valid auth and state responses. Legacy nodes have no verified key. Use an older node's own UI if it lacks CORS support. Check the certificate, browser local network permission and allowed origin on connection failure.

Each window selects its own node. Switch from the sidebar or mobile header. Edit the name and token from the picker. A different origin requires a new bookmark to keep the old drafts and queue isolated. Sign-out closes the node in other tabs. Deleting it also removes its local data. Unattributed pre-upgrade data is never replayed. A file interrupted by a switch must be selected again. Apple clients keep legacy bookmarks separate from paired profiles and ignore the old gateway configuration.

### Cloudflare deployment

Each Worker has its own custom domain. Run the relevant command from the
repository root after checking the target account with `npx wrangler@4 whoami`.
For a fork, change the Worker names, domains and signaling origins first.

| Service | Worker | Deploy |
| --- | --- | --- |
| [Homepage](https://loomd.dev/) and www redirect | loomd-site | `(cd cf-site && npx wrangler@4 deploy)` |
| [Static WebUI](https://app.loomd.dev/) | loomd-app | `scripts/deploy_cf_shell.sh` |
| [Signaling](https://signal.loomd.dev/v1/info) | loomd-signal | `(cd cf-signal && npx wrangler@4 deploy)` |

Keep existing Worker routes and Tunnels separate. The static WebUI has only
an assets binding. Pairing and legacy bookmarks are explicit choices.

### Local transport tests

For local transport verification run the following after building the binary and UI.
Use Node 22+, Chrome, OpenSSL 3 and Playwright. Install test dependencies
with npm ci in cf-signal/ and tests/.

~~~sh
node tests/p2p_spec.mjs
node --test tests/quic_e2e.mjs
node --test tests/signal_spec.mjs cf-signal/tests/room.test.mjs
LOOM_BROWSER_TEST=1 CHROME_CHANNEL=chrome node --test tests/shell_direct_spec.mjs
LOOM_BYTES=75497472 LOOM_NUMERIC_HOSTS=1 node --test tests/rtc_e2e.mjs
LOOM_SOAK=1 node --test --test-force-exit tests/rtc_e2e.mjs
~~~

The native integration test runs the shared Apple transport on macOS against
an isolated mock-provider node and a local TLS signaling Worker. It injects
network changes and a test-only IPv6 loopback destination, checks revocation
and validates a 72 MiB transfer. It uses an in-memory credential round trip
and a test CA. Set PROBE_KEYCHAIN=1 to also write, read and delete a fresh
test credential in the local Keychain. Camera, keychain unlock on iOS,
public IPv6 and carrier NAT still
require separate physical-device checks.

The numeric-host run uses Chrome's synthetic media device. The soak run
disconnects both local services and verifies the DataChannel past renewal.
Set OPENSSL to the OpenSSL 3 executable if the system binary lacks -addext.
Run node tests/safari_store.mjs on a Mac to check the installed Safari
enrollment guard. REQUIRE_SAFARI_PAIRING=1 requires actual key recovery.

## WebUI updates

Run `MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build` before building the native binary after a UI edit. The same builder stamps the HTML and `/ui-version.json` for `serve --hmr` and `./scripts/deploy_cf_shell.sh`.

Open tabs check the static origin on resume, SSE reconnect, supervisor generation change and every 30 seconds on the visible leader tab. Only dev HTML subscribes to `/__hmr`, where Wasm-only builds swap in place. Other updates restore the route and Carafe view state after navigation. Compare the page’s `meta[name=loom-ui]` with the same origin’s manifest to diagnose a stale deployment. The backend health ETag can legitimately differ.
