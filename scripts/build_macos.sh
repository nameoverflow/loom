#!/usr/bin/env bash
# Build, bundle non-system dylibs, formally sign (Developer ID Application +
# Hardened Runtime + secure timestamp), and verify the macOS Loom.app bundle (dev.loomd.mac).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT/ios"
OUT_APP="${OUT_APP:-$IOS_DIR/build/macos/Loom.app}"
BUNDLE_ID="dev.loomd.mac"
TEAM_ID="${APPLE_TEAM_ID:-LBDWT733YM}"
MIN_OS="14.0"
ENT_PLIST="$IOS_DIR/MacEntitlements.plist"
SIGN_ID="${CODESIGN_IDENTITY:-}"
ADHOC=0
INSTALL_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_APP="$2"; shift 2 ;;
    --identity) SIGN_ID="$2"; shift 2 ;;
    --team) TEAM_ID="$2"; shift 2 ;;
    --adhoc) ADHOC=1; shift ;;
    --install)
      if [[ $# -ge 2 && "$2" != --* ]]; then
        INSTALL_DIR="$2"; shift 2
      else
        INSTALL_DIR="/Applications"; shift
      fi
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Resolve the user's real macOS HOME when invoked inside a worker with an overridden HOME.
SIGN_HOME="$HOME"
if [[ ! -f "$SIGN_HOME/Library/Keychains/login.keychain-db" ]]; then
  REAL_HOME="$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
  if [[ -n "$REAL_HOME" && -f "$REAL_HOME/Library/Keychains/login.keychain-db" ]]; then
    SIGN_HOME="$REAL_HOME"
  fi
fi
if [[ -z "${SIDRA_HOME:-}" && ! -f "$HOME/.sidra/lib/libsidra_runtime.a" && -f "$SIGN_HOME/.sidra/lib/libsidra_runtime.a" ]]; then
  export SIDRA_HOME="$SIGN_HOME/.sidra"
fi

mkdir -p "$(dirname "$OUT_APP")"
rm -rf "$OUT_APP"

echo "==> Building Loom macOS app ($BUNDLE_ID, minos $MIN_OS) with Sidra..."
# Explicit MACOSX_DEPLOYMENT_TARGET=14.0 + arm64-apple-macosx14.0 (set by sidra target.macos min_os=14.0)
# prevents macOS 27.2 CLT from stamping LC_BUILD_VERSION minos=28.0.
(
  cd "$IOS_DIR"
  MACOSX_DEPLOYMENT_TARGET="$MIN_OS" \
  CFLAGS="${CFLAGS:-} -target arm64-apple-macosx${MIN_OS}" \
    sidra build --target macos-app --release -o "$OUT_APP"
)

BIN_PATH="$OUT_APP/Contents/MacOS/Loom"
PLIST_PATH="$OUT_APP/Contents/Info.plist"
FRAMEWORKS_DIR="$OUT_APP/Contents/Frameworks"

if [[ ! -x "$BIN_PATH" ]]; then
  echo "ERROR: Expected macOS executable not found at $BIN_PATH" >&2
  exit 1
fi

ACTUAL_BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST_PATH")"
if [[ "$ACTUAL_BUNDLE_ID" != "$BUNDLE_ID" ]]; then
  echo "ERROR: CFBundleIdentifier mismatch: got '$ACTUAL_BUNDLE_ID', expected '$BUNDLE_ID'" >&2
  exit 1
fi

MINOS_GOT="$(otool -l "$BIN_PATH" | awk '/cmd LC_BUILD_VERSION/,/ntools/ { if ($1 == "minos") { print $2; exit } }')"
echo "==> Verified Mach-O LC_BUILD_VERSION minos: ${MINOS_GOT:-unknown}"
if [[ "$MINOS_GOT" != "$MIN_OS" ]]; then
  echo "ERROR: Expected Mach-O minos=$MIN_OS (macOS 27.2 CLT bug produces 28.0); got '${MINOS_GOT:-missing}'" >&2
  exit 1
fi

echo "==> Bundling LXGW WenKai Lite fonts (Regular + Medium) into $OUT_APP/Contents/Resources/Fonts..."
FONT_CACHE_DIR="$SIGN_HOME/.cache/loom/fonts/lxgw-wenkai-lite-v1.530"
mkdir -p "$FONT_CACHE_DIR" "$OUT_APP/Contents/Resources/Fonts"
ensure_wenkai_font() {
  local fname="$1"
  local expected_sha="$2"
  local url="https://github.com/lxgw/LxgwWenKai-Lite/releases/download/v1.530/${fname}"
  local cached="$FONT_CACHE_DIR/$fname"
  if [[ -f "$cached" ]]; then
    local got_sha
    got_sha="$(shasum -a 256 "$cached" | awk '{print $1}')"
    if [[ "$got_sha" != "$expected_sha" ]]; then
      rm -f "$cached"
    fi
  fi
  if [[ ! -f "$cached" ]]; then
    echo "    Downloading $fname from official LxgwWenKai-Lite v1.530 release..."
    curl -fsSL -o "${cached}.tmp" "$url"
    local dl_sha
    dl_sha="$(shasum -a 256 "${cached}.tmp" | awk '{print $1}')"
    if [[ "$dl_sha" != "$expected_sha" ]]; then
      rm -f "${cached}.tmp"
      echo "ERROR: SHA-256 mismatch for $fname (got $dl_sha, expected $expected_sha)" >&2
      exit 1
    fi
    mv "${cached}.tmp" "$cached"
  fi
  cp "$cached" "$OUT_APP/Contents/Resources/Fonts/$fname"
}
ensure_wenkai_font "LXGWWenKaiLite-Regular.ttf" "f799a538a3355877e597a0ae04050e897932c9ae7689eb9227c2953c5dd549ea"
ensure_wenkai_font "LXGWWenKaiLite-Medium.ttf"  "9282063131640c9558a102560cf6d6f8ecc4bb441e74f2bcff032ce4786238d0"

echo "==> Bundling Noto Serif SC fonts (Medium 500 + Bold 700) into $OUT_APP/Contents/Resources/Fonts..."
SERIF_FONT_CACHE_DIR="$SIGN_HOME/.cache/loom/fonts/noto-serif-sc-2.003"
mkdir -p "$SERIF_FONT_CACHE_DIR"
ensure_noto_serif_font() {
  local fname="$1"
  local expected_sha="$2"
  local url="https://github.com/notofonts/noto-cjk/raw/Serif2.003/Serif/SubsetOTF/SC/${fname}"
  local cached="$SERIF_FONT_CACHE_DIR/$fname"
  if [[ -f "$cached" ]]; then
    local got_sha
    got_sha="$(shasum -a 256 "$cached" | awk '{print $1}')"
    if [[ "$got_sha" != "$expected_sha" ]]; then
      rm -f "$cached"
    fi
  fi
  if [[ ! -f "$cached" ]]; then
    echo "    Downloading $fname from official noto-cjk Serif2.003 release..."
    curl -fsSL -o "${cached}.tmp" "$url"
    local dl_sha
    dl_sha="$(shasum -a 256 "${cached}.tmp" | awk '{print $1}')"
    if [[ "$dl_sha" != "$expected_sha" ]]; then
      rm -f "${cached}.tmp"
      echo "ERROR: SHA-256 mismatch for $fname (got $dl_sha, expected $expected_sha)" >&2
      exit 1
    fi
    mv "${cached}.tmp" "$cached"
  fi
  cp "$cached" "$OUT_APP/Contents/Resources/Fonts/$fname"
}
ensure_noto_serif_font "NotoSerifSC-Medium.otf" "e4e9beb5aaeb951e101aa8f122e2a6801ea9e48ac9f9b6bdfeef2436b55bc8ee"
ensure_noto_serif_font "NotoSerifSC-Bold.otf"   "24693d48bdb9152f0a06b02af625638a1097abd6de4010ebba027f6e82710527"

echo "==> Bundling Source Serif 4 fonts (Regular + Italic + Bold + BoldItalic) into $OUT_APP/Contents/Resources/Fonts..."
LATIN_SERIF_FONT_CACHE_DIR="$SIGN_HOME/.cache/loom/fonts/source-serif-4-4.005R"
mkdir -p "$LATIN_SERIF_FONT_CACHE_DIR"
ensure_source_serif_font() {
  local fname="$1"
  local expected_sha="$2"
  local url="https://github.com/adobe-fonts/source-serif/raw/4.005R/OTF/${fname}"
  local cached="$LATIN_SERIF_FONT_CACHE_DIR/$fname"
  if [[ -f "$cached" ]]; then
    local got_sha
    got_sha="$(shasum -a 256 "$cached" | awk '{print $1}')"
    if [[ "$got_sha" != "$expected_sha" ]]; then
      rm -f "$cached"
    fi
  fi
  if [[ ! -f "$cached" ]]; then
    echo "    Downloading $fname from official adobe-fonts/source-serif 4.005R release..."
    curl -fsSL -o "${cached}.tmp" "$url"
    local dl_sha
    dl_sha="$(shasum -a 256 "${cached}.tmp" | awk '{print $1}')"
    if [[ "$dl_sha" != "$expected_sha" ]]; then
      rm -f "${cached}.tmp"
      echo "ERROR: SHA-256 mismatch for $fname (got $dl_sha, expected $expected_sha)" >&2
      exit 1
    fi
    mv "${cached}.tmp" "$cached"
  fi
  cp "$cached" "$OUT_APP/Contents/Resources/Fonts/$fname"
}
ensure_source_serif_font "SourceSerif4-Regular.otf" "edf160d0d584deee8a3bb2c3371b2a7624ca63580fbe02c57c1f4c91e84d8787"
ensure_source_serif_font "SourceSerif4-It.otf"      "f8062257f4693e438a8e317c9fe2b4393f0d4eed84d897edcbfd733c30a1c1a1"
ensure_source_serif_font "SourceSerif4-Bold.otf"    "f5fb9a7b1611353fdfebcf8b1e46c7d9108470f25999b841816d8b643b1856ff"
ensure_source_serif_font "SourceSerif4-BoldIt.otf"  "ebb5394e1e11e09480619c9bb10f020aded9530833edcbdb735a4702ae6fa09e"

echo "==> Bundling non-system dylibs into Contents/Frameworks (for Hardened Runtime Library Validation)..."
python3 - "$BIN_PATH" "$FRAMEWORKS_DIR" <<'PY'
import collections, os, shutil, stat, subprocess, sys

bin_path, fw_dir = sys.argv[1], sys.argv[2]

def is_external(dep: str) -> bool:
    return not dep.startswith((
        "/System/Library/",
        "/usr/lib/",
        "@executable_path/",
        "@loader_path/",
        "@rpath/",
    ))

def list_deps(macho: str, skip_self_id: bool) -> list[str]:
    out = subprocess.check_output(["otool", "-L", macho], text=True)
    lines = out.splitlines()[1:]
    if skip_self_id and lines:
        lines = lines[1:]
    deps = []
    for line in lines:
        s = line.strip()
        if not s:
            continue
        dep = s.split(" (", 1)[0]
        deps.append(dep)
    return deps

bundled = {}  # basename -> dst path
queue = collections.deque([(bin_path, False)])
visited = set()

while queue:
    target, is_dylib = queue.popleft()
    if target in visited:
        continue
    visited.add(target)
    for dep in list_deps(target, skip_self_id=is_dylib):
        if not is_external(dep):
            continue
        if not os.path.exists(dep):
            sys.exit(f"ERROR: Referenced non-system dylib not found: {dep} (from {target})")
        base = os.path.basename(dep)
        new_ref = f"@executable_path/../Frameworks/{base}"
        if base not in bundled:
            os.makedirs(fw_dir, exist_ok=True)
            dst = os.path.join(fw_dir, base)
            shutil.copy2(os.path.realpath(dep), dst)
            os.chmod(dst, os.stat(dst).st_mode | stat.S_IWUSR | stat.S_IXUSR)
            subprocess.check_call(["install_name_tool", "-id", new_ref, dst])
            bundled[base] = dst
            queue.append((dst, True))
            print(f"    Bundled {base} <- {dep}")
        subprocess.check_call(["install_name_tool", "-change", dep, new_ref, target])

# Sanity check: ensure zero non-system external dylibs remain
for check_target, is_dylib in [(bin_path, False)] + [(p, True) for p in bundled.values()]:
    leftovers = [d for d in list_deps(check_target, skip_self_id=is_dylib) if is_external(d)]
    if leftovers:
        sys.exit(f"ERROR: Unbundled external dylibs remain in {check_target}: {leftovers}")
PY

if [[ "$ADHOC" -eq 1 ]]; then
  echo "==> Ad-hoc signing $OUT_APP..."
  if [[ -d "$FRAMEWORKS_DIR" ]]; then
    for dylib in "$FRAMEWORKS_DIR"/*.dylib; do
      [[ -f "$dylib" ]] || continue
      codesign --force --sign - "$dylib"
    done
  fi
  codesign --force --sign - --entitlements "$ENT_PLIST" "$OUT_APP"
else
  if [[ -z "$SIGN_ID" ]]; then
    SIGN_ID="$(
      HOME="$SIGN_HOME" security find-identity -v -p codesigning \
        | awk -F'"' -v team="($TEAM_ID)" '/Developer ID Application:/ && index($2, team) > 0 {print $2; exit}'
    )"
  fi
  if [[ -z "$SIGN_ID" ]]; then
    echo "ERROR: No 'Developer ID Application' signing identity found for team $TEAM_ID in $SIGN_HOME keychain." >&2
    exit 1
  fi
  echo "==> Code signing with: $SIGN_ID (Hardened Runtime + secure timestamp)"
  if [[ -d "$FRAMEWORKS_DIR" ]]; then
    for dylib in "$FRAMEWORKS_DIR"/*.dylib; do
      [[ -f "$dylib" ]] || continue
      echo "    Signing embedded dylib: $(basename "$dylib")"
      HOME="$SIGN_HOME" codesign --force --sign "$SIGN_ID" --timestamp "$dylib"
    done
  fi
  HOME="$SIGN_HOME" codesign --force \
    --sign "$SIGN_ID" \
    --options runtime \
    --timestamp \
    --entitlements "$ENT_PLIST" \
    "$OUT_APP"
fi

echo "==> Verifying code signature..."
codesign --verify --deep --strict --verbose=2 "$OUT_APP"
codesign -dvv "$OUT_APP" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Timestamp|CodeDirectory)' || true

if [[ -n "$INSTALL_DIR" ]]; then
  DEST_APP="$INSTALL_DIR/$(basename "$OUT_APP")"
  echo "==> Installing $OUT_APP -> $DEST_APP..."
  rm -rf "$DEST_APP"
  ditto "$OUT_APP" "$DEST_APP"
  codesign --verify --deep --strict "$DEST_APP"
fi

echo "==> Done: $OUT_APP"
