# Loom

**Be the admiral of your agent fleet.**

Stop juggling ten terminal tabs for Claude Code, Codex, and Gemini. Loom runs them in parallel from a single binary, keeps secrets out of model context, and lets you steer everything from your browser, iPhone, Android phone, or chat apps over end-to-end encrypted connections.

[![Release v0.2.3](https://img.shields.io/github/v/release/nameoverflow/loom?style=flat-square&color=111111)](https://github.com/nameoverflow/loom/releases/tag/v0.2.3)
[![iOS TestFlight](https://img.shields.io/badge/iOS-TestFlight_Public_Beta-111111?style=flat-square)](https://testflight.apple.com/join/wK3v6jbJ)
[![Android APK](https://img.shields.io/badge/Android-ARM64_APK-111111?style=flat-square)](https://github.com/nameoverflow/loom/releases/latest/download/Loom-android-arm64.apk)
[![License: MIT](https://img.shields.io/badge/license-MIT-111111?style=flat-square)](LICENSE)
![Binary: ~20–25 MB](https://img.shields.io/badge/binary-20--25_MB-111111?style=flat-square)
![Telemetry: none](https://img.shields.io/badge/telemetry-none-111111?style=flat-square)

```sh
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh
loom init && loom serve
```

<sub>macOS Apple Silicon (`.dmg` 20 MB / CLI 22 MB) · Linux x86_64 / arm64 (25 MB) · Windows desktop (22 MB) · <a href="https://testflight.apple.com/join/wK3v6jbJ">iOS TestFlight</a> · <a href="https://github.com/nameoverflow/loom/releases/latest/download/Loom-android-arm64.apk">Android ARM64 (`.apk` 18 MB)</a> · SHA-256 verified · <a href="INSTALL.md">INSTALL.md</a> · <a href="llms.txt">llms.txt</a></sub>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Loom running parallel coding agents with inline approval and blind-fill vault cards" width="100%">
</p>

<p align="center">
  <img src="docs/assets/desktop-dark.png" alt="Loom desktop WebUI (dark theme)" width="49%">
  <img src="docs/assets/desktop-light.png" alt="Loom desktop WebUI (light theme)" width="49%">
</p>

---

## Why Loom

| | Loom | Raw terminal tabs | Heavy / cloud agent stacks (e.g. OpenClaw) |
| --- | --- | --- | --- |
| **Footprint** | Single binary (`20–25 MB`), no Docker or Node | Many tabs, no coordination | Containers, Node/Python sidecars, DBs |
| **Secrets in context** | **Blind-fill Vault** (host-side injection, zero plaintext to LLMs) | Easy to leak in prompts or logs | Env vars / plaintext configs exposed to tools |
| **Account isolation** | **Isolated per-account `HOME` & Keychain** by default | Shared host logins | Often scrapes host CLI auth files |
| **Telemetry** | **None** | Varies by CLI | Frequently opt-out analytics |
| **Remote access** | **E2EE WebRTC/QUIC**, zero open ports (Web, iOS, Android, IM cards) | SSH / tmux only | Public ports, tunnels, or cloud relays |
| **Correctness** | **Z3-verified** core state machines (399+ obligations) | — | Runtime hope |
| **Data format** | Plain Markdown / JSON / JSONL under `~/.loom` | Ephemeral scrollback | Opaque database state |

---

## Four things Loom gets right

### 1. One thread, every coding CLI in parallel
Drop a bug fix, a refactor, and a PR review into the same running conversation. Loom dispatches isolated background workers across the CLIs you already pay for (`claude`, `codex`, `agy`, `pi`, `grok`, `opencode`, `dsh`, plus optional `anthropic` / `openai` API fallback), groups related work into Topics and Tasks, and only interrupts you with an inline card when a call actually needs a human. Have Claude write the patch and Codex review it. Open follow-ups are tracked as first-class **Space-level Todos** (`spaces/<id>/todos.json`, `todo_manage`) that auto-resolve when linked tasks or cards finish, surface `[stale]` reminders after 14 days instead of silently expiring, and can be launched with one click (**Do now**).

### 2. Blind-fill Vault and real account isolation
Most wrappers read your host logins silently and dump tokens into agent environments. Loom flips that:
- **Zero telemetry.** Zero analytics or crash-reporting SDKs.
- **Isolated by default.** Every non-`machine` account runs in its own profile directory under `~/.loom/homes/` and never touches your host logins, Keychain, or API keys unless you explicitly opt in.
- **Secrets agents cannot read.** Store tokens in the built-in encrypted local vault (`AES-256-GCM`), Bitwarden, or a custom command provider. Agents see metadata only; the host injects values strictly when the target domain matches `allowed_hosts`.

### 3. Single binary, plain files, E2EE from your pocket
No Docker Compose, no Electron, no database to migrate. Everything lives under `~/.loom` as human-readable files you can grep, back up, or version control. Leave `loom serve` bound to `127.0.0.1` and run `loom pair` for a 5-minute single-use invite that connects [app.loomd.dev](https://app.loomd.dev), the native iOS app (**[Public TestFlight](https://testflight.apple.com/join/wK3v6jbJ)**), the native **[Android ARM64 APK](https://github.com/nameoverflow/loom/releases/latest/download/Loom-android-arm64.apk)**, or the macOS/Windows desktop apps over end-to-end encrypted WebRTC/QUIC. When both devices run **Tailscale**, Loom discovers `100.64.0.0/10`, `fd7a:115c:a1e0::/48`, and `*.ts.net` MagicDNS in pure Sidra and races a direct QUIC path (400 ms probe cap) with automatic fallback to LAN/P2P or encrypted **tiered Cloud Relay** (`standard` / `pro` / `owner` allowlist — or your own isolated accountless `loom-relay`). Prefer chat? Pair personal WeChat (`loom wechat-login`, QR scan, no public IP), Telegram, Slack, Feishu/Lark, or WeCom and approve cards on the move. Common commands (`/status`, `/tasks`, `/cancel`, `/bind`) run with zero tokens.

### 4. Engineered for reliability, not vibes
Loom is written in [Sidra](https://github.com/sidra-lang/sidra.sdr) with an embedded 120Hz [Carafe](https://github.com/sidra-lang/carafe) WasmGC UI. Its core state machines (task lifecycle, queues, handshakes, vault access, recovery, todos, Tailscale discovery, relay rate limits) are formally verified with Z3 via `sidra verify` — 169 backend functions / 228 obligations, `wire/` 106 / 157, `relay/` 14 / 14, plus 13 bounded model-checking protocol specs.

---

## Quickstart

```sh
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh
loom init && loom serve      # detects local CLIs, opens http://127.0.0.1:7420
loom service install         # optional (macOS): keep running via launchd
loom pair                    # optional: E2EE invite for browser, iPhone, or Android
```

Preview the installer without writing anything: `curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh -s -- --dry-run`.

### Supported CLIs

`cli:claude` (Claude Code) · `cli:codex` (OpenAI Codex) · `cli:agy` (Gemini / Antigravity) · `cli:pi` (Pi) · `cli:grok` (Grok CLI) · `cli:opencode` (OpenCode) · `cli:dsh` (DeepSeek Harness) · `anthropic` / `openai` (direct API fallback)

<sub>Loom invokes your locally installed CLIs directly; each provider's terms of service still apply.</sub>

<details>
<summary>Minimal <code>~/.loom/loom.toml</code> &amp; CLI reference</summary>

```toml
provider = "claude"
default_worker_backend = "cli:claude"

[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws" # or self-host via cf-signal/

[[accounts]]
id = "claude_work"
provider = "claude"
home = "homes/claude-work"

[[accounts]]
id = "codex_review"
provider = "codex"
home = "homes/codex-review"
```

| Command | What it does |
| --- | --- |
| `loom init` | Detect local CLIs / keys and write minimal `loom.toml` |
| `loom serve` | Start WebUI, API, IM adapters, and trigger daemon |
| `loom pair` / `loom devices` | Create 5-min E2EE invites or revoke paired devices |
| `loom chat [msg]` | Talk to the router from the terminal |
| `loom tasks` / `show <id>` / `send <id> <msg>` | Inspect or follow up on background tasks |
| `loom accounts` / `account-login <id>` | Manage isolated CLI profiles |
| `loom vault list` / `local <list\|set\|delete>` | Inspect metadata or manage encrypted local secrets |
| `loom wechat-login [name]` | Pair personal WeChat via QR scan |
| `loom service install \| status \| uninstall` | Manage the macOS LaunchAgent |

</details>

<details>
<summary>Data layout (<code>~/.loom</code>)</summary>

```text
~/.loom/
├── loom.toml              # Config
├── WORKSPACE_MEMORY.md    # Shared persistent memory
├── spaces.json            # Optional Spaces registry
├── spaces/<id>/todos.json # First-class Space-level structured Todos
├── sessions/*.jsonl       # Conversation & task transcripts
├── tasks/*.json           # Task records & schedules
├── topics/*.json          # Topic threads
├── cards.json             # Pending approval & vault cards
├── skills/<id>/SKILL.md   # Local Markdown skills
├── homes/                 # Isolated per-account profiles
├── workspaces/            # Per-task working directories
├── artifacts/             # Attachments & large outputs
└── jobs/                  # Background shell job logs
```

</details>

<details>
<summary>Build from source</summary>

Requires the [Sidra compiler](https://github.com/sidra-lang/sidra.sdr) and OpenSSL 3.6+. `src/ui_assets.sdr` is generated at build time (gitignored).

```sh
git clone https://github.com/nameoverflow/loom.git && cd loom
sidra fetch && (cd ui && sidra fetch)
MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
```

On Linux, omit `MACOSX_DEPLOYMENT_TARGET=14.0`. For backend-only checks, run `python3 scripts/embed_ui.py --stub` instead of `--build`. Full platform instructions live in [INSTALL.md](INSTALL.md).

</details>

---

## Links & License

[INSTALL.md](INSTALL.md) · [llms.txt](llms.txt) · [AGENTS.md](AGENTS.md) · [cf-signal/](cf-signal/README.md) · [deploy/loom-relay/](deploy/loom-relay/)

MIT — see [LICENSE](LICENSE).
