#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
CARAFE_JS="${CARAFE_JS:-$HOME/code/carafe/host/web/carafe.js}"

echo "[deploy_cf_shell] Building Loom WebUI bundle in $ROOT/ui/build/web ..."
mkdir -p "$ROOT/ui/build/web"
cp "$ROOT/ui/web/index.html" \
   "$ROOT/ui/web/p2p.js" \
   "$ROOT/ui/web/manifest.json" \
   "$ROOT/ui/web/apple-touch-icon.png" \
   "$ROOT/ui/web/icon-192.png" \
   "$ROOT/ui/web/icon-512.png" \
   "$ROOT/ui/build/web/"
if [ -f "$CARAFE_JS" ]; then
  cp "$CARAFE_JS" "$ROOT/ui/build/web/host.js"
fi
(cd "$ROOT/ui" && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --target wasm-gc -o build/web/loom_ui.wasm)

echo "[deploy_cf_shell] Deploying Cloudflare Worker static shell (loom-shell -> loom.hcyue.me/*) ..."
cd "$ROOT/cf-shell"
exec npx --yes wrangler@latest deploy
