# Loom

**Stop babysitting coding agents.** Run your local CLI agent fleet in parallel from **one native binary** — zero Docker, zero Electron, zero Node.js runtime, zero telemetry. Isolated account profiles, a blind-fill secret vault agents can never read in plaintext, and end-to-end encrypted mobile & chat approval cards.

[INSTALL.md](INSTALL.md) · [llms.txt](llms.txt) · [Architecture](AGENTS.md) · [loomd.dev](https://loomd.dev) · [Web App](https://app.loomd.dev)

```sh
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh
loom init && loom serve
```

<sub>macOS Apple Silicon &amp; Linux x86_64 / arm64 (SHA-256 verified). Preview without changes via <code>sh -s -- --dry-run</code>. Windows desktop builds ship as <code>Loom-windows-x86_64.exe</code>. If no tagged release is live yet, see <a href="INSTALL.md#build-from-source">Build from source</a>.</sub>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Loom live workspace demo: parallel CLI workers, Topics, Tasks, and Vault blind-fill approval cards" width="100%">
</p>

<p align="center">
  <img src="docs/assets/desktop-dark.png" alt="Loom desktop WebUI (dark theme)" width="49%">
  <img src="docs/assets/desktop-light.png" alt="Loom desktop WebUI (light theme)" width="49%">
</p>

---

## Why Loom

Most multi-agent setups force you to either stare at five terminal tabs or run an Electron/Node stack that reads your host credentials and phones home by default. Loom takes a smaller, stricter path:

- **One continuous thread, parallel isolated workers.** Drop a bug fix, refactor, or review request anytime. Loom dispatches isolated background workers across your local CLIs, tracks them under **Topics** and **Tasks**, and only surfaces a decision card when your judgment is actually required.
- **One native binary, plain local files.** Built in pure Sidra with an embedded 120Hz Carafe WasmGC WebUI (`~15 MB` macOS arm64 release binary, including UI assets and starter skills). Memory, transcripts, tasks, and skills live as plain Markdown/JSON/JSONL under `~/.loom` — grep, back up, or edit them with any editor.
- **Approve from your pocket, zero cloud relay.** Keep Loom bound to `127.0.0.1` and pair [app.loomd.dev](https://app.loomd.dev) or the native iOS/macOS app over end-to-end encrypted WebRTC/QUIC (`loom pair`). Or steer tasks from personal WeChat, Telegram, Slack, Feishu/Lark, and WeCom using zero-token slash commands (`/status`, `/tasks`, `/cancel`, `/bind`).

## Security & Privacy Commitments

Every claim below is verifiable directly in `src/` and `ui/src/`:

1. **Zero telemetry.** Loom contains zero analytics SDKs, crash-reporting beacons, or tracking endpoints (no PostHog, Sentry, Mixpanel, Amplitude, or gtag). Nothing leaves your machine unless you explicitly configure a model backend, chat channel, or remote signaling URL.
2. **Strict `HOME` & credential isolation.** Non-`machine` accounts run under isolated directories inside `~/.loom/homes/` and never implicitly read your host credentials (`~/.claude.json`, `~/.codex/auth.json`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`):
   - **Claude Code:** injects a `no-keychain` `security` stub on macOS (returns exit `44` on `"Claude Code"` lookups), sets `CLAUDE_CODE_CERT_STORE=bundled`, and reclaims `.credentials.json` into the isolated profile.
   - **Codex:** sets `SSL_CERT_FILE=/etc/ssl/cert.pem` inside its isolated profile.
   - **OpenCode:** isolates `HOME` and `XDG_DATA_HOME=<home>/opencode/.local/share` with `--standalone`.
   - **DeepSeek Harness (`dsh`):** isolates `HOME`, `DSH_HOME`, and `DSH_AGENTS_HOME`.
   - **Antigravity (`agy`):** forces `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so OAuth tokens stay inside `<isolatedHome>/.gemini`.
   - **API accounts (`openai` / `anthropic`):** non-`machine` profiles never inherit host env keys; host credentials are only borrowed when you explicitly set `machine = true`.
3. **Blind-fill Vault (zero plaintext to agents).** Pluggable `SecretProvider` backends support an encrypted `local` vault (`AES-256-GCM` with 256-bit key in macOS Keychain or `0600` keyfile fallback and CSPRNG 96-bit nonces), `bitwarden`, and `command`. Agents only see `SecretMeta` (`id`, `provider`, `label`, `fields`, `allowed_hosts`, `has_totp`). Secret values live in an opaque `SecretValue` wrapper that intentionally omits `Show`, `Encode`, and `ToVal`, and are unwrapped host-side only after enforcing `allowed_hosts`. Cross-host HTTP redirects strip injected credentials automatically.

## Objective Comparison

| Capability | Loom | t3code | Orca | Alma | agent-autoloop |
| --- | --- | --- | --- | --- | --- |
| **Runtime footprint** | Single native binary (~15 MB, embedded WasmGC UI) | Electron / Node app | Multi-agent IDE / desktop app | Go + Node sidecar + native apps | TypeScript / Node daemon |
| **Docker required** | No | No | No | No | No |
| **Default telemetry** | None (0 analytics SDKs) | Had opt-out PostHog (removed host-ID read in v0.1.12) | — | — | None |
| **Host credential isolation** | Isolated `HOME` + `no-keychain` stub; opt-in `machine = true` | Reads local CLI state | — | — | Delegates to local CLI |
| **Blind-fill secret Vault** | Built-in (`AES-256-GCM`, `bitwarden`, `command`) | No | No | No | No |
| **E2EE remote / mobile + IM cards** | WebRTC/QUIC E2EE + iOS/macOS + WeChat/TG/Slack/Feishu/WeCom | Desktop-focused | Desktop-focused | Native apps + relay server | Feishu/DingTalk/WeCom/Slack/Discord cards |
| **Formal verification** | Z3 `sidra verify` (139 obligations) + 11 protocol proofs | None | None | None | None |

<sub>Comparison reflects publicly documented defaults and architectures as of December 2026. Blank cells (`—`) indicate details not independently verified.</sub>

## Supported Agent Backends

Run any combination side by side — for example, implement with `cli:claude` and cross-review with `cli:codex`.

| Backend ID | Agent / CLI | Notes |
| --- | --- | --- |
| `cli:claude` | Claude Code | Isolated `HOME`, macOS `no-keychain` stub, bundled certs |
| `cli:codex` | OpenAI Codex CLI | Isolated `HOME`, `SSL_CERT_FILE` pinned |
| `cli:agy` | Antigravity (Gemini) | Isolated `HOME`, file-backed token storage |
| `cli:pi` | Pi | Isolated profile under `<home>/pi/` |
| `cli:grok` | Grok CLI | Local CLI worker integration |
| `cli:opencode` | OpenCode 2.x / Go | `--standalone`, device-code OAuth or API key |
| `cli:dsh` | DeepSeek Harness | Native ACP v1 JSON-RPC stdio (`dsh --profile acp`) |
| `anthropic` / `openai` | Direct API providers | Optional primary backend or pay-per-use fallback |

*Loom invokes your locally installed agent CLIs directly. Check each provider's terms of service for your usage.*

## 30-Second Quickstart

```sh
# 1. Install (or inspect first with --dry-run)
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh

# 2. Detect installed CLIs and start http://127.0.0.1:7420
loom init && loom serve

# 3. Optional: keep running as a macOS LaunchAgent
loom service install

# 4. Optional: pair a trusted browser or iPhone over E2EE WebRTC/QUIC
loom pair
```

Minimal `~/.loom/loom.toml`:

```toml
provider = "claude"                   # claude | codex | agy | pi | grok | opencode | dsh | anthropic | openai
default_worker_backend = "cli:claude" # or cli:codex, cli:agy, cli:pi, cli:grok, cli:opencode, cli:dsh

[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws" # or self-host via cf-signal/

[[accounts]]
id = "claude_work"
provider = "claude"
home = "homes/claude-work"            # isolated profile under ~/.loom/homes/

[[accounts]]
id = "codex_review"
provider = "codex"
home = "homes/codex-review"
```

### Common commands

| Command | Description |
| --- | --- |
| `loom init [--provider <p>] [--no-remote]` | Auto-detect local CLIs / API keys and write minimal `loom.toml` |
| `loom serve [--host 127.0.0.1] [--port 7420]` | Start the embedded WebUI, API, IM adapters, and trigger daemon |
| `loom pair [cancel]` / `loom devices [list \| revoke <id>]` | Manage single-use 5-minute E2EE device invites and paired nodes |
| `loom chat [message]` | Talk to the continuous Router from the terminal |
| `loom tasks` / `loom show <id>` / `loom send <id> <msg>` | Inspect tasks, read transcripts, or send follow-ups |
| `loom accounts [--refresh]` / `loom account-login <id>` | Check quotas or sign into an isolated profile |
| `loom vault list \| test \| local <list\|set\|delete>` | Inspect secret metadata or manage the AES-256-GCM local vault |
| `loom wechat-login [name]` | Bind personal WeChat via QR scan (no public IP required) |
| `loom service install \| status \| uninstall` | Manage the macOS `launchd` background service |

## Verification & Plain-File Layout

Everything in Loom is auditable as flat files under `~/.loom` (override with `loom --data <dir>`):

```text
~/.loom/
├── loom.toml              # Configuration
├── WORKSPACE_MEMORY.md    # Shared persistent memory (plain Markdown)
├── spaces.json            # Optional Spaces registry (+ spaces/<id>/MEMORY.md)
├── sessions/*.jsonl       # Append-only conversation and task transcripts
├── tasks/*.json           # Task records, triggers, and schedules
├── topics/*.json          # Topic threads, anchored summaries, and open items
├── cards.json             # Decision & Vault blind-fill cards
├── skills/<id>/SKILL.md   # Local Markdown skills (hot-reloaded every turn)
├── homes/                 # Isolated per-account CLI profiles
├── workspaces/            # Per-task working directories
├── artifacts/             # Attachments and oversized tool outputs
└── jobs/                  # Persistent background shell job logs
```

Critical invariants are checked with Z3 via `sidra verify` (all reproducible from a clean checkout):

- **Backend (`src/main.sdr`):** 64 functions, 100 obligations proved
- **WebUI (`ui/src/web_entry.sdr`):** 40 functions, 39 obligations proved
- **Protocol harnesses (`tests/verify_*_protocol.sdr`):** 11 / 11 bounded model-checking specs proved (including ACP handshake, steer queue, orphan reaper, router binding, task lifecycle, handover window/digest, topic open items/read seq, account auth, and vault access)

## Architecture & Links

Loom is built in pure [Sidra](https://github.com/sidra-lang/sidra.sdr) with an embedded 120Hz [Carafe](https://github.com/sidra-lang/carafe) WasmGC WebUI (`ui/`) and native Apple/Windows clients (`ios/`, `windows/`).

- [INSTALL.md](INSTALL.md) — One-line install, source builds, LaunchAgent / systemd, and E2EE pairing
- [llms.txt](llms.txt) — Concise agent-readable overview and setup checklist
- [AGENTS.md](AGENTS.md) — Internal architecture, invariants, and verification commands
- [cf-signal/README.md](cf-signal/README.md) — Self-hosting the optional WebRTC signaling worker
- [deploy/loom-relay/](deploy/loom-relay/) — Self-hosting the optional encrypted dumb relay

## License

MIT — see [LICENSE](LICENSE).
