#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
MACOSX_DEPLOYMENT_TARGET=14.0 python3 "$ROOT/scripts/embed_ui.py" --build --shell-only

echo "[deploy_cf_shell] Deploying Cloudflare Worker static shell (loom-shell -> loom.hcyue.me/*) ..."
cd "$ROOT/cf-shell"
exec npx --yes wrangler@latest deploy
