# Loom

A lightweight, **sessionless, task-centric personal agent** written in pure **Sidra (`.sdr`)** — inspired by [AFK-surf/Comma](https://github.com/AFK-surf/Comma)'s trajectory and runtime architecture, distilled into a single zero-Docker native binary with a built-in WebUI powered by [`sidra-lang/web.sdr`](https://github.com/sidra-lang/web.sdr).

## Core Design

1. **Sessionless Async Router + Isolated Tasks**: One continuous, interruptible `router` conversation handles quick questions directly (with optimistic UI, live step status, `Stop` abort, read-only `read_file`/`web_fetch`/`http_request`/`web_search`), delegates multi-step work into isolated `task_<id>` Worker sessions, controls tasks inline (`task_message`/`task_reply`/`task_cancel`/`task_update`/`schedule_create`), and wakes proactively ("writes first") when background tasks finish, escalate, or scheduled reminders fire.
2. **Strict Ownership, Direct Task Follow-ups, Crash Recovery & Exact-Version Review**: Workers only submit results (`ReadyForReview(v)`) or escalate blocking questions (`Escalated`); they never mark one-shot tasks `Completed`. On restart, orphaned `active` one-shot tasks are safely recovered to `Escalated` rather than blindly re-executing side effects. Tasks carry optional `project` and `tags` metadata for multi-project organization; human approval requires matching the exact review version (`loom approve <id> <ver>`).
3. **Production-Ready External CLI Workers (`src/cli_worker.sdr`, `src/runtime.sdr`)**:
   - Supports `cli:claude`, `cli:codex`, and `cli:agy` via `sys.proc.spawn` piped streaming (no fixed 120s timeout; configurable `cli_worker_timeout_ms`, default 30 minutes).
   - Automatically extracts and persists `cliSessionId` (`session_id` / `thread_id` / `conversation_id`) so follow-up messages truly `--resume` the existing CLI session.
   - Streams live progress to WebUI SSE, serializes concurrent follow-ups via per-task `MVar` locks, and terminates running child process groups (`SigTerm` -> `SigKill`) on `cancel`.
   - Passes configured `[[mcp_servers]]` through to `cli:claude` (`--mcp-config`) and `cli:codex`.
4. **Built-in Coding Tools, HTTP Client, CLI Web Search & Zero-VM Git Worktree Isolation (`src/dev_tools.sdr`, `src/cli_worker.sdr`)**:
   - Exact unique-match `edit_file`, bounded `grep` / `glob`, configurable-timeout `shell`, thin `http_request` (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD` without shell interpolation), and managed background processes (`proc_start` / `proc_list` / `proc_tail` / `proc_stop`).
   - Zero-key `web_search` tool delegates live web search directly to your existing local CLI (`agy`, `codex --search`, or `claude`).
   - Optional `isolate_branch: true` on `task_create` spins up an isolated `git worktree` under `<dataDir>/worktrees/<tid>` on branch `loom/<tid>`, previewable in WebUI via `GET /api/tasks/:tid/diff`, and cleaned up on approve/cancel.
5. **Persistent Stdio MCP Client, Browser Automation & Native macOS Computer Use (`src/mcp.sdr`, `src/media.sdr`, `tools/macos-computer-use/`)**:
   - Pure Sidra stdio JSON-RPC 2.0 MCP Client with lazy-started persistent server processes (so `@playwright/mcp` keeps browsers and tabs alive across turns, with `--user-data-dir` preserving logins) and a WebUI MCP Inspector (`GET /api/mcp`).
   - Included zero-dependency macOS Computer Use MCP server (`tools/macos-computer-use/main.swift` → `build/loom-macos-computer-use`) exposing `permissions_status`, `list_apps`, `get_app_state` (Accessibility Tree + window PNG screenshot), `click_element`, `click_point`, `type_text`, `press_key`, and `scroll`.
   - Binary-safe Base64 `file_ref` attachment pipeline: MCP screenshots are persisted under `<dataDir>/artifacts/`, referenced cleanly in JSONL without bloating transcripts, loaded on-demand as multimodal image blocks for OpenAI/Anthropic, and served safely via `GET /api/artifacts/:name` for inline WebUI preview.
6. **Anti-Amnesia, Hot-Reloaded Skills, Cron/Schedule Engine & Notifications (`src/schedule.sdr`, `src/daemon.sdr`)**:
   - **Zero-LLM Context Handover (`afresh`)**, Top-8 bounded open tasks, cross-task `task_search` / read-only `task_ask`, and 4 KB replaceable `WORKSPACE_MEMORY.md`.
   - Two-layer built-in/user hot-reloaded Skills (`regular` + CJK-friendly `per-message` miniskills).
   - Pure-Sidra 5-field Cron (`@hourly`/`@daily`/`@weekly`/`@monthly` + timezone offset) and one-shot `ScheduleTask` reminders alongside zero-token `LoopTask` sentinels (interval or cron, optional empty `check_cmd` for direct scheduled briefings, `loop_stop`, 3-failure auto-pause escalation, and optional async `notify_webhook`).
7. **Unified Explicit-Egress `send_message`, Multi-Platform IM Gateway & Thread-to-Task Binding (`src/im_send.sdr`, `src/im.sdr`)**:
   - Both Router and built-in Worker treat plain assistant text as silent internal `thought`; user-visible replies and proactive cross-channel IM deliveries go exclusively through the `send_message` tool (`channel = "current" | "internal" | "<im_channel>"`).
   - Built-in IM adapters for WeChat Personal iLink Bot (QR scan, zero public IP), Telegram long polling, Slack Socket Mode, WeCom AI Bot WebSocket, Feishu Event Webhook, and generic signed Webhook — with per-channel allowlists, direct chat/thread-to-Task binding (`/bind <task_id>`, `/unbind`, `im_bind_task`), and zero-token slash commands (`/status`, `/tasks`, `/approve`, `/cancel`, `/handover`).
8. **Pure-Flat Carafe WasmGC WebUI, Native Inline Visualizations, Auth Gate & macOS `launchd` Daemon (`ui/`, `src/webui.sdr`)**:
   - Embedded pure-flat WasmGC SPA with Markdown headings/quotes/tables/links/code blocks, **pure-Sidra `$$...$$`-only LaTeX math (`ui/src/math.sdr`, single `$` reserved for currency)**, **inline Mermaid (`flowchart`/`sequenceDiagram`/`stateDiagram`/`pie`) & SVG (`ui/src/diagram.sdr`)**, and **native Carafe interactive `viz` widgets & vector charts (`ui/src/viz.sdr`: `stat`/`spark`/`chart`/`flow`/`tabs`/`switch`/`check`/`stepper`/`button` with `follow_up` — live on frame 0, zero WebView; scoped to small/compact datasets while dense/complex plots render as image attachments via code)**.
   - Inline Needs Attention approval & escalation cards, optimistic chat + `Stop`, project filtering, New Task/Loop/Schedule modal, image lightbox, browser title/favicon badge + Web Notifications, and in-app **Settings** editor (`GET/PUT /api/config`).
   - Constant-time `auth_token` / `LOOM_AUTH_TOKEN` Bearer & `HttpOnly` cookie middleware for safe remote/Tailscale access, plus `loom service install|uninstall|status` for persistent macOS LaunchAgent supervision.

## Module Architecture (`src/`)

- `types.sdr` — Closed domain ADTs (`TaskStatus`, `TaskKind`/`LoopSpec`/`ScheduleSpec`, `ImTaskBinding`, `WorkerBackend`, `AttachmentRef`, `McpServerConfig`, `TurnSource`, `ImReplyTarget`) and pure state transitions
- `schedule.sdr` — Zero-dependency pure Sidra civil calendar, timezone offset detection, and 5-field Cron evaluator/validator
- `media.sdr` — `SafeArtifactName` opaque boundary, binary-safe RFC 4648 Base64 codec (`ImmArray Int`), and `file_ref` attachment I/O
- `runtime.sdr` — `Send`-safe `RuntimeHub` (async interruptible Router actor state, per-task `MVar` locks, live worker & active `Child` process-group registry, live SSE progress, managed background processes, `Chan ImSinkReq` outbound IM sinks)
- `im_send.sdr` — Pure outbound IM senders (WeChat iLink, Telegram, Slack, WeCom WS sink, Feishu, Webhook) and WeChat credential persistence (zero circular deps with Router/Worker)
- `im.sdr` — Inbound IM long-polling / WebSocket loops, webhook verification, zero-token slash commands, and async Task notification bridge
- `cli_worker.sdr` — Streaming external CLI Worker engine (`claude`, `codex`, `agy`) with session resume and MCP passthrough
- `dev_tools.sdr` — `edit_file`, `grep`, `glob`, and git worktree isolation
- `mcp.sdr` — Pure Sidra stdio MCP Client (`McpPool`)
- `store.sdr` — `loom.toml`, append-only JSONL transcripts, atomic Task JSON, monotonic ID allocation, memory & notifications
- `provider.sdr` — OpenAI/Anthropic HTTP/HTTPS (with on-demand multimodal image blocks), CLI providers (`agy`/`codex`/`claude`), and `mock`
- `worker.sdr` / `router.sdr` / `daemon.sdr` / `handover.sdr` / `skills.sdr` / `webui.sdr` / `main.sdr`

## Quick Start

```sh
# Run backend & headless UI test suites (29 backend tests + Carafe UI spec)
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# Build single native binary
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom

# Build optional macOS native Computer Use MCP server
MACOSX_DEPLOYMENT_TARGET=14.0 swiftc -O -target arm64-apple-macosx14.0 \
  tools/macos-computer-use/main.swift \
  -framework AppKit -framework ApplicationServices -framework CoreGraphics \
  -o build/loom-macos-computer-use

# Start built-in WebUI + background Loop/Schedule/Watchdog daemon (optional --auth-token or LOOM_AUTH_TOKEN)
./build/loom serve --host 127.0.0.1 --port 7420

# Install / check / remove macOS LaunchAgent (~Library/LaunchAgents/com.loom.agent.plist)
./build/loom service install --host 127.0.0.1 --port 7420
./build/loom service status
./build/loom service uninstall

# Start pure-Sidra WebUI HMR dev mode (watches ui/src + ui/web, auto-rebuilds WasmGC, stateful hot-swap via /__hmr)
./build/loom serve --host 127.0.0.1 --port 7420 --hmr --ui-dir ui

# CLI commands
./build/loom chat
./build/loom tasks
./build/loom search "keyword"
./build/loom show t1
./build/loom approve t1 1
./build/loom handover "moving to next milestone"
./build/loom wechat-login
./build/loom accounts --refresh
./build/loom account-login agy_work
./build/loom daemon
```

## Multi-Account Load Balancing (`[[accounts]]`)

Loom implements `still.fail`-compatible multi-account load balancing, quota inspection, and automatic rate-limit failover:

- **Isolated CLI Homes & API Keys**: Configure multiple `agy`, `claude`, `codex`, `openai`, or `anthropic` entries under `[[accounts]]` in `~/.loom/loom.toml`. Each CLI account runs with isolated `HOME` / `ANTIGRAVITY_GEMINI_DIR` (+ `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), `CLAUDE_CONFIG_DIR`, or `CODEX_HOME` (compatible with `~/.stillfail/homes/<profile>`).
- **Urgency-Weighted Pool**: Prefers subscriptions over pay-as-you-go (`billed_per_use = true`) fallbacks, avoids crowded 5-hour windows (`>= 80%`), weighs expiring weekly quota (`pace * short_room`), distributes active load by `(active_load + 1) / weight`, and handles `agy`'s separate `gemini` and `3p` (Claude/GPT) quota scopes independently.
- **Sticky & Auto-Failover**: Router and Tasks keep their assigned account while usable to preserve prompt caches and CLI sessions, automatically failing over and retrying on the next healthy account upon `429` / quota-reached / auth errors (with WebUI status & manual cooldown reset in the **Accounts** tab).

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

## Configuration (`~/.loom/loom.toml`)

```toml
# Official CLI providers (zero extra API key needed, reuses your local logged-in CLI):
provider = "agy"                # "agy" | "codex" | "claude" | "openai" | "anthropic" | "mock"
model = ""                      # optional model override; empty uses CLI default
search_cli = "auto"             # "auto" | "agy" | "codex" | "claude" (used by `web_search` tool)
default_worker_backend = "builtin" # "builtin" | "cli:claude" | "cli:codex" | "cli:agy"
cli_worker_timeout_ms = 1800000 # 30 min timeout for external CLI workers
shell_timeout_ms = 60000        # 60s default timeout for built-in shell tool
notify_macos = true
notify_webhook = ""             # optional Feishu bot or generic JSON webhook URL
auth_token = ""                 # optional WebUI/API bearer/cookie token (or set LOOM_AUTH_TOKEN)

# Persistent stdio MCP servers (Playwright browser + native macOS Computer Use):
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
# 0. WeChat Personal iLink Bot (zero public IP — QR scan login, auto-loaded from ~/.loom/wechat_*.json):
#    Run `./build/loom wechat-login` or click "Connect WeChat" in WebUI -> IM tab.
#
# 1. Telegram (zero public IP — long polling)
# [[im_channels]]
# name = "tg"
# platform = "telegram"
# bot_token = "123456:ABC-..."
# allowed_chat_ids = ["your_chat_id"]
#
# 2. Slack Socket Mode (zero public IP — outbound wss://)
# [[im_channels]]
# name = "slack"
# platform = "slack"
# app_token = "xapp-..."
# bot_token = "xoxb-..."
# allowed_chat_ids = ["C0123456789"]
#
# 3. WeCom AI Bot (zero public IP — outbound wss://openws.work.weixin.qq.com)
# [[im_channels]]
# name = "wecom"
# platform = "wecom"
# bot_id = "your_bot_id"
# secret = "your_bot_secret"
# allowed_chat_ids = ["user:your_userid"]
#
# 4. Feishu / Lark webhook (POST /api/im/feishu/feishu)
# [[im_channels]]
# name = "feishu"
# platform = "feishu"
# app_id = "cli_..."
# app_secret = "..."
# verification_token = "..."
# domain = "open.feishu.cn"
# allowed_chat_ids = ["oc_..."]
#
# 5. Generic Webhook bridge (POST /api/im/webhook/bridge)
# [[im_channels]]
# name = "bridge"
# platform = "webhook"
# secret = "shared_secret"
# reply_url = "http://127.0.0.1:9000/reply"
# allow_all = true

context_soft_cap = 120000
cache_ttl_ms = 300000
cold_cache_token_threshold = 50000
max_worker_rounds = 20
max_repeat_tool_results = 5
max_tool_output_bytes = 12288
```
