#!/bin/sh
set -eu

PREPARE_ONLY=0
if [ "${1:-}" = "--prepare-only" ]; then
  PREPARE_ONLY=1
  shift
fi

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
MACOSX_DEPLOYMENT_TARGET=14.0 python3 "$ROOT/scripts/embed_ui.py" --build --shell-only

cp "$ROOT/cf-shell/_headers" "$ROOT/ui/build/web/_headers"
mkdir -p "$ROOT/ui/build/web/privacy" "$ROOT/ui/build/web/support"
cp "$ROOT/site/privacy/index.html" "$ROOT/ui/build/web/privacy/index.html"
cp "$ROOT/site/support/index.html" "$ROOT/ui/build/web/support/index.html"
cp "$ROOT/site/favicon.svg" "$ROOT/ui/build/web/favicon.svg"
if [ "$PREPARE_ONLY" -eq 1 ]; then
  echo "[deploy_cf_shell] Prepared static shell assets in ui/build/web."
  exit 0
fi
echo "[deploy_cf_shell] Deploying Cloudflare Worker static shell (standalone, no origin routes) ..."
cd "$ROOT/cf-shell"
exec npx --yes wrangler@latest deploy
