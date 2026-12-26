# Loom

Loom is a local task runner and web UI for Claude Code, Codex, Gemini, and other coding CLIs. It ships as a single ~15 MB binary, stores everything as plain files under `~/.loom`, and lets you run workers in parallel from your laptop, phone, or chat apps.

```sh
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh
loom init && loom serve
```

Prebuilt binaries target macOS (Apple Silicon) and Linux (`x86_64`, `arm64`), plus a Windows desktop executable. Pass `sh -s -- --dry-run` to inspect what the script would download first. Full setup and source build steps are in [INSTALL.md](INSTALL.md). There is also a short summary for agents in [llms.txt](llms.txt).

<p align="center">
  <img src="docs/assets/demo.gif" alt="Loom running parallel tasks with inline approval and vault cards" width="100%">
</p>

<p align="center">
  <img src="docs/assets/desktop-dark.png" alt="Loom web UI in dark mode" width="49%">
  <img src="docs/assets/desktop-light.png" alt="Loom web UI in light mode" width="49%">
</p>

## How it works

You talk to one running thread instead of opening a new chat or terminal tab for each task. Loom starts isolated background workers using the CLIs you already have installed, groups related runs into Topics and Tasks, and asks for input with an inline card when a decision is needed.

There is no database or container stack. Memory, transcripts, tasks, topics, cards, and skills all sit as Markdown, JSON, or JSONL files under `~/.loom` (override with `loom --data <dir>`).

## Accounts and secrets

Loom does not include any telemetry or analytics SDKs. Outgoing network traffic only goes to the model backends, chat integrations, or signaling server you configure.

By default, each configured account gets its own isolated `HOME` directory under `~/.loom/homes/`. Loom does not read your host `~/.claude.json`, `~/.codex/auth.json`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` unless you explicitly opt in with `machine = true`.

- **Claude Code:** uses a `no-keychain` `security` stub on macOS so isolated profiles cannot read host Keychain entries, and pins `CLAUDE_CODE_CERT_STORE=bundled`.
- **Codex:** pins `SSL_CERT_FILE=/etc/ssl/cert.pem` inside its isolated profile.
- **OpenCode:** isolates `XDG_DATA_HOME` and runs with `--standalone`.
- **DeepSeek Harness (`dsh`):** isolates `DSH_HOME` and `DSH_AGENTS_HOME`.
- **Antigravity (`agy`):** sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so OAuth tokens stay inside the isolated directory.

For API tokens and passwords that workers need at runtime, Loom has a built-in vault supporting an encrypted local store (`AES-256-GCM`, key in macOS Keychain or a `0600` keyfile), `bitwarden`, and `command` providers. Agents only receive metadata (`id`, `label`, `fields`, `allowed_hosts`, `has_totp`). Values stay inside an opaque host-side type and are injected only when the destination matches `allowed_hosts`.

## Remote access

You can leave `loom serve` bound to `127.0.0.1` without opening ports. Running `loom pair` prints a single-use invite valid for 5 minutes that connects [app.loomd.dev](https://app.loomd.dev) or the native iOS/macOS app over end-to-end encrypted WebRTC/QUIC. Revoke a device anytime with `loom devices revoke <id>`.

Loom also connects to personal WeChat (`loom wechat-login`, QR scan, no public IP needed), Telegram, Slack, Feishu/Lark, WeCom, and plain webhooks. Slash commands (`/status`, `/tasks`, `/cancel`, `/bind`, `/handover`) run directly without calling a model.

## Supported CLIs

| Backend | Tool |
| --- | --- |
| `cli:claude` | Claude Code |
| `cli:codex` | OpenAI Codex CLI |
| `cli:agy` | Antigravity (Gemini) |
| `cli:pi` | Pi |
| `cli:grok` | Grok CLI |
| `cli:opencode` | OpenCode 2.x / Go |
| `cli:dsh` | DeepSeek Harness (ACP v1) |
| `anthropic`, `openai` | Direct API providers (primary or fallback) |

You invoke your own local CLIs, so each provider's terms of service still apply.

## Quickstart

```sh
loom init && loom serve      # detect installed CLIs and open http://127.0.0.1:7420
loom service install         # optional on macOS: run under launchd
loom pair                    # optional: pair a browser or phone
```

A minimal `~/.loom/loom.toml` looks like this:

```toml
provider = "claude"
default_worker_backend = "cli:claude"

[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws"

[[accounts]]
id = "claude_work"
provider = "claude"
home = "homes/claude-work"

[[accounts]]
id = "codex_review"
provider = "codex"
home = "homes/codex-review"
```

Common commands:

- `loom chat [message]` talks to the router from your terminal.
- `loom tasks`, `loom show <id>`, and `loom send <id> <msg>` inspect or follow up on tasks.
- `loom accounts [--refresh]` and `loom account-login <id>` manage isolated profiles.
- `loom vault list` and `loom vault local <list|set|delete>` manage vault entries.
- `loom wechat-login [name]` pairs personal WeChat by QR code.
- `loom devices list` and `loom devices revoke <id>` manage paired devices.

## Data layout

```text
~/.loom/
├── loom.toml              # config
├── WORKSPACE_MEMORY.md    # shared notes (Markdown)
├── spaces.json            # optional spaces registry
├── sessions/*.jsonl       # conversation and task logs
├── tasks/*.json           # task records and schedules
├── topics/*.json          # topic threads and open items
├── cards.json             # pending decision and vault cards
├── skills/<id>/SKILL.md   # local Markdown skills
├── homes/                 # isolated per-account CLI profiles
├── workspaces/            # per-task working directories
├── artifacts/             # attachments and large tool outputs
└── jobs/                  # background shell job logs
```

## Build from source

Requires the [Sidra compiler](https://github.com/sidra-lang/sidra.sdr) and OpenSSL 3.6+. The embedded WebUI file (`src/ui_assets.sdr`) is generated at build time and ignored by git.

```sh
git clone https://github.com/nameoverflow/loom.git
cd loom
sidra fetch
(cd ui && sidra fetch)
MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
```

On Linux, omit `MACOSX_DEPLOYMENT_TARGET=14.0`. For backend-only checks without building the WebUI, run `python3 scripts/embed_ui.py --stub` instead of `--build`.

## Notes

Loom is written in [Sidra](https://github.com/sidra-lang/sidra.sdr) with a [Carafe](https://github.com/sidra-lang/carafe) WasmGC web UI, and several core state machines are checked with Z3 via `sidra verify` (64 backend functions / 100 obligations, 40 UI functions / 39 obligations, and 11 protocol specs under `tests/verify_*_protocol.sdr`).

More docs: [INSTALL.md](INSTALL.md), [AGENTS.md](AGENTS.md), [cf-signal/README.md](cf-signal/README.md), [deploy/loom-relay/](deploy/loom-relay/).

## License

MIT. See [LICENSE](LICENSE).
