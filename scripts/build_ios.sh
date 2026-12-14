#!/usr/bin/env bash
# Build, compile AppIcon asset catalog, sign with paid Apple Development profile,
# and optionally install Loom.app (dev.loomd.app) on a paired iPhone.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT/ios"
OUT_APP="${OUT_APP:-$IOS_DIR/build/Loom.app}"
DEV_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
BUNDLE_ID="dev.loomd.app"
TEAM_ID="${APPLE_TEAM_ID:-LBDWT733YM}"
ALLOW_LOCAL_PROVISION="${ALLOW_LOCAL_PROVISION:-0}"
INSTALL=0
ADHOC=0
DEVICE_UDID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install) INSTALL=1; shift ;;
    --device) DEVICE_UDID="$2"; shift 2 ;;
    --out) OUT_APP="$2"; shift 2 ;;
    --team) TEAM_ID="$2"; shift 2 ;;
    --adhoc) ADHOC=1; shift ;;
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
if [[ -z "${SIDRA_HOME:-}" && ! -f "$HOME/.sidra/lib/libsidra_runtime_ios.a" && -f "$SIGN_HOME/.sidra/lib/libsidra_runtime_ios.a" ]]; then
  export SIDRA_HOME="$SIGN_HOME/.sidra"
fi

mkdir -p "$(dirname "$OUT_APP")"
rm -rf "$OUT_APP"

echo "==> Building Loom iOS binary ($BUNDLE_ID) with Sidra..."
(cd "$IOS_DIR" && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --target ios-app --release -o "$OUT_APP")

if [[ -f "$IOS_DIR/PrivacyInfo.xcprivacy" ]]; then
  cp "$IOS_DIR/PrivacyInfo.xcprivacy" "$OUT_APP/PrivacyInfo.xcprivacy"
fi

echo "==> Bundling LXGW WenKai Lite fonts (Regular + Medium) into $OUT_APP/Fonts..."
FONT_CACHE_DIR="$SIGN_HOME/.cache/loom/fonts/lxgw-wenkai-lite-v1.530"
mkdir -p "$FONT_CACHE_DIR" "$OUT_APP/Fonts"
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
  cp "$cached" "$OUT_APP/Fonts/$fname"
}
ensure_wenkai_font "LXGWWenKaiLite-Regular.ttf" "f799a538a3355877e597a0ae04050e897932c9ae7689eb9227c2953c5dd549ea"
ensure_wenkai_font "LXGWWenKaiLite-Medium.ttf"  "9282063131640c9558a102560cf6d6f8ecc4bb441e74f2bcff032ce4786238d0"

echo "==> Bundling Noto Serif SC fonts (Medium 500 + Bold 700) into $OUT_APP/Fonts..."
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
  cp "$cached" "$OUT_APP/Fonts/$fname"
}
ensure_noto_serif_font "NotoSerifSC-Medium.otf" "e4e9beb5aaeb951e101aa8f122e2a6801ea9e48ac9f9b6bdfeef2436b55bc8ee"
ensure_noto_serif_font "NotoSerifSC-Bold.otf"   "24693d48bdb9152f0a06b02af625638a1097abd6de4010ebba027f6e82710527"

echo "==> Bundling Source Serif 4 fonts (Regular + Italic + Bold + BoldItalic) into $OUT_APP/Fonts..."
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
  cp "$cached" "$OUT_APP/Fonts/$fname"
}
ensure_source_serif_font "SourceSerif4-Regular.otf" "edf160d0d584deee8a3bb2c3371b2a7624ca63580fbe02c57c1f4c91e84d8787"
ensure_source_serif_font "SourceSerif4-It.otf"      "f8062257f4693e438a8e317c9fe2b4393f0d4eed84d897edcbfd733c30a1c1a1"
ensure_source_serif_font "SourceSerif4-Bold.otf"    "f5fb9a7b1611353fdfebcf8b1e46c7d9108470f25999b841816d8b643b1856ff"
ensure_source_serif_font "SourceSerif4-BoldIt.otf"  "ebb5394e1e11e09480619c9bb10f020aded9530833edcbdb735a4702ae6fa09e"

echo "==> Compiling Assets.xcassets (Default / Dark / Tinted AppIcon)..."
PARTIAL_PLIST="$IOS_DIR/build/partial-info.plist"
DEVELOPER_DIR="$DEV_DIR" xcrun actool \
  --compile "$OUT_APP" \
  --platform iphoneos \
  --minimum-deployment-target 16.0 \
  --target-device iphone \
  --target-device ipad \
  --app-icon AppIcon \
  --output-partial-info-plist "$PARTIAL_PLIST" \
  --output-format human-readable-text \
  "$IOS_DIR/Assets.xcassets"

if [[ "$ADHOC" -eq 0 ]]; then
  # Locate a valid, unexpired provisioning profile for ${TEAM_ID}.${BUNDLE_ID}.
  # Prefers paid Apple Developer Program profiles (LocalProvision != true) and
  # rejects 7-day free personal-team profiles unless ALLOW_LOCAL_PROVISION=1.
  PROFILE_INFO="$(
    HOME="$SIGN_HOME" python3 - "$BUNDLE_ID" "$TEAM_ID" "$ALLOW_LOCAL_PROVISION" "${PROVISIONING_PROFILE:-}" "$HOME" "$SIGN_HOME" <<'PY'
import datetime, glob, hashlib, os, plistlib, subprocess, sys

bundle_id, team_id, allow_local, explicit, home1, home2 = sys.argv[1:7]
allow_local = allow_local == "1"
expected_app_id = f"{team_id}.{bundle_id}"

candidates = []
if explicit:
    candidates = [explicit]
else:
    seen = set()
    for base in (home1, home2):
        for rel in (
            "Library/Developer/Xcode/UserData/Provisioning Profiles",
            "Library/MobileDevice/Provisioning Profiles",
        ):
            d = os.path.join(base, rel)
            if not os.path.isdir(d):
                continue
            for p in sorted(glob.glob(os.path.join(d, "*.mobileprovision"))):
                rp = os.path.realpath(p)
                if rp not in seen:
                    seen.add(rp)
                    candidates.append(p)

now = datetime.datetime.now(datetime.timezone.utc)
matches = []
rejected_local = []

for path in candidates:
    if not os.path.isfile(path):
        continue
    try:
        raw = subprocess.check_output(
            ["security", "cms", "-D", "-i", path], stderr=subprocess.DEVNULL
        )
        pl = plistlib.loads(raw)
    except Exception:
        continue
    ent = pl.get("Entitlements") or {}
    # Local device builds sign with `get-task-allow=true` and install via devicectl;
    # skip App Store / TestFlight distribution profiles (`beta-reports-active` or no `get-task-allow`).
    if ent.get("beta-reports-active") or not ent.get("get-task-allow", False):
        continue
    app_id = ent.get("application-identifier", "")
    teams = pl.get("TeamIdentifier") or []
    if team_id and team_id not in teams:
        continue
    # Support exact match (TEAM.dev.loomd.app) and paid wildcard profiles (TEAM.dev.loomd.* / TEAM.*)
    if app_id == expected_app_id:
        match_rank = 0  # exact match
    elif app_id.endswith(".*") and expected_app_id.startswith(app_id[:-1]):
        match_rank = 1000 - len(app_id)  # narrower wildcard preferred over TEAM.*
    else:
        continue
    exp = pl.get("ExpirationDate")
    if isinstance(exp, datetime.datetime):
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=datetime.timezone.utc)
        if exp <= now:
            continue
    else:
        continue
    is_local = bool(pl.get("LocalProvision", False))
    if is_local and not allow_local:
        rejected_local.append((exp, path))
        continue
    cert_sha1s = [hashlib.sha1(c).hexdigest().upper() for c in (pl.get("DeveloperCertificates") or [])]
    matches.append((
        0 if not is_local else 1,
        match_rank,
        -exp.timestamp(),
        path,
        teams[0] if teams else team_id,
        exp.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "true" if is_local else "false",
        pl.get("Name", ""),
        ",".join(cert_sha1s),
    ))

if not matches:
    if rejected_local:
        sys.stderr.write(
            f"ERROR: Only 7-day LocalProvision profile(s) found for {expected_app_id}. "
            "Provision a 1-year paid profile or set ALLOW_LOCAL_PROVISION=1.\n"
        )
        sys.exit(3)
    sys.exit(4)

matches.sort()
best = matches[0]
print("\t".join(best[3:]))
PY
  )" || PROFILE_RC=$?
  PROFILE_RC="${PROFILE_RC:-0}"

  if [[ "$PROFILE_RC" -eq 0 && -n "$PROFILE_INFO" ]]; then
    IFS=$'\t' read -r PROFILE_PATH PROF_TEAM PROF_EXP PROF_LOCAL PROF_NAME PROF_CERT_SHA1S <<< "$PROFILE_INFO"
    echo "==> Embedding provisioning profile: $(basename "$PROFILE_PATH")"
    echo "    Name: $PROF_NAME"
    echo "    Team: $PROF_TEAM | Expires: $PROF_EXP | LocalProvision: $PROF_LOCAL"
    cp "$PROFILE_PATH" "$OUT_APP/embedded.mobileprovision"

    ENT_PLIST="$IOS_DIR/build/entitlements.plist"
    cat > "$ENT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>application-identifier</key>
  <string>${PROF_TEAM}.${BUNDLE_ID}</string>
  <key>com.apple.developer.team-identifier</key>
  <string>${PROF_TEAM}</string>
  <key>get-task-allow</key>
  <true/>
  <key>keychain-access-groups</key>
  <array>
    <string>${PROF_TEAM}.${BUNDLE_ID}</string>
  </array>
</dict>
</plist>
EOF

    SIGN_ID="${CODESIGN_IDENTITY:-}"
    if [[ -z "$SIGN_ID" ]]; then
      SIGN_ID="$(
        HOME="$SIGN_HOME" python3 - "$PROF_CERT_SHA1S" "$PROF_TEAM" <<'PY'
import re, subprocess, sys

prof_sha1s = set(filter(None, sys.argv[1].split(",")))
team_id = sys.argv[2]
out = subprocess.check_output(
    ["security", "find-identity", "-v", "-p", "codesigning"], text=True
)
identities = []
for line in out.splitlines():
    m = re.search(r"([0-9A-F]{40})\s+\"([^\"]+)\"", line)
    if m:
        identities.append((m.group(1).upper(), m.group(2)))

# 1. Exact SHA-1 match against profile DeveloperCertificates (prefer Apple Development)
for sha1, name in identities:
    if sha1 in prof_sha1s and "Apple Development:" in name:
        print(sha1)
        sys.exit(0)
for sha1, name in identities:
    if sha1 in prof_sha1s:
        print(sha1)
        sys.exit(0)
# 2. Fallback: Apple Development identity matching Team ID
for sha1, name in identities:
    if "Apple Development:" in name and team_id in name:
        print(sha1)
        sys.exit(0)
for sha1, name in identities:
    if "Apple Development:" in name:
        print(sha1)
        sys.exit(0)
PY
      )"
    fi
    if [[ -z "$SIGN_ID" ]]; then
      echo "ERROR: No matching Apple Development signing identity found in $SIGN_HOME keychain." >&2
      exit 1
    fi
    echo "==> Code signing with identity: $SIGN_ID"
    HOME="$SIGN_HOME" codesign --force --sign "$SIGN_ID" --entitlements "$ENT_PLIST" --generate-entitlement-der "$OUT_APP"
    codesign --verify --deep --strict --verbose=2 "$OUT_APP"
  else
    if [[ "$INSTALL" -eq 1 || "$PROFILE_RC" -eq 3 ]]; then
      echo "ERROR: No valid paid provisioning profile found for ${TEAM_ID}.${BUNDLE_ID}." >&2
      exit 1
    fi
    echo "WARN: No provisioning profile found for ${TEAM_ID}.${BUNDLE_ID}; keeping ad-hoc signature." >&2
  fi
fi

if [[ "$INSTALL" -eq 1 ]]; then
  if [[ -z "$DEVICE_UDID" ]]; then
    DEVICE_UDID="$(DEVELOPER_DIR="$DEV_DIR" xcrun devicectl list devices | awk '/physical/ && (/connected/ || /available \(paired\)/) {for (i=1;i<=NF;i++) if ($i ~ /^[0-9A-F]{8}-[0-9A-F]{16}$/) {print $i; exit}}')"
  fi
  if [[ -z "$DEVICE_UDID" ]]; then
    echo "ERROR: No connected/paired physical iOS device found." >&2
    exit 1
  fi
  echo "==> Installing $OUT_APP ($BUNDLE_ID) to device $DEVICE_UDID..."
  DEVELOPER_DIR="$DEV_DIR" xcrun devicectl device install app --device "$DEVICE_UDID" "$OUT_APP"
fi

echo "==> Done: $OUT_APP"
