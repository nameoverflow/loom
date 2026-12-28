#!/usr/bin/env bash
# Build native Windows Loom.exe (D3D11 + DirectWrite + Win32 + QUIC/Relay + embedded .ico).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist/Loom.exe"
CONSOLE=0
LOOM_BIN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --console) CONSOLE=1; shift ;;
    --out) OUT="$2"; shift 2 ;;
    --loom-bin) LOOM_BIN="$2"; shift 2 ;;
    -*) echo "Unknown argument: $1" >&2; exit 2 ;;
    *) OUT="$1"; shift ;;
  esac
done

case "$OUT" in
  /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
  *) OUT="$(pwd)/$OUT" ;;
esac

mkdir -p "$(dirname "$OUT")" "$ROOT/windows/build"

# Generate Windows Vista+ PNG-in-ICO from ios/Assets.xcassets/AppIcon.appiconset/AppIcon-Default.png
ICON_PNG="$ROOT/ios/Assets.xcassets/AppIcon.appiconset/AppIcon-Default.png"
ICON_ICO="$ROOT/windows/build/Loom.ico"
ICON_RES="$ROOT/windows/build/Loom.res"

PYTHON="$(command -v python3 >/dev/null 2>&1 && echo python3 || echo python)"
"$PYTHON" - "$ICON_PNG" "$ICON_ICO" <<'PY'
import struct, sys
png_path, ico_path = sys.argv[1], sys.argv[2]
data = open(png_path, "rb").read()
assert data[:8] == b"\x89PNG\r\n\x1a\n", "invalid PNG header"
# ICONDIR (6 bytes) + ICONDIRENTRY (16 bytes) + raw PNG bytes (w=0,h=0 => 256px+)
header = struct.pack("<HHH", 0, 1, 1)
entry = struct.pack("<BBBBHHII", 0, 0, 0, 0, 1, 32, len(data), 22)
with open(ico_path, "wb") as f:
    f.write(header + entry + data)
print(f"Generated {ico_path} ({len(data) + 22} bytes)")
PY

cp "$ROOT/windows/Loom.rc" "$ROOT/windows/build/Loom.rc"
if command -v llvm-rc >/dev/null 2>&1; then
  (cd "$ROOT/windows/build" && MSYS_NO_PATHCONV=1 llvm-rc /FO Loom.res Loom.rc)
elif command -v rc >/dev/null 2>&1; then
  (cd "$ROOT/windows/build" && MSYS_NO_PATHCONV=1 rc /nologo /fo Loom.res Loom.rc)
else
  echo "ERROR: neither llvm-rc nor rc found on PATH" >&2
  exit 1
fi

test -s "$ICON_RES"

# Temporarily wire Loom.res (and GUI subsystem) via ios/sidra.local.toml without dirtying git.
LOCAL_TOML="$ROOT/ios/sidra.local.toml"
BACKUP_TOML=""
if [[ -f "$LOCAL_TOML" ]]; then
  BACKUP_TOML="$(mktemp)"
  cp "$LOCAL_TOML" "$BACKUP_TOML"
fi
cleanup_local_toml() {
  if [[ -n "$BACKUP_TOML" && -f "$BACKUP_TOML" ]]; then
    mv "$BACKUP_TOML" "$LOCAL_TOML"
  else
    rm -f "$LOCAL_TOML"
  fi
}
trap cleanup_local_toml EXIT

if [[ "$CONSOLE" -eq 1 ]]; then
  EXTRA_LINK_FLAGS='"../windows/build/Loom.res"'
else
  EXTRA_LINK_FLAGS='"../windows/build/Loom.res", "-Wl,/SUBSYSTEM:WINDOWS,/ENTRY:mainCRTStartup"'
fi

cat > "$LOCAL_TOML" <<EOF
[target.native]
link_flags = [$EXTRA_LINK_FLAGS]
EOF

# Build Loom.exe via Sidra native target (consumes ios/src/ + ui/ + apple/ + carafe/host/windows/)
(
  cd "$ROOT/ios"
  sidra build --target native --release -o "$OUT"
)

ls -lh "$OUT"

if [[ -n "$LOOM_BIN" ]]; then
  if [[ ! -f "$LOOM_BIN" ]]; then
    echo "ERROR: Bundled Windows loom.exe not found at $LOOM_BIN" >&2
    exit 1
  fi
  DST_DIR="$(dirname "$OUT")/bin"
  DST_LOOM="$DST_DIR/loom.exe"
  mkdir -p "$DST_DIR"
  if [[ "$LOOM_BIN" != "$DST_LOOM" ]]; then
    cp -f "$LOOM_BIN" "$DST_LOOM"
  fi
  echo "Bundled local server binary: $DST_LOOM"
  ls -lh "$DST_LOOM"
else
  echo "Note: no --loom-bin provided; Loom.exe built without colocated loom.exe."
fi
