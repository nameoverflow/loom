# Loom

A lightweight, **sessionless, task-centric personal agent** written in pure **Geisha (`.gsa`)** — inspired by [AFK-surf/Comma](https://github.com/AFK-surf/Comma)'s trajectory and runtime architecture, distilled into a single zero-Docker native binary with a built-in WebUI powered by [`geisha-lang/web.gsa`](https://github.com/geisha-lang/web.gsa).

## Core Design

1. **Sessionless Router + Isolated Tasks**: One continuous `router` conversation handles quick questions directly (including read-only `read_file` and `web_fetch`) and delegates multi-step coding, shell commands, browser automation, and background loops into isolated `task_<id>` Worker sessions so tool logs never pollute your main chat.
2. **Strict Ownership, Direct Task Follow-ups & Exact-Version Review**: Workers only submit results (`ReadyForReview(v)`) or escalate blocking questions (`Escalated`); they never mark one-shot tasks `Completed`. Users can send follow-up instructions inside any open Task (`active` / `escalated` / `ready_for_review`), while closed tasks are never reopened by messages. Human approval requires matching the exact review version (`loom approve <id> <ver>`).
3. **Production-Ready External CLI Workers (`src/cli_worker.gsa`, `src/runtime.gsa`)**:
   - Supports `cli:claude`, `cli:codex`, and `cli:agy` via `sys.proc.spawn` piped streaming (no fixed 120s timeout; configurable `cli_worker_timeout_ms`, default 30 minutes).
   - Automatically extracts and persists `cliSessionId` (`session_id` / `thread_id` / `conversation_id`) so follow-up messages truly `--resume` the existing CLI session.
   - Streams live progress to WebUI SSE, serializes concurrent follow-ups via per-task `MVar` locks, and terminates running child process groups (`SigTerm` -> `SigKill`) on `cancel`.
   - Passes configured `[[mcp_servers]]` through to `cli:claude` (`--mcp-config`) and `cli:codex`.
4. **Built-in Coding Tools & Zero-VM Git Worktree Isolation (`src/dev_tools.gsa`)**:
   - Exact unique-match `edit_file`, bounded `grep` / `glob`, configurable-timeout `shell`, and managed background processes (`proc_start` / `proc_list` / `proc_tail` / `proc_stop`).
   - Optional `isolate_branch: true` on `task_create` spins up an isolated `git worktree` under `<dataDir>/worktrees/<tid>` on branch `loom/<tid>` and cleans up the worktree on approve/cancel.
5. **Persistent Stdio MCP Client & Browser Automation (`src/mcp.gsa`, `src/media.gsa`)**:
   - Pure Geisha stdio JSON-RPC 2.0 MCP Client with lazy-started persistent server processes (so `@playwright/mcp` keeps browsers and tabs alive across turns, with `--user-data-dir` preserving logins).
   - Binary-safe Base64 `file_ref` attachment pipeline: MCP screenshots are persisted under `<dataDir>/artifacts/`, referenced cleanly in JSONL without bloating transcripts, loaded on-demand as multimodal image blocks for OpenAI/Anthropic, and served safely via `GET /api/artifacts/:name` for inline WebUI preview.
6. **Anti-Amnesia, Hot-Reloaded Skills & Zero-Token Loop Daemon**:
   - **Zero-LLM Context Handover (`afresh`)**, Top-8 bounded open tasks, cross-task `task_search` / read-only `task_ask`, and 4 KB replaceable `WORKSPACE_MEMORY.md`.
   - Two-layer built-in/user hot-reloaded Skills (`regular` + CJK-friendly `per-message` miniskills).
   - Zero-token `LoopTask` sentinels with per-task `interval_ms`, explicit `loop_stop` for `until` completion, and 3-failure auto-pause escalation.

## Module Architecture (`src/`)

- `types.gsa` — Closed domain ADTs (`TaskStatus`, `TaskKind`/`LoopSpec`, `WorkerBackend`, `AttachmentRef`, `McpServerConfig`) and pure state transitions
- `media.gsa` — `SafeArtifactName` opaque boundary, binary-safe RFC 4648 Base64 codec (`ImmArray Int`), and `file_ref` attachment I/O
- `runtime.gsa` — `Send`-safe `RuntimeHub` (per-task `MVar` locks, active `Child` process-group registry, live SSE progress, managed background processes)
- `cli_worker.gsa` — Streaming external CLI Worker engine (`claude`, `codex`, `agy`) with session resume and MCP passthrough
- `dev_tools.gsa` — `edit_file`, `grep`, `glob`, and git worktree isolation
- `mcp.gsa` — Pure Geisha stdio MCP Client (`McpPool`)
- `store.gsa` — `loom.toml`, append-only JSONL transcripts, atomic Task JSON, monotonic ID allocation, memory & notifications
- `provider.gsa` — OpenAI/Anthropic HTTP/HTTPS (with on-demand multimodal image blocks), CLI providers (`agy`/`codex`/`claude`), and `mock`
- `worker.gsa` / `router.gsa` / `daemon.gsa` / `handover.gsa` / `skills.gsa` / `webui.gsa` / `main.gsa`

## Quick Start

```sh
# Run the test suite (18 integration tests)
MACOSX_DEPLOYMENT_TARGET=14.0 geisha test

# Build single native binary
MACOSX_DEPLOYMENT_TARGET=14.0 geisha build --release -o build/loom

# Start built-in WebUI + background Loop/Watchdog daemon
./build/loom serve --host 127.0.0.1 --port 7420

# CLI commands
./build/loom chat
./build/loom tasks
./build/loom search "keyword"
./build/loom show t1
./build/loom approve t1 1
./build/loom handover "moving to next milestone"
./build/loom daemon
```

## Configuration (`~/.loom/loom.toml`)

```toml
# Official CLI providers (zero extra API key needed, reuses your local logged-in CLI):
provider = "agy"                # "agy" | "codex" | "claude" | "openai" | "anthropic" | "mock"
model = ""                      # optional model override; empty uses CLI default
default_worker_backend = "builtin" # "builtin" | "cli:claude" | "cli:codex" | "cli:agy"
cli_worker_timeout_ms = 1800000 # 30 min timeout for external CLI workers
shell_timeout_ms = 60000        # 60s default timeout for built-in shell tool
notify_macos = true

# Optional persistent stdio MCP servers (e.g. Playwright browser automation):
# [[mcp_servers]]
# name = "browser"
# command = "npx"
# args = ["-y", "@playwright/mcp", "--user-data-dir", "/Users/you/.loom/browser-profile"]

context_soft_cap = 120000
cache_ttl_ms = 300000
cold_cache_token_threshold = 50000
max_worker_rounds = 20
max_repeat_tool_results = 5
max_tool_output_bytes = 12288
```
