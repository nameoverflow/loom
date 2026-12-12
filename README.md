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

Open the node's own WebUI for a same-origin session. The standalone site opens its node picker without probing its host. Select **添加并连接** with a name, an exact HTTP(S) origin such as `https://node.example.org`, and the node's access token. Use HTTPS outside a trusted development network. The browser can block insecure requests from an HTTPS page.

For a cross-origin WebUI, set both top-level keys in the **node's** `loom.toml` before any tables.

```toml
auth_token = "replace-with-a-private-random-value"
allowed_web_origins = ["https://app.example.org"]
```

Use the actual static site's origin including any non-default port and no trailing slash. The browser uses a Bearer token held in memory and refuses redirects. A legacy connection requires a missing capabilities endpoint (HTTP 404) and valid auth and state responses. Legacy nodes have no verified key. Use an older node's own UI if it lacks CORS support. Check the certificate, browser local network permission and allowed origin on connection failure.

Each window selects its own node. Switch from the sidebar or mobile header. Edit the name and token from the picker. A different origin requires a new bookmark to keep the old drafts and queue isolated. Sign-out closes the node in other tabs. Deleting it also removes its local data. Unattributed pre-upgrade data is never replayed. A file interrupted by a switch must be selected again. iOS starts in the same direct-only mode and ignores the old gateway configuration.

To migrate an existing deployment, first verify direct access to each node. Deploy the static site on an independent origin with `scripts/deploy_cf_shell.sh`, then retire the previous Worker route and Tunnel mapping in the hosting account. Only static assets are served. No automatic WebRTC or QUIC upgrade is enabled.

Run `node --test tests/shell_direct_spec.mjs` with Node 22+. For the two-tab Wasm test, install Playwright and Chromium and set `LOOM_BROWSER_TEST=1` (optionally `CHROME_CHANNEL=chrome`).

## WebUI updates

Run `MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build` before building the native binary after a UI edit. The same builder stamps the HTML and `/ui-version.json` for `serve --hmr` and `./scripts/deploy_cf_shell.sh`.

Open tabs check the static origin on resume, SSE reconnect, supervisor generation change and every 30 seconds while visible. Only dev HTML subscribes to `/__hmr`, where Wasm-only builds swap in place. Other updates restore the route and Carafe view state after navigation. Compare the page’s `meta[name=loom-ui]` with the same origin’s manifest to diagnose a stale deployment. The backend health ETag can legitimately differ.
