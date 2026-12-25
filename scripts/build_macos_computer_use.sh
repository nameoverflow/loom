#!/usr/bin/env bash
# Build and atomically code-sign `loom-macos-computer-use` (dev.loomd.computer-use).
# Targets macOS 14.0+ arm64 and reuses scripts/codesign_macos.sh for zero-PII stable signing.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Skipping loom-macos-computer-use build on non-macOS host."
  exit 0
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/tools/macos-computer-use/main.swift"
OUT_BIN="$ROOT/build/loom-macos-computer-use"
IDENTIFIER="dev.loomd.computer-use"
MIN_OS="14.0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_BIN="${2:?--out requires a path}"; shift 2 ;;
    *) echo "Usage: $0 [--out <path>]" >&2; exit 2 ;;
  esac
done

mkdir -p "$(dirname "$OUT_BIN")"
TMP_BIN="${OUT_BIN}.new"
trap 'rm -f "$TMP_BIN"' EXIT

MACOSX_DEPLOYMENT_TARGET="$MIN_OS" \
  swiftc -target "arm64-apple-macosx${MIN_OS}" -O -o "$TMP_BIN" "$SRC"

"$ROOT/scripts/codesign_macos.sh" --src "$TMP_BIN" --dst "$OUT_BIN" --identifier "$IDENTIFIER"
trap - EXIT
echo "==> Built and signed: $OUT_BIN ($IDENTIFIER)"
