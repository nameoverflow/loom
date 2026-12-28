#!/usr/bin/env bash
# Build and atomically code-sign the Loom CLI/daemon binary (`dev.loomd.cli`).
# On macOS, reuses scripts/codesign_macos.sh (Developer ID Application ->
# Apple Development -> ad-hoc fallback) with MACOSX_DEPLOYMENT_TARGET=14.0.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_BIN="$ROOT/build/loom"
IDENTIFIER="dev.loomd.cli"
RELEASE=1
INSTALL_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_BIN="${2:?--out requires a path}"; shift 2 ;;
    --debug) RELEASE=0; shift ;;
    --release) RELEASE=1; shift ;;
    --install)
      if [[ $# -ge 2 && "$2" != --* ]]; then
        INSTALL_DIR="$2"; shift 2
      else
        INSTALL_DIR="${HOME}/.local/bin"; shift
      fi
      ;;
    *) echo "Usage: $0 [--release|--debug] [--out <path>] [--install [dir]]" >&2; exit 2 ;;
  esac
done

mkdir -p "$(dirname "$OUT_BIN")"
TMP_BIN="${OUT_BIN}.$$.new"
trap 'rm -f "$TMP_BIN"' EXIT

if [[ ! -f "$ROOT/src/ui_assets.sdr" ]]; then
  echo "==> Generating embedded WebUI assets (src/ui_assets.sdr)..."
  (cd "$ROOT" && MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build)
fi

BUILD_ARGS=(build -o "$TMP_BIN")
if [[ "$RELEASE" -eq 1 ]]; then
  BUILD_ARGS=(build --release -o "$TMP_BIN")
fi

echo "==> Building Loom CLI binary ($([ "$RELEASE" -eq 1 ] && echo release || echo debug))..."
(cd "$ROOT" && MACOSX_DEPLOYMENT_TARGET=14.0 sidra "${BUILD_ARGS[@]}")
chmod 0755 "$TMP_BIN"

if [[ "$(uname -s)" == "Darwin" ]]; then
  echo "==> Code-signing and atomically publishing $OUT_BIN ($IDENTIFIER)..."
  "$ROOT/scripts/codesign_macos.sh" --src "$TMP_BIN" --dst "$OUT_BIN" --identifier "$IDENTIFIER"
  rm -f "$TMP_BIN"
else
  mv -f "$TMP_BIN" "$OUT_BIN"
fi
trap - EXIT

if [[ -n "$INSTALL_DIR" ]]; then
  mkdir -p "$INSTALL_DIR"
  DEST_BIN="$INSTALL_DIR/loom"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    echo "==> Atomically installing signed binary to $DEST_BIN..."
    "$ROOT/scripts/codesign_macos.sh" --src "$OUT_BIN" --dst "$DEST_BIN" --identifier "$IDENTIFIER"
  else
    TMP_DST="${DEST_BIN}.$$.new"
    trap 'rm -f "$TMP_DST"' EXIT
    cp -f "$OUT_BIN" "$TMP_DST"
    chmod 0755 "$TMP_DST"
    mv -f "$TMP_DST" "$DEST_BIN"
    trap - EXIT
  fi
fi

echo "==> Done: $OUT_BIN"
