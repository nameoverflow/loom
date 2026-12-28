#!/usr/bin/env bash
# Zero-PII macOS atomic code-signing helper for local CLI binaries.
# On non-macOS hosts this script is a clean no-op (exit 0).
#
# Identity resolution order (macOS only):
#   1. $LOOM_CODESIGN_IDENTITY if non-empty (e.g. LOOM_CODESIGN_IDENTITY="-" for ad-hoc)
#   2. First valid "Developer ID Application:" certificate (40-char SHA-1) from
#      `security find-identity -v -p codesigning`
#   3. First valid "Apple Development:" certificate (40-char SHA-1)
#   4. Silent fallback to "-" (ad-hoc)
#
# Always signs a temporary `.new` file and atomically replaces the target with `mv -f`.
#
# Usage:
#   scripts/codesign_macos.sh --resolve
#   scripts/codesign_macos.sh <binary> <identifier>
#   scripts/codesign_macos.sh --src <src> --dst <dst> --identifier <identifier>
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  exit 0
fi

resolve_keychain_home() {
  local sign_home="${HOME:-}"
  if [[ -n "$sign_home" && -f "$sign_home/Library/Keychains/login.keychain-db" ]]; then
    printf '%s' "$sign_home"
    return 0
  fi
  local user real_home
  user="$(id -un 2>/dev/null || true)"
  if [[ -n "$user" ]]; then
    real_home="$(dscl . -read "/Users/$user" NFSHomeDirectory 2>/dev/null | sed 's/^[^:]*:[[:space:]]*//' || true)"
    if [[ -n "$real_home" && -f "$real_home/Library/Keychains/login.keychain-db" ]]; then
      printf '%s' "$real_home"
      return 0
    fi
  fi
  printf '%s' "$sign_home"
}

resolve_identity() {
  if [[ -n "${LOOM_CODESIGN_IDENTITY:-}" ]]; then
    printf '%s' "$LOOM_CODESIGN_IDENTITY"
    return 0
  fi
  local sign_home out
  sign_home="$(resolve_keychain_home)"
  out="$(HOME="$sign_home" security find-identity -v -p codesigning 2>/dev/null || true)"
  if [[ -z "$out" ]]; then
    printf '%s' "-"
    return 0
  fi
  printf '%s\n' "$out" | awk '
    BEGIN { best_prio = 0; best_hash = "-" }
    {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (match(line, /^[0-9]+\)[[:space:]]+/)) {
        rest = substr(line, RLENGTH + 1)
        if (match(rest, /^[0-9A-Fa-f]{40}[[:space:]]+"/)) {
          hash = substr(rest, 1, 40)
          label = substr(rest, RLENGTH + 1)
          if (substr(label, length(label), 1) == "\"") {
            label = substr(label, 1, length(label) - 1)
            prio = 0
            if (index(label, "Developer ID Application:") == 1) prio = 2
            else if (index(label, "Apple Development:") == 1) prio = 1
            if (prio > best_prio) {
              best_prio = prio
              best_hash = hash
            }
          }
        }
      }
    }
    END { print best_hash }
  '
}

MODE="sign"
SRC=""
DST=""
IDENTIFIER=""

if [[ $# -eq 1 && "$1" == "--resolve" ]]; then
  resolve_identity
  printf '\n'
  exit 0
elif [[ $# -eq 2 ]]; then
  SRC="$1"
  DST="$1"
  IDENTIFIER="$2"
else
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --src) SRC="${2:?--src requires a path}"; shift 2 ;;
      --dst) DST="${2:?--dst requires a path}"; shift 2 ;;
      --identifier) IDENTIFIER="${2:?--identifier requires a bundle identifier}"; shift 2 ;;
      *) echo "Usage: $0 [--resolve | <binary> <identifier> | --src <src> --dst <dst> --identifier <id>]" >&2; exit 2 ;;
    esac
  done
fi

if [[ -z "$SRC" || -z "$DST" || -z "$IDENTIFIER" ]]; then
  echo "ERROR: --src, --dst, and --identifier are required" >&2
  exit 2
fi
if [[ ! -f "$SRC" ]]; then
  echo "ERROR: Source binary not found: $SRC" >&2
  exit 1
fi

SIGN_HOME="$(resolve_keychain_home)"
SIGN_ID="$(resolve_identity)"

TMP_PATH="${DST}.$$.new"
trap 'rm -f "$TMP_PATH"' EXIT

if [[ "$SRC" != "$TMP_PATH" ]]; then
  cp -f "$SRC" "$TMP_PATH"
fi
chmod 0755 "$TMP_PATH"

# Omit --options runtime because local `loom` builds link non-platform Homebrew
# OpenSSL dylibs (Hardened Runtime Library Validation aborts launch).
SIGN_ARGS=(--force --sign "$SIGN_ID" --identifier "$IDENTIFIER")
if [[ "$SIGN_ID" != "-" ]]; then
  SIGN_ARGS+=(--timestamp)
fi
HOME="$SIGN_HOME" codesign "${SIGN_ARGS[@]}" "$TMP_PATH"
codesign --verify --strict "$TMP_PATH"
mv -f "$TMP_PATH" "$DST"
trap - EXIT
