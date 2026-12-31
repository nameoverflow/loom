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
LOOM_BIN=""
ADHOC=0
INSTALL_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_APP="$2"; shift 2 ;;
    --identity) SIGN_ID="$2"; shift 2 ;;
    --team) TEAM_ID="$2"; shift 2 ;;
    --loom-bin) LOOM_BIN="$2"; shift 2 ;;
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

case "$OUT_APP" in
  /*) ;;
  *) OUT_APP="$(pwd)/$OUT_APP" ;;
esac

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

rm -rf "${OUT_APP}.dSYM"
xcrun dsymutil "$BIN_PATH" -o "${OUT_APP}.dSYM" 2>/dev/null || true
RAW_BIN_BYTES="$(stat -f%z "$BIN_PATH")"
# CRITICAL: use `strip -x` (local symbols only) to preserve global `carafe_*` exports for `dlsym`
xcrun strip -x "$BIN_PATH"
STRIPPED_BIN_BYTES="$(stat -f%z "$BIN_PATH")"
echo "==> Stripped macOS Release executable: ${RAW_BIN_BYTES} -> ${STRIPPED_BIN_BYTES} bytes (dSYM at ${OUT_APP}.dSYM)"
MAC_EXPORTS="$(xcrun dyld_info -exports "$BIN_PATH" 2>/dev/null || true)"
for req_sym in _carafe_init _carafe_step_frame; do
  if ! grep -Fq "$req_sym" <<< "$MAC_EXPORTS"; then
    echo "ERROR: Required Carafe callback symbol '$req_sym' missing from macOS Mach-O export trie!" >&2
    exit 1
  fi
done

ICON_SRC="$IOS_DIR/Assets.xcassets/AppIcon.appiconset/AppIcon-Default.png"
if [[ -f "$ICON_SRC" ]]; then
  echo "==> Generating macOS AppIcon.icns into $OUT_APP/Contents/Resources/AppIcon.icns..."
  ICON_TMP="$(mktemp -d)"
  ICONSET_DIR="$ICON_TMP/AppIcon.iconset"
  MAC_MASTER="$ICON_TMP/AppIcon-macOS-1024.png"
  mkdir -p "$ICONSET_DIR" "$OUT_APP/Contents/Resources"
  # iOS AppIcon-Default.png is a full-bleed opaque 1024x1024 square. On macOS, a legacy .icns
  # referenced by CFBundleIconFile is NOT auto-masked by the OS, so mask it to the standard
  # Apple HIG 824x824 continuous-curvature squircle centered on a transparent 1024x1024 canvas
  # with a subtle drop shadow inside the 100px margin.
  swift - "$ICON_SRC" "$MAC_MASTER" <<'SWIFT'
import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
guard args.count == 3 else {
    fputs("Usage: icon_mask <src.png> <dst.png>\n", stderr)
    exit(2)
}
let srcURL = URL(fileURLWithPath: args[1])
let dstURL = URL(fileURLWithPath: args[2])

guard let srcData = try? Data(contentsOf: srcURL),
      let srcRep = NSBitmapImageRep(data: srcData),
      let srcCG = srcRep.cgImage else {
    fputs("ERROR: Failed to load icon source: \(srcURL.path)\n", stderr)
    exit(1)
}

let canvas: CGFloat = 1024.0
let iconSize: CGFloat = 824.0
let inset: CGFloat = (canvas - iconSize) / 2.0
let half: CGFloat = iconSize / 2.0
let cx: CGFloat = canvas / 2.0
let cy: CGFloat = canvas / 2.0

// Continuous-curvature squircle (superellipse n = 5.0) closely matching Apple's macOS HIG grid.
func makeSquirclePath(cx: CGFloat, cy: CGFloat, half: CGFloat, exponent n: CGFloat = 5.0, steps: Int = 512) -> CGPath {
    let path = CGMutablePath()
    let invN = 2.0 / Double(n)
    for i in 0..<steps {
        let theta = 2.0 * Double.pi * Double(i) / Double(steps)
        let cosT = cos(theta)
        let sinT = sin(theta)
        let x = cx + half * CGFloat(copysign(pow(abs(cosT), invN), cosT))
        let y = cy + half * CGFloat(copysign(pow(abs(sinT), invN), sinT))
        if i == 0 {
            path.move(to: CGPoint(x: x, y: y))
        } else {
            path.addLine(to: CGPoint(x: x, y: y))
        }
    }
    path.closeSubpath()
    return path
}

guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
      let ctx = CGContext(
          data: nil,
          width: Int(canvas),
          height: Int(canvas),
          bitsPerComponent: 8,
          bytesPerRow: 0,
          space: colorSpace,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      ) else {
    fputs("ERROR: Failed to create CGContext\n", stderr)
    exit(1)
}

ctx.clear(CGRect(x: 0, y: 0, width: canvas, height: canvas))
ctx.interpolationQuality = .high
ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)

let squircle = makeSquirclePath(cx: cx, cy: cy, half: half)

// Subtle HIG-compatible drop shadow inside the 100px margin (CG y-axis points up).
ctx.saveGState()
ctx.setShadow(
    offset: CGSize(width: 0, height: -10),
    blur: 20,
    color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.28)
)
ctx.addPath(squircle)
ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1.0))
ctx.fillPath()
ctx.restoreGState()

// Clip to squircle and draw the full-bleed source scaled to 824x824.
ctx.saveGState()
ctx.addPath(squircle)
ctx.clip()
ctx.draw(srcCG, in: CGRect(x: inset, y: inset, width: iconSize, height: iconSize))
// Faint inner hairline for crisp separation on dark Docks/wallpapers.
ctx.addPath(squircle)
ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.10))
ctx.setLineWidth(2.0)
ctx.strokePath()
ctx.restoreGState()

guard let outCG = ctx.makeImage() else {
    fputs("ERROR: Failed to render output CGImage\n", stderr)
    exit(1)
}
let outRep = NSBitmapImageRep(cgImage: outCG)
guard let pngData = outRep.representation(using: .png, properties: [:]) else {
    fputs("ERROR: Failed to encode PNG\n", stderr)
    exit(1)
}
try pngData.write(to: dstURL)
SWIFT
  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$MAC_MASTER" --out "$ICONSET_DIR/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "$sz2" "$sz2" "$MAC_MASTER" --out "$ICONSET_DIR/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET_DIR" -o "$OUT_APP/Contents/Resources/AppIcon.icns"
  rm -rf "$ICON_TMP"
fi

# Large CJK fonts download on demand into Library/Application Support/Loom/Fonts; only Source Serif 4 (~818 KB) stays bundled.
echo "==> Bundling Source Serif 4 fonts (Regular + Italic + Bold + BoldItalic) into $OUT_APP/Contents/Resources/Fonts..."
LATIN_SERIF_FONT_CACHE_DIR="$SIGN_HOME/.cache/loom/fonts/source-serif-4-4.005R"
mkdir -p "$LATIN_SERIF_FONT_CACHE_DIR" "$OUT_APP/Contents/Resources/Fonts"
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

# Distinct name (`loomd`) prevents collision with `Loom` on case-insensitive APFS
# while sharing `@loader_path/../Frameworks/` with both `Contents/MacOS/Loom`
# and installed `~/.loom/bin/loom` (with `~/.loom/Frameworks/*.dylib` on local dev builds).
BUNDLED_LOOM="$OUT_APP/Contents/MacOS/loomd"
if [[ -z "$LOOM_BIN" ]]; then
  LOOM_BIN="$ROOT/build/loom"
  echo "==> Building bundled Loom CLI/server binary (release) -> $LOOM_BIN..."
  MACOSX_DEPLOYMENT_TARGET="$MIN_OS" "$ROOT/scripts/build_cli.sh" --release --out "$LOOM_BIN"
fi
if [[ ! -f "$LOOM_BIN" ]]; then
  echo "ERROR: Bundled loom binary not found at $LOOM_BIN" >&2
  exit 1
fi
mkdir -p "$(dirname "$BUNDLED_LOOM")"
cp -f "$LOOM_BIN" "$BUNDLED_LOOM"
chmod 0755 "$BUNDLED_LOOM"
LOOM_MINOS_GOT="$(otool -l "$BUNDLED_LOOM" | awk '/cmd LC_BUILD_VERSION/,/ntools/ { if ($1 == "minos") { print $2; exit } }')"
echo "==> Bundled CLI binary: $BUNDLED_LOOM ($(stat -f%z "$BUNDLED_LOOM") bytes, minos=${LOOM_MINOS_GOT:-unknown})"
if [[ -n "$LOOM_MINOS_GOT" && "$LOOM_MINOS_GOT" != "$MIN_OS" ]]; then
  echo "ERROR: Expected bundled loom Mach-O minos=$MIN_OS; got '$LOOM_MINOS_GOT'" >&2
  exit 1
fi

echo "==> Bundling non-system dylibs into Contents/Frameworks (for Hardened Runtime Library Validation)..."
python3 - "$FRAMEWORKS_DIR" "$BIN_PATH" "$BUNDLED_LOOM" <<'PY'
import collections, os, shutil, stat, subprocess, sys

fw_dir = sys.argv[1]
executables = [p for p in sys.argv[2:] if p and os.path.exists(p)]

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
queue = collections.deque([(p, False) for p in executables])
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
        # @loader_path/../Frameworks/ is shorter than /opt/homebrew/... (fits without -headerpad)
        # and resolves identically inside Contents/MacOS/loomd and copied ~/.loom/bin/loom.
        new_ref = f"@loader_path/{base}" if is_dylib else f"@loader_path/../Frameworks/{base}"
        if base not in bundled:
            os.makedirs(fw_dir, exist_ok=True)
            dst = os.path.join(fw_dir, base)
            shutil.copy2(os.path.realpath(dep), dst)
            os.chmod(dst, os.stat(dst).st_mode | stat.S_IWUSR | stat.S_IXUSR)
            subprocess.check_call(["install_name_tool", "-id", f"@loader_path/{base}", dst])
            bundled[base] = dst
            queue.append((dst, True))
            print(f"    Bundled {base} <- {dep}")
        subprocess.check_call(["install_name_tool", "-change", dep, new_ref, target])

# Sanity check: ensure zero non-system external dylibs remain
for check_target, is_dylib in [(p, False) for p in executables] + [(p, True) for p in bundled.values()]:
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
  codesign --force --sign - --identifier dev.loomd.cli "$BUNDLED_LOOM"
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
  echo "    Signing embedded CLI binary: Contents/MacOS/loomd (dev.loomd.cli)"
  HOME="$SIGN_HOME" codesign --force \
    --sign "$SIGN_ID" \
    --identifier dev.loomd.cli \
    --options runtime \
    --timestamp \
    "$BUNDLED_LOOM"
  HOME="$SIGN_HOME" codesign --force \
    --sign "$SIGN_ID" \
    --options runtime \
    --timestamp \
    --entitlements "$ENT_PLIST" \
    "$OUT_APP"
fi

echo "==> Verifying code signature..."
codesign --verify --strict --verbose=2 "$BUNDLED_LOOM"
codesign --verify --deep --strict --verbose=2 "$OUT_APP"
codesign -dvv "$OUT_APP" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Timestamp|CodeDirectory)' || true

if [[ -n "$INSTALL_DIR" ]]; then
  APP_BASENAME="$(basename "$OUT_APP")"
  DEST_APP="$INSTALL_DIR/$APP_BASENAME"
  echo "==> Installing $OUT_APP -> $DEST_APP..."
  # Never stage a `.app.new` bundle inside $INSTALL_DIR (e.g. /Applications) — Spotlight/Raycast
  # watch /Applications via FSEvents and can index a transient `Loom.app.new` name; and never
  # `mv` onto an existing `.app` directory (POSIX `mv` nests inside the target directory).
  BACKUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/loom-install-backup.XXXXXX")"
  BACKUP_APP="$BACKUP_DIR/$APP_BASENAME"
  HAD_PREV=0
  restore_prev_app() {
    if [[ "$HAD_PREV" -eq 1 && -d "$BACKUP_APP" ]]; then
      rm -rf "$DEST_APP"
      mv "$BACKUP_APP" "$DEST_APP"
    fi
    rm -rf "$BACKUP_DIR"
  }
  trap restore_prev_app ERR
  if [[ -e "$DEST_APP" ]]; then
    mv "$DEST_APP" "$BACKUP_APP"
    HAD_PREV=1
  fi
  ditto "$OUT_APP" "$DEST_APP"
  codesign --verify --deep --strict "$DEST_APP"
  trap - ERR
  rm -rf "$BACKUP_DIR"
  LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  if [[ -x "$LSREG" ]]; then
    "$LSREG" -f "$DEST_APP" >/dev/null 2>&1 || true
  fi
fi

echo "==> Done: $OUT_APP"
