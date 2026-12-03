# Loom

A lightweight, **sessionless, task-centric personal agent** written in pure **Geisha (`.gsa`)** — inspired by [AFK-surf/Comma](https://github.com/AFK-surf/Comma)'s trajectory and runtime architecture, distilled into a single zero-Docker native binary with a built-in WebUI powered by [`geisha-lang/web.gsa`](https://github.com/geisha-lang/web.gsa).

## Core Design

1. **Sessionless Router + Isolated Tasks**: One continuous `router` conversation handles quick questions directly (including read-only `read_file` and `web_fetch`) and delegates multi-step edits, shell commands, coding, and background loops into isolated `task_<id>` Worker sessions so tool logs never pollute your main chat.
2. **Strict Ownership, Direct Task Follow-ups & Exact-Version Review**: Workers only submit results (`ReadyForReview(v)`) or escalate blocking questions (`Escalated`); they never mark tasks `Completed`. Users can send follow-up instructions inside any open Task (`active` / `escalated` / `ready_for_review`), while closed tasks are never reopened by messages. Human approval requires matching the exact review version (`loom approve <id> <ver>`).
3. **Anti-Amnesia & Bounded Router Context**:
   - **Zero-LLM Context Handover (`afresh`)**: Advances context generations at a tool-closed boundary without calling any model to summarize, generating a deterministic metadata preamble (preserving prompt cache prefixes) with full JSONL history searchable via `history_search` / `history_read`.
   - **Bounded Open Tasks**: Router's system prompt shows only the top 8 priority open tasks with truncated excerpts.
   - **Cross-Task Search & Read-Only Worker Consultation**: `task_search` (and `loom search <query>`) searches all open and archived tasks + isolated transcripts; `task_ask` consults an isolated Task's Worker transcript in read-only mode so Router gets a concise answer without pulling raw logs into its context.
   - **Organizable Shared Workspace Memory**: `WORKSPACE_MEMORY.md` supports both `append` and `replace` consolidation with a 4 KB soft cap.
4. **Two-Tier Hot-Reloaded Skills**: Read-only built-in layer overlaid by writable user skills in `<dataDir>/skills/*/SKILL.md` (`regular` and CJK-friendly `per-message` miniskills), with Copy-on-Write (`skill_copy`), frontmatter validation, and `mtime` hot reload.
5. **Flexible Model Providers & External CLI Workers**:
   - Official local CLI providers (`agy`, `codex`, `claude`) requiring zero extra API keys, plus direct HTTP/HTTPS (`openai` compatible & `anthropic` via `net.gsa`) and an offline `mock` provider for testing.
   - External CLI Workers (`cli:agy`, `cli:codex`, `cli:claude`) with `workdir` isolation and session resume.
6. **Built-in Pure-Flat WebUI & Zero-Token Loop Daemon**:
   - `loom serve` launches a single-binary HTTP/1.1 + Gzip + SSE WebUI (powered by `geisha-lang/web.gsa`) with a minimal sidebar, natural-language Router stream, clickable delegated Task cards, direct Task follow-up composer, Skills/Memory editors, and integrated background Loop sentinel & watchdog ticker.

## Quick Start

```sh
# Run the test suite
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
provider = "agy"             # "agy" | "codex" | "claude" | "openai" | "anthropic" | "mock"
model = ""                   # optional model override; empty uses CLI default
notify_macos = true          # optional macOS desktop notification on background task finish

# Or direct HTTP/HTTPS API:
# provider = "openai"        # or "anthropic"
# host = "api.openai.com"    # or "127.0.0.1" for local Ollama/MLX
# port = 443
# use_tls = true
# path = "/v1/chat/completions"
# api_key = "sk-..."
# model = "gpt-4o-mini"
# decide_model = "gpt-4o-mini"

context_soft_cap = 120000
cache_ttl_ms = 300000
cold_cache_token_threshold = 50000
max_worker_rounds = 20
max_repeat_tool_results = 5
max_tool_output_bytes = 12288
```
