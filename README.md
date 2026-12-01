# Shiori (栞)

A lightweight, **sessionless, task-centric personal agent** written in pure **Geisha (`.gsa`)** — inspired by [AFK-surf/Comma](https://github.com/AFK-surf/Comma)'s trajectory and runtime architecture, distilled into a single zero-Docker native binary.

## Core Design

1. **Sessionless Router + Isolated Tasks**: One continuous `router` conversation delegates multi-step work into isolated `task_<id>` sessions so Worker tool logs never pollute your main chat.
2. **Strict Ownership & Exact-Version Human Review**: Workers can only submit results (`ReadyForReview(v)`) or escalate blocking questions (`Escalated`); they never mark tasks `Completed`. Human approval requires matching the exact review version (`shiori approve <id> <ver>`).
3. **Zero-LLM Context Handover (`afresh`)**: Advances context generations at a tool-closed boundary without calling any model to summarize. Generates a deterministic metadata preamble (preserving prompt cache prefixes) while keeping the full append-only JSONL transcript searchable via `history_search` / `history_read`.
4. **Two-Tier Hot-Reloaded Skills**: Scans `<dataDir>/skills/*/SKILL.md` by `mtime` on every turn — `regular` skills stay in prompt, `per-message` miniskills activate dynamically only when relevant.
5. **Dual-Layer Model Providers**:
   - Direct HTTP/HTTPS via `net.gsa`: **OpenAI-compatible** (OpenAI, OpenRouter, DeepSeek, local Ollama/MLX) and **Anthropic Messages**, plus an offline **Mock** provider for zero-key testing.
   - External CLI Workers via `sys.proc`: delegate heavy tasks to locally authenticated `claude` or `codex` CLIs.
6. **Zero-Token Loop Tasks & Guards**: Persistent `LoopTask` sentinels run a local shell check and only wake an LLM Worker when the output SHA-256 digest changes; built-in repeat-result circuit breaker and round caps prevent runaway loops.

## Quick Start

```sh
# Run the test suite
MACOSX_DEPLOYMENT_TARGET=14.0 geisha test

# Build native binary
MACOSX_DEPLOYMENT_TARGET=14.0 geisha build --release -o build/shiori

# Try offline mock mode right away
./build/shiori --data /tmp/shiori-demo chat "task: draft weekly notes"
./build/shiori --data /tmp/shiori-demo tasks
./build/shiori --data /tmp/shiori-demo approve t1 1
./build/shiori --data /tmp/shiori-demo handover "moving to next milestone"
```

## Configuration (`~/.shiori/shiori.toml`)

```toml
provider = "openai"          # "openai" | "anthropic" | "mock"
host = "api.openai.com"      # or "127.0.0.1" for local Ollama/MLX
port = 443
use_tls = true
path = "/v1/chat/completions"
api_key = "sk-..."
model = "gpt-4o-mini"
context_soft_cap = 120000
cache_ttl_ms = 300000
cold_cache_token_threshold = 50000
max_worker_rounds = 20
max_repeat_tool_results = 5
```
