# AGENTS.md — Loom Architecture & Maintenance Rules

**Loom** is a pure-Sidra (`.sdr`) single-binary, zero-Docker, sessionless Task-centric personal agent with a built-in Carafe WasmGC WebUI (`ui/`), flat plain-file persistence (`~/.loom`), and multi-platform IM / CLI Worker orchestration.

## Architecture & Visual Identity

1. **Single Binary + Embedded Carafe WasmGC UI**:
   - Backend (`src/*.sdr`) serves HTTP/SSE (`webui.sdr`, `webui/`), manages Router/Spaces/Tasks/Triggers/Jobs/IM, and embeds the compiled WebUI in `src/ui_assets.sdr` and starter skills in `src/builtin_skill_assets.sdr`.
   - Frontend (`ui/src/*.sdr`, `ui/web/*`) builds to WasmGC (`ui/build/web/loom_ui.wasm`) using Carafe (`~/code/carafe`).
2. **Flat Plain-File Persistence (`~/.loom`)**:
   - No database or external daemon required: `loom.toml`, `WORKSPACE_MEMORY.md`, `spaces.json`, `spaces/<id>/MEMORY.md`, `sessions/*.jsonl`, `tasks/*.json`, `skills/<id>/SKILL.md`, `artifacts/`, `workspaces/`, and `jobs/`.
   - CLI Workers do **not** use dedicated Memory/Skill MCP tools — they read and edit plain Markdown files directly when needed.
3. **Flat Content, Floating Surfaces & Clean Typography**:
   - **Flat content** must stay frameless and shadow-free. Structure lists, metrics, charts and settings with whitespace, typography and subtle separators. Use solid fills and no gradients anywhere.
   - **Floating surfaces** (popovers, dropdowns, tooltips and modals) use restrained, soft diffuse shadows and a faint translucent hairline. Reuse Carafe’s `floatingSurface` or `drawFloatingSurface` for consistent light and dark themes.
   - Use clean sans-serif typography for non-code UI (status rows, tool execution history, metadata); avoid overusing bold monospace outside code/IDs.
4. **Framework-First Primitives, 120Hz Compositing & Transition Invariants**:
   - Reuse or upstream reusable transitions, continuous gestures, page/overlay slides, and scroll-state primitives in Carafe (`~/code/carafe`); never hand-roll per-screen frame-by-frame animation state machines or reactive-signal drag translations in `ui/`.
   - **Mandatory Smooth Enter/Exit Transitions (Hard Constraint)**: Every newly added or refactored popup menu, floating overlay, drawer, sheet, panel, collapsible section, and visibility toggle in Loom UI MUST wire up unified smooth enter and exit transitions — reusing existing Carafe/Loom GPU-composited motion primitives (`presentOverlay` / `presentAnchoredOverlayWithThreshold` / `loomAnimatedAnchoredPopover` / `present` / `collapseReveal` with `smoothPanelEnterMotion()` & `panelExitMotion()`, animating `opacity` + `offsetY`/`scale` with `pointerEvents` disabled during exit to prevent click-through or double-triggers). Never ship bare conditional mount/unmount hard cuts (`when` or un-animated portals) for interactive surfaces.
   - All continuous frame-driven interactions (scroll, drag, tab/page transitions, overlays) must run on Carafe's GPU compositor fast path (`DirtyComposite` / promoted layer transforms, demoting back to Base Layer 0 at rest) with zero per-frame Base/page `DirtyLayout`, `DirtyPaint`, or rebuilds.
   - Any new or changed interactive transition must include `ui/` regression tests asserting active enter/exit transition states, exit `pointerEvents` isolation, zero per-frame Base/page repaint/relayout during motion, and cross-transition state fidelity (scroll position preservation, zero blank first frame, preview-to-settled alignment).
5. **Sidra Conventions**:
   - No `Mk*` constructor prefixes (use same-name shorthand `data Foo { ... }`).
   - Use `cell`/`@`/`<-` (never deprecated `cellNew`/`cellGet`/`cellSet`).
   - Never hand-edit auto-generated `src/ui_assets.sdr` or `src/builtin_skill_assets.sdr`.

## Concurrent Worktree & Main Merge Workflow

1. **Isolate concurrent edits with `git worktree`**:
   - Keep `~/code/loom` clean on `main`. Do not edit directly in the main checkout when concurrent tasks may be running; work in an isolated `git worktree` (e.g. `git -C ~/code/loom worktree add -b <branch> <dir> origin/main`).
2. **Rebase before landing**:
   - Always run `git fetch origin main && git rebase origin/main` before merging/pushing.
   - Do not clobber concurrent `src/ui_assets.sdr` updates: if your change did not touch `ui/`, leave `src/ui_assets.sdr` untouched; if you touched `ui/`, rebuild `loom_ui.wasm` and re-run `python3 scripts/embed_ui.py` after rebasing.
3. **Direct push for small verified changes**:
   - For small fixes and routine improvements (UI polish, bug fixes, prompt/doc updates), commit and push directly to `main` once all checks and tests pass.

## Build, Asset Embedding & Testing Rules

1. **macOS deployment target (required)**:
   - Always pass `MACOSX_DEPLOYMENT_TARGET=14.0` on macOS (macOS 27 / Darwin 26 CommandLineTools otherwise tags Mach-O `minos` as `28.0`).
2. **Re-embed WebUI after `ui/` or `carafe.js` changes**:
   - Whenever you modify `ui/` or sync `~/code/carafe/host/web/carafe.js` into `ui/build/web/host.js` (along with `ui/web/*`), rebuild `ui/build/web/loom_ui.wasm` and run `python3 scripts/embed_ui.py` so `src/ui_assets.sdr` stays in sync.
3. **SSOT boundary & `skills/loom/SKILL.md` hygiene**:
   - Internal architecture details stay in `AGENTS.md` (single source of truth); `skills/loom/SKILL.md` stays a concise usage/ops cheat sheet (~2–3 KB) containing only stable operational entry points, config/layout pointers, and troubleshooting steps — never architecture wikis, changelogs, UI feature lists, or duplicates of `AGENTS.md` / MCP tool schemas.
   - Whenever CLI commands, top-level `loom.toml` sections, `~/.loom` layout, IM slash commands, or core runtime behavior (e.g. reload, recovery, runner semantics) change, update `skills/loom/SKILL.md` in the **same PR/commit** and run `python3 scripts/embed_skills.py` to regenerate `src/builtin_skill_assets.sdr` (byte-for-byte parity is enforced by `sidra test`).
   - Runtime `ensureStarterSkills` tracks per-file SHA-256 digests in `~/.loom/skills/.starter_hashes.json` and automatically upgrades unmodified starter skills on `loomd` startup/hot-reload while preserving user-modified files untouched.
4. **Unset inherited `LOOM_*` env vars when running backend tests inside a Worker**:
   - Running `sidra test` inside a Loom Worker inherits `LOOM_TASK_ID`, `LOOM_WORKSPACE`, `LOOM_API_URL`, and `LOOM_API_TOKEN`, which can interfere with offline MCP/config tests. Always wrap backend `sidra test` with `env -u ...` as shown below.
5. **Reinstall Loom on the paired iPhone after pushing to `main`**
   - After each push to `main` that changes `ui/` or `ios/` or syncs Carafe, hot-reload the local WebUI and run `xcrun devicectl list devices`.
   - If hcyue’s iPhone (`00008150-001A74C23A52401C`) is online and paired (`available (paired)` or `connected`), fast-forward the clean `~/code/loom` checkout to the latest `origin/main`. Rebuild and install from there, verify the signature and confirm the app appears on the device.
   - If the phone is offline or unpaired, report the skipped install and continue delivery.

## Verification Commands

```sh
# Backend typecheck
MACOSX_DEPLOYMENT_TARGET=14.0 sidra check

# Backend test suite (safe inside Loom Workers)
env -u LOOM_TASK_ID -u LOOM_WORKSPACE -u LOOM_API_URL -u LOOM_API_TOKEN \
  MACOSX_DEPLOYMENT_TARGET=14.0 sidra test

# Frontend Carafe UI regression tests
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# Rebuild & embed WebUI (after ui/ or carafe.js changes)
MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build

# The dev watcher and CF deployment use --build --shell-only. Do not copy the
# unstamped index.html over build/web or mix static files from separate builds.

# After pushing UI, iOS or Carafe updates to main and hot-reloading the WebUI
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun devicectl list devices

# Only when the paired iPhone above is online
(
  set -e
  cd ~/code/loom
  test "$(git branch --show-current)" = main
  test -z "$(git status --porcelain)"
  git fetch origin main
  git merge --ff-only origin/main
  test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
  MACOSX_DEPLOYMENT_TARGET=14.0 DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ./scripts/build_ios.sh --install --device 00008150-001A74C23A52401C
  codesign --verify --deep --strict ios/build/Loom.app
  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun devicectl device info apps --device 00008150-001A74C23A52401C --bundle-id dev.loomd.app
)

# Remote iOS OTA update via TestFlight Internal (auto-bumps build number, signs, uploads, waits for VALID)
./scripts/upload_testflight.sh

# Re-embed starter skills (after skills/ changes)
python3 scripts/embed_skills.py

# Release binary
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
```
