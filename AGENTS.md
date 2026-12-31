# AGENTS.md — Loom Architecture & Maintenance Rules

**Loom** is a pure-Sidra (`.sdr`) single-binary, zero-Docker, sessionless Task-centric personal agent with a built-in Carafe WasmGC WebUI (`ui/`), flat plain-file persistence (`~/.loom`), and multi-platform IM / CLI Worker orchestration.

## Architecture & Visual Identity

1. **Pure-Sidra Business Logic, Minimal Platform Glue Only (Hard Constraint)**:
   - Loom（含守护进程、UI、iOS/macOS/Windows 客户端、Cloudflare Workers/控制面、CLI/MCP 工具等）**严禁使用非 Sidra 语言（JS/TS/Swift/ObjC/C/Python 等）编写业务逻辑**；
   - 仅允许保留无法由 Sidra 直接表达的**最小平台宿主胶水**（如 Web Canvas/WebRTC/WebCrypto 薄桥、Apple/Windows OS 系统 API 最小壳、底层文件锁 PAL）及构建/测试脚本；
   - 当 Sidra 对某目标平台（如 Cloudflare Workers、Web、Apple/Windows 原生）的支持不足时，**必须先补齐 Sidra 编译器或标准库/生态库能力**，严禁绕道用 JS/TS/Swift/ObjC/C/Python 写业务代码；
   - 严禁继续向现有历史遗留非 Sidra 文件（如 `ui/web/{pair,nodes}.mjs`、`cf-signal/*.js`）追加新业务逻辑，应随相关改动逐步收口回 Sidra（原 `ios/native/loom_ios_helper.m` 已全量迁回纯 Sidra `ios/src/native_apple/` + `objc.sdr`）。
2. **Single Binary + Embedded Carafe WasmGC UI**:
   - Backend (`src/*.sdr`) serves HTTP/SSE (`webui.sdr`, `webui/`), manages Router/Spaces/Tasks/Triggers/Jobs/IM, and embeds the compiled WebUI in `src/ui_assets.sdr` and starter skills in `src/builtin_skill_assets.sdr`.
   - Frontend (`ui/src/*.sdr`, `ui/web/*`) builds to WasmGC (`ui/build/web/loom_ui.wasm`) using Carafe (`~/code/carafe`).
3. **Flat Plain-File Persistence (`~/.loom`)**:
   - No database or external daemon required: `loom.toml`, `WORKSPACE_MEMORY.md`, `spaces.json`, `spaces/<id>/MEMORY.md`, `sessions/*.jsonl`, `tasks/*.json`, `skills/<id>/SKILL.md`, `artifacts/`, `workspaces/`, and `jobs/`.
   - CLI Workers do **not** use dedicated Memory/Skill MCP tools — they read and edit plain Markdown files directly when needed.
4. **Flat Content, Floating Surfaces & Clean Typography**:
   - **Flat content** must stay frameless and shadow-free. Structure lists, metrics, charts and settings with whitespace, typography and subtle separators. Use solid fills and no gradients anywhere.
   - **Floating surfaces** (popovers, dropdowns, tooltips and modals) use restrained, soft diffuse shadows and a faint translucent hairline. Reuse Carafe’s `floatingSurface` or `drawFloatingSurface` for consistent light and dark themes.
   - Use clean sans-serif typography for non-code UI (status rows, tool execution history, metadata); avoid overusing bold monospace outside code/IDs.
5. **Carafe UI-First, Single Responsive Component, 120Hz Compositing & Platform Invariants**:
   - **Component Library First (`carafe_ui` over hand-rolled UI)**: Loom `ui/src/` consumes **`carafe_ui`** (`~/code/carafe-ui`) for all L6 UI components and **`carafe`** (`~/code/carafe`) for L0–L5 engine primitives (**zero `carafe.flex` imports in `ui/src/`**).
     - UI controls, overlays, streaming containers, syntax highlighting, diffs, charts, and media previews **must prefer native `carafe_ui` components directly** — modules in active use: `carafe_ui.{ui, form, structure, feedback, theme, icon, overlay, stream, syntax, diff, markdown, media, chart}`. Keep `carafe` git `rev` in `ui/sidra.toml` & `ios/sidra.toml` locked to the same `rev` as `carafe_ui`.
     - Engine primitives (L0–L5): `LoomPlatform` L1 effects (`ui/src/platform.sdr`, zero global hook singletons), `carafe.nav.{adaptiveSplit, navigationStack}` (+ `navTrackAnimating` & swipe-back), `carafe.list.virtualList`, `carafe.motion.{crossfadeReveal, presence, enterMotion}`, `carafe.overlay.{popover, modal, adaptiveSheet}` (pointerEvents disabled during exit), and `carafe.focus.{dispatchTopOverlayDismiss, scopedShortcut}`.
     - Theme & tokens: unified `carafe_ui.theme` via `palette.loomTheme` + `LT.*` domain token lenses.
     - Upstream gaps cleanly: reusable components/interactions go into `~/code/carafe-ui`; reusable engine primitives (transitions, continuous gestures, page/overlay slides, scroll-state) go into `~/code/carafe`. Never hand-roll duplicate widgets, per-screen animation state machines, or reactive-signal drag translations in `ui/src/`.
   - **Single Responsive Component Principle**: Wide split panes and narrow sheets/overlays must share a **single component and state tree**, switched by the outer container based on viewport width. Never duplicate separate desktop and mobile UI implementations.
   - **Brand Icon & macOS Desktop Standards**: Unify the brand icon across all surfaces to Shuttle (`ui/src/brand/shuttle.sdr`). On macOS, keep safe clearance between window control buttons and top-bar chrome at every window width; when touching the macOS shell or UI, verify/update the local macOS App alongside WebUI.
   - **Mandatory Smooth Enter/Exit Transitions (Hard Constraint)**: Every newly added or refactored popup menu, floating overlay, drawer, sheet, panel, collapsible section, and visibility toggle in Loom UI MUST wire up unified smooth enter and exit transitions — reusing Carafe / `carafe_ui` GPU-composited motion primitives (`popover` / `modal` / `adaptiveSheet` / `presentOverlay` / `present` / `crossfadeReveal` with `smoothPanelEnterMotion()` & `panelExitMotion()`, animating `opacity` + `offsetY`/`scale` with `pointerEvents` disabled during exit to prevent click-through or double-triggers). Never ship bare conditional mount/unmount hard cuts (`when` or un-animated portals) for interactive surfaces.
   - All continuous frame-driven interactions (scroll, drag, tab/page transitions, overlays) must run on Carafe's GPU compositor fast path (`DirtyComposite` / promoted layer transforms, demoting back to Base Layer 0 at rest) with zero per-frame Base/page `DirtyLayout`, `DirtyPaint`, or rebuilds.
   - Any new or changed interactive transition must include `ui/` regression tests asserting active enter/exit transition states, exit `pointerEvents` isolation, zero per-frame Base/page repaint/relayout during motion, and cross-transition state fidelity (scroll position preservation, zero blank first frame, preview-to-settled alignment).
6. **Verify-First (Formal Verification Default Discipline)**:
   - Core pure algorithms, billing/quota arithmetic, index/slice bounds, and permission policy checks default to `verified def` (with `requires`/`ensures`/`invariant`/`modifies`).
   - Critical protocol handshakes, queues, and scheduler state machines should extract a pure kernel sharing a single source of truth with production code (e.g. `src/acp_handshake_kernel.sdr`, `src/steer_queue_kernel.sdr`) and ship a bounded model-checking harness verified with `sidra verify --protocol --steps N`.
7. **Sidra Conventions**:
   - No `Mk*` constructor prefixes (use same-name shorthand `data Foo { ... }`).
   - Use `cell`/`@`/`<-` (never deprecated `cellNew`/`cellGet`/`cellSet`).
   - Never hand-edit auto-generated `src/ui_assets.sdr` or `src/builtin_skill_assets.sdr`.
8. **Isolated `HOME` Anti-Blacklist Pass-Through & Worker Anti-Popup Guard**:
   - `src/isolated_home_kernel.sdr` + `ensureIsolatedHomeHostLinks` (`src/accounts.sdr`) is the single source of truth for isolated-`HOME` backends (`agy`, `opencode`, `dsh`): AI CLI directories (`.gemini`, `.codex`, `.claude`, `.claude.json`, `.pi`, `.opencode`, `.dsh`, `.grok`, `.agents`, `.config/{opencode,claude,codex,gemini,agy,pi,dsh,grok,...}`, `account.json`) stay strictly isolated per account, while non-AI `$REAL_HOME/.config/*`, macOS `Library/Preferences/.wrangler` + `Library/Keychains`, and common top-level dev credentials (`.ssh`, `.gitconfig`, `.aws`, `.docker`, `.kube`, `.npmrc`, `.cargo`, `.gh`, etc.) are idempotently symlinked without touching existing AI dirs, real files, live symlinks, or `Library/{Caches,Application Support}`.
   - Unattended CLI Workers automatically receive non-invasive anti-popup env defaults (`WRANGLER_SEND_METRICS=false`, `NO_OPEN=1`, `BROWSER=/usr/bin/false`, honoring explicit `acc.env` overrides and without injecting `CI=true`).
   - Cloudflare Workers (`app.loomd.dev` / `signal.loomd.dev`) deploy exclusively via GitHub Actions (`.github/workflows/deploy-workers.yml`) on push to `main`; never run unauthenticated local `wrangler login` or `wrangler deploy`.
9. **Agent Migrations Ledger (`src/agent_migrations.sdr`)**:
   - Whenever you modify any Router- or Worker-visible MCP tool, parameter, or core behavioral rule, append a new monotonically numbered entry (1–2 concise sentences, scoped `MigrationRouter` / `MigrationWorker` / `MigrationBoth`, never reusing or reordering IDs) to `agentMigrations()` in `src/agent_migrations.sdr` so already-running `--resume` sessions receive a one-shot delta notification without invalidating prompt caches.

## Concurrent Worktree & Main Merge Workflow

1. **Isolate concurrent edits with `git worktree`**:
   - Keep `~/code/loom` clean on `main`. Do not edit directly in the main checkout when concurrent tasks may be running; work in an isolated `git worktree` (e.g. `git -C ~/code/loom worktree add -b <branch> <dir> origin/main`).
2. **Rebase before landing**:
   - Always run `git fetch origin main && git rebase origin/main` before merging/pushing.
   - `src/ui_assets.sdr` is **gitignored** and generated at build/release time (never commit it). For backend-only checks in a fresh checkout, run `python3 scripts/embed_ui.py --stub`; before building a shippable binary or after touching `ui/`, run `python3 scripts/embed_ui.py --build` (`loom dev` also auto-generates it if missing).
3. **Direct push for small verified changes**:
   - For small fixes and routine improvements (UI polish, bug fixes, prompt/doc updates), commit and push directly to `main` once all checks and tests pass.

## Build, Asset Embedding & Testing Rules

1. **macOS deployment target (required)**:
   - Always pass `MACOSX_DEPLOYMENT_TARGET=14.0` on macOS (macOS 27 / Darwin 26 CommandLineTools otherwise tags Mach-O `minos` as `28.0`).
2. **Scoped verification matrix (avoid redundant cross-layer rebuilds)**:
   - Verify strictly according to changed paths so parallel Workers do not waste CPU on unrelated targets:
     - **Backend-only changes** (`src/`, `tests/`, `skills/` — no `wire/`, `ui/`, `ios/` edits): run backend `sidra check` + backend `sidra verify` (+ `sidra verify --protocol --steps N` when touching a protocol kernel) + backend `sidra test` (use `LOOM_TEST_FILTER=<suite>` during iteration, full backend `sidra test` before pushing). Skip `ui/` tests, `ios/` tests, `embed_ui.py --build`, and iPhone reinstall.
     - **iOS-only changes** (`ios/` — no `ui/`, `src/` edits): run `(cd ios && sidra check)` + `(cd ios && sidra test)` (use `LOOM_TEST_FILTER=<suite>` during iteration). Skip WebUI tests, backend tests, and `embed_ui.py --build`.
     - **UI / Carafe changes** (`ui/`, `carafe.js`): iterate on a single spec via `./scripts/test_ui_spec.sh <spec>` (compiles only that spec, leaving `ui/sidra.toml` untouched) or `LOOM_TEST_FILTER=<suite>` on warm cache; before pushing, run full `(cd ui && sidra check && sidra test)` (plus `(cd ui && sidra verify)` when adding or editing `verified def` contracts in `ui/`) + `python3 scripts/embed_ui.py --build` + backend `sidra check` (plus `(cd ios && sidra check)` if shared UI exports/signatures changed). Keep `rg "carafe\.flex" ui/src/` at 0 hits.
     - **Shared protocol/library changes** (`wire/`, `apple/`, `lib/*`): run `sidra check` and `sidra test` for each affected package (and `embed_ui.py --build` if `ui/` is affected).
3. **Unified single-compile test runners (do not split back into N targets)**:
   - `sidra.toml` (`tests/all_tests.sdr`), `ui/sidra.toml` (`tests/all_specs.sdr`), and `ios/sidra.toml` (`tests/all_ios_specs.sdr`) each compile the package graph **once** and execute matching suites in isolated parallel subprocesses (`--suite <name>`).
   - Filter suites with `LOOM_TEST_FILTER=<substr[,substr...]>` (case-insensitive substring match; e.g. `LOOM_TEST_FILTER=router` or `LOOM_TEST_FILTER=store,webui`), cap parallelism with `LOOM_TEST_JOBS=<n>`, or list suites with `--list`.
   - When adding a new `*_test.sdr` or `*_spec.sdr` suite, export `pub def main()` and register it in `all_tests.sdr` / `all_specs.sdr` / `all_ios_specs.sdr` — never append extra targets to `tests = [...]` in `sidra.toml` (which reintroduces N× redundant serial compilation).
4. **Generate/embed WebUI on build (never commit `src/ui_assets.sdr`)**:
   - `src/ui_assets.sdr` is listed in `.gitignore` and generated at build time by `python3 scripts/embed_ui.py` (`--stub` for fast backend-only `sidra check` / `sidra test`, `--build` to compile `ui/` and embed full assets including `carafe.js` from `CARAFE_JS`, sibling `../carafe`, or the pinned Sidra package cache).
5. **SSOT boundary & `skills/loom/SKILL.md` hygiene**:
   - Internal architecture details stay in `AGENTS.md` (single source of truth); `skills/loom/SKILL.md` stays a concise usage/ops cheat sheet (~2–3 KB) containing only stable operational entry points, config/layout pointers, and troubleshooting steps — never architecture wikis, changelogs, UI feature lists, or duplicates of `AGENTS.md` / MCP tool schemas.
   - Whenever CLI commands, top-level `loom.toml` sections, `~/.loom` layout, IM slash commands, or core runtime behavior (e.g. reload, recovery, runner semantics) change, update `skills/loom/SKILL.md` in the **same PR/commit** and run `python3 scripts/embed_skills.py` to regenerate `src/builtin_skill_assets.sdr` (byte-for-byte parity is enforced by `sidra test`).
   - Runtime `ensureStarterSkills` tracks per-file SHA-256 digests in `~/.loom/skills/.starter_hashes.json` and automatically upgrades unmodified starter skills on `loomd` startup/hot-reload while preserving user-modified files untouched.
6. **Unset inherited `LOOM_*` env vars when running backend tests inside a Worker**:
   - Running `sidra test` inside a Loom Worker inherits `LOOM_TASK_ID`, `LOOM_WORKSPACE`, `LOOM_API_URL`, and `LOOM_API_TOKEN`, which can interfere with offline MCP/config tests. Always wrap backend `sidra test` with `env -u ...` as shown below.
7. **Reinstall Loom on the paired iPhone after pushing to `main`**
   - After each push to `main` that changes `ui/` or `ios/` or syncs Carafe, hot-reload the local WebUI and run `xcrun devicectl list devices`.
   - If the paired iPhone (`LOOM_IOS_DEVICE_ID`) is online and paired (`available (paired)` or `connected`), fast-forward the clean `~/code/loom` checkout to the latest `origin/main`. Rebuild and install from there, verify the signature and confirm the app appears on the device.
   - If the phone is offline or unpaired, report the skipped install and continue delivery.

## Verification Commands

```sh
# Backend typecheck, formal verification & tests (safe inside Loom Workers)
MACOSX_DEPLOYMENT_TARGET=14.0 sidra check
MACOSX_DEPLOYMENT_TARGET=14.0 sidra verify
MACOSX_DEPLOYMENT_TARGET=14.0 sidra verify --protocol --steps 8 --src-root src tests/verify_acp_handshake_protocol.sdr
MACOSX_DEPLOYMENT_TARGET=14.0 sidra verify --timeout 60000 --protocol --steps 8 --src-root src tests/verify_steer_queue_protocol.sdr
env -u LOOM_TASK_ID -u LOOM_WORKSPACE -u LOOM_API_URL -u LOOM_API_TOKEN \
  MACOSX_DEPLOYMENT_TARGET=14.0 sidra test

# Fast single-suite backend iteration (comma-separated substrings supported)
LOOM_TEST_FILTER=store env -u LOOM_TASK_ID -u LOOM_WORKSPACE -u LOOM_API_URL -u LOOM_API_TOKEN \
  MACOSX_DEPLOYMENT_TARGET=14.0 sidra test

# Frontend Carafe UI regression tests (unified single-compile runner)
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra check)
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra verify)  # required when touching `verified def` in ui/
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# Fast single-spec UI iteration (warm filter OR isolated single-spec compile)
(cd ui && LOOM_TEST_FILTER=tasks MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)
./scripts/test_ui_spec.sh tasks_execution_spec

# iOS typecheck & tests (unified single-compile runner; supports LOOM_TEST_FILTER=...)
(cd ios && MACOSX_DEPLOYMENT_TARGET=14.0 sidra check)
(cd ios && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# Rebuild & embed WebUI (only after ui/ or carafe.js changes)
MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build

# The dev watcher and CF deployment use --build --shell-only. Do not copy the
# unstamped index.html over build/web or mix static files from separate builds.
# app.loomd.dev (cf-shell) and signal.loomd.dev (cf-signal) auto-deploy via
# .github/workflows/deploy-workers.yml on push to main (requires repo secrets
# CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID). NEVER run unauthenticated
# local `wrangler login` or `wrangler deploy` from Workers (which triggers
# browser OAuth popups); push to main and let `deploy-workers.yml` deploy.
# loomd.dev is served by GitHub Pages (.github/workflows/pages.yml), not cf-site.

# After pushing UI, iOS or Carafe updates to main and hot-reloading the WebUI
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun devicectl list devices

# Only when the paired iPhone above is online (set LOOM_IOS_DEVICE_ID)
(
  set -e
  : "${LOOM_IOS_DEVICE_ID:?set LOOM_IOS_DEVICE_ID to paired iPhone UDID}"
  cd ~/code/loom
  test "$(git branch --show-current)" = main
  test -z "$(git status --porcelain)"
  git fetch origin main
  git merge --ff-only origin/main
  test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
  MACOSX_DEPLOYMENT_TARGET=14.0 DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ./scripts/build_ios.sh --install --device "$LOOM_IOS_DEVICE_ID"
  codesign --verify --deep --strict ios/build/Loom.app
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun devicectl device info apps --device "$LOOM_IOS_DEVICE_ID" --bundle-id dev.loomd.app
)

# Remote iOS OTA update via TestFlight Internal (auto-bumps build number, signs, uploads, waits for VALID)
./scripts/upload_testflight.sh

# Re-embed starter skills (after skills/ changes)
python3 scripts/embed_skills.py

# Release binary
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
```

## 纯 Sidra 工程铁律

- **纯 Sidra 铁律**：本仓库业务逻辑一律用纯 Sidra（`.sdr`）编写，只允许最小平台宿主胶水（如系统/Web/Metal/Audio API 桥接）；严禁绕道用 TS/JS/Swift/Python 等写业务逻辑。若 Sidra 语言或标准库对目标平台支持不足，优先补齐 Sidra 自身能力而非在下游绕道。
- **Verify 规范**：可判定不变量优先用 `sidra verify`（`verified def`）覆盖并接入热路径单一事实来源；严禁手写脱离生产迁移函数的独立纸面 `*_protocol.sdr` 模型。
