# Loom

**one session. get things done.** your coding agents handle the rest.

Run AI coding agents in the background on your own machine, and talk to them from your browser, phone, or chat apps. Loom gives you one continuous thread that stays responsive while real CLI agents — Claude Code, Codex, Antigravity (Gemini), and Pi — work in parallel on your repos.

Single native binary, plain local files, no Docker or database.

[loomd.dev](https://loomd.dev) · [Web App](https://app.loomd.dev) · [Architecture & Dev Guide](AGENTS.md)

## How it works

- **One continuous thread, grouped by Topics.** Instead of juggling dozens of forgotten "New Chat" tabs, you talk to Loom in a single ongoing conversation that never blocks. Separate distinct domains into Spaces when needed, and let Topics organize related messages and tasks automatically.
- **Background tasks with real CLI agents.** Loom runs the coding CLIs already on your machine (`claude`, `codex`, `agy`, `pi`) in parallel, each with its own workspace (`~/.loom/workspaces/<tid>`) or an explicit working directory. Tasks stream live output, pause cleanly when they need a decision, and resume right where they left off. Bring your own subscriptions or configure an optional pay-per-use API fallback.
- **Connect from anywhere, peer-to-peer.** Open the built-in WebUI locally, or pair [app.loomd.dev](https://app.loomd.dev) and the native iOS/macOS apps directly to your machine with `loom pair`. Traffic goes straight over WebRTC or QUIC — no public IP, port forwarding, or cloud relay.
- **Chat apps & scheduled triggers.** Steer tasks from WeChat, Telegram, Slack, Feishu, or WeCom, including zero-token slash commands (`/status`, `/tasks`, `/cancel`, `/bind`). Schedule one-shot reminders, cron jobs, or shell-guarded watchers that run a local check at zero token cost and only wake an agent when output changes.

## Quick Start

Requires at least one logged-in CLI agent (`claude`, `codex`, `agy`, or `pi`) or an API key.

*Loom invokes your locally installed agent CLIs directly — generally aligned with standard CLI usage, though you use it at your own risk under each provider's terms of service.*

1. **Install Loom** *(macOS Apple Silicon, Linux x86_64 / arm64)*

   ```sh
   curl -fsSL https://loomd.dev/install.sh | sh
   ```

   Downloads the prebuilt single binary from [GitHub Releases](https://github.com/nameoverflow/loom/releases), verifies `SHA256SUMS`, and installs to `~/.local/bin/loom` (override with `LOOM_INSTALL_DIR` or `LOOM_VERSION`).

2. **Create `~/.loom/loom.toml`**

   ```toml
   provider = "claude"                   # "claude" | "codex" | "agy" | "pi" | "openai" | "anthropic"
   default_worker_backend = "cli:claude" # "cli:claude" | "cli:codex" | "cli:agy" | "cli:pi"
   ```

3. **Start Loom**

   ```sh
   loom serve
   ```

   Open `http://127.0.0.1:7420` in your browser, or run `loom pair` to connect [app.loomd.dev](https://app.loomd.dev) or the native iOS app. On macOS, run `loom service install` to keep Loom running as a background LaunchAgent.

<a id="build-from-source"></a>

<details>
<summary>Build from source (requires Sidra toolchain &amp; OpenSSL 3.6+)</summary>

```sh
# macOS (on Linux, omit MACOSX_DEPLOYMENT_TARGET)
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
./build/loom serve
```

</details>

<a id="pair-a-trusted-browser"></a>

### Pair a browser or phone *(optional)*

Keep Loom bound to `127.0.0.1` and enable direct pairing in `~/.loom/loom.toml`:

```toml
[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws" # or self-host via cf-signal/
```

With `loom serve` running, generate a 5-minute single-use invite in another terminal:

```sh
loom pair
```

Scan the QR code or paste the invite code in [app.loomd.dev](https://app.loomd.dev) or the native Apple app. All traffic is end-to-end encrypted directly between your device and your machine over WebRTC/QUIC with no cloud relay. Every paired device has full control of your node, so only pair devices you trust. Revoke access anytime with `loom devices revoke <device-id>`.

## Configuration

A minimal `~/.loom/loom.toml` with optional CLI profiles, API fallback, remote pairing, MCP tools, and chat channels:

```toml
provider = "claude"                   # "claude" | "codex" | "agy" | "pi" | "openai" | "anthropic"
model = ""                            # optional model override (empty = CLI default)
default_worker_backend = "cli:claude" # "cli:claude" | "cli:codex" | "cli:agy" | "cli:pi"
auth_token = ""                       # optional local WebUI/API token (or LOOM_AUTH_TOKEN)

[remote]
enabled = true
signal_url = "wss://signal.loomd.dev/v1/ws"
# stun_urls = ["stun:stun.example.org:3478"] # optional for IPv4 NAT traversal

# Optional: configure CLI profiles or add a pay-per-use API fallback
[[accounts]]
id = "claude_main"
provider = "claude"
home = "homes/claude-main"            # isolated profile under ~/.loom/homes/

[[accounts]]
id = "anthropic_fallback"
provider = "anthropic"
api_key = "sk-ant-..."
model = "claude-sonnet-4-6"
fallback = true

# Optional: MCP servers passed straight to CLI agents
[[mcp_servers]]
name = "browser"
command = "npx"
args = ["-y", "@playwright/mcp@latest", "--headless"]

# Optional: chat app channels (for personal WeChat, run `loom wechat-login` instead)
[[im_channels]]
name = "telegram"
platform = "telegram"
bot_token = "123456:replace-with-bot-token"
allowed_chat_ids = ["123456789"]
```

### Common CLI commands

| Command | Description |
| --- | --- |
| `loom serve [--host 127.0.0.1] [--port 7420]` | Start the built-in WebUI, API, IM adapters, and trigger daemon |
| `loom pair [cancel]` | Create (or cancel) a 5-minute pairing invite for a browser or phone |
| `loom devices [list \| revoke <id>]` | List or revoke paired devices |
| `loom chat [message]` | Talk to Loom directly from the terminal |
| `loom tasks` / `loom show <id>` / `loom send <id> <msg>` | List tasks, inspect transcripts, or send follow-ups |
| `loom search <query>` | Search conversation history and task transcripts |
| `loom accounts [--refresh]` / `loom account-login <id>` | Check account quotas or sign in to an isolated CLI profile |
| `loom wechat-login [name]` | Connect personal WeChat via QR scan (no public IP needed) |
| `loom service install \| status \| uninstall` | Manage the macOS LaunchAgent background service |

## Data & Architecture

Everything lives as plain files under `~/.loom` (override with `loom --data <dir>`). Back up, grep, or edit them with standard tools:

```text
~/.loom/
├── loom.toml              # Configuration
├── WORKSPACE_MEMORY.md    # Shared persistent memory (plain Markdown)
├── spaces.json            # Optional Spaces registry (+ spaces/<id>/MEMORY.md)
├── sessions/*.jsonl       # Append-only conversation and task transcripts
├── tasks/*.json           # Task state, metadata, and trigger schedules
├── skills/<id>/SKILL.md   # Local Markdown skills (hot-reloaded every turn)
├── workspaces/            # Per-task neutral working directories
├── artifacts/             # Attachments and oversized tool outputs
└── jobs/                  # Persistent background shell job logs
```

Loom is written in pure Sidra with an embedded Carafe WasmGC WebUI (`ui/`) and native Apple clients (`ios/`). For internal module architecture, UI rebuild/embedding steps, test suites, and contribution guidelines, see [AGENTS.md](AGENTS.md). For self-hosting the pairing signaling worker, see [cf-signal/README.md](cf-signal/README.md).

## License

MIT — see [LICENSE](LICENSE).
