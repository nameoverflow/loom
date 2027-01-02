#!/usr/bin/env bash
# Build, App Store Distribution-sign, validate, package (.ipa), and upload Loom iOS
# (dev.loomd.app) to App Store Connect / TestFlight, optionally waiting for VALID
# processing and ensuring the Internal TestFlight beta group is configured.
#
# Usage:
#   ./scripts/upload_testflight.sh
#   ./scripts/upload_testflight.sh --skip-build
#   ./scripts/upload_testflight.sh --build 2 --version 0.1.0
#   ./scripts/upload_testflight.sh --no-upload              # only build & sign .ipa
#   ./scripts/upload_testflight.sh --validate               # run altool --validate-app before upload
#   ./scripts/upload_testflight.sh --no-wait                # don't poll ASC API after upload
#   ./scripts/upload_testflight.sh --profile /path/to.mobileprovision
#   ./scripts/upload_testflight.sh --api-key <KEY_ID> --api-issuer <UUID>
#
# Env vars:
#   ASC_API_KEY_ID, ASC_API_ISSUER_ID, LOOM_TF_TESTER_EMAIL (optional)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT/ios"
DEV_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
export DEVELOPER_DIR="$DEV_DIR"

BUNDLE_ID="${LOOM_IOS_BUNDLE_ID:-dev.loomd.app}"
TEAM_ID="${APPLE_TEAM_ID:-LBDWT733YM}"
APP_ID="${LOOM_ASC_APP_ID:-6846964359}"
SIGN_ID="${LOOM_APPSTORE_SIGN_IDENTITY:-}"
PROFILE_OVERRIDE="${LOOM_APPSTORE_PROFILE:-}"
VERSION_OVERRIDE=""
BUILD_OVERRIDE=""
OUTPUT_IPA=""
SKIP_BUILD=0
DO_VALIDATE=0
DO_UPLOAD=1
DO_WAIT=1
ENSURE_INTERNAL=1
INTERNAL_GROUP_NAME="${LOOM_TF_GROUP_NAME:-Internal}"
TESTER_EMAIL="${LOOM_TF_TESTER_EMAIL:-}"
API_KEY_ID="${ASC_API_KEY_ID:-}"
API_ISSUER_ID="${ASC_API_ISSUER_ID:-}"
WAIT_TIMEOUT_SECS="${LOOM_TF_WAIT_TIMEOUT:-1200}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --team) TEAM_ID="${2:?--team requires Team ID}"; shift 2 ;;
    --bundle-id) BUNDLE_ID="${2:?--bundle-id requires bundle ID}"; shift 2 ;;
    --app-id) APP_ID="${2:?--app-id requires App Store Connect App ID}"; shift 2 ;;
    --identity) SIGN_ID="${2:?--identity requires codesign identity}"; shift 2 ;;
    --profile) PROFILE_OVERRIDE="${2:?--profile requires .mobileprovision path}"; shift 2 ;;
    --version) VERSION_OVERRIDE="${2:?--version requires CFBundleShortVersionString}"; shift 2 ;;
    --build) BUILD_OVERRIDE="${2:?--build requires CFBundleVersion}"; shift 2 ;;
    --output|-o) OUTPUT_IPA="${2:?--output requires .ipa path}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --validate) DO_VALIDATE=1; shift ;;
    --no-upload) DO_UPLOAD=0; DO_WAIT=0; shift ;;
    --no-wait) DO_WAIT=0; shift ;;
    --no-internal) ENSURE_INTERNAL=0; shift ;;
    --tester) TESTER_EMAIL="${2:?--tester requires email}"; shift 2 ;;
    --group) INTERNAL_GROUP_NAME="${2:?--group requires beta group name}"; shift 2 ;;
    --api-key) API_KEY_ID="${2:?--api-key requires ASC API Key ID}"; shift 2 ;;
    --api-issuer) API_ISSUER_ID="${2:?--api-issuer requires ASC API Issuer ID}"; shift 2 ;;
    -h|--help)
      sed -n '2,16p' "$0"
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -n "$OUTPUT_IPA" ]]; then
  case "$OUTPUT_IPA" in
    /*) ;;
    *) OUTPUT_IPA="$(pwd)/$OUTPUT_IPA" ;;
  esac
fi

# Resolve real macOS HOME when invoked inside a Loom worker with an overridden HOME.
SIGN_HOME="$HOME"
if [[ ! -f "$SIGN_HOME/Library/Keychains/login.keychain-db" ]]; then
  REAL_HOME="$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
  if [[ -n "$REAL_HOME" && -f "$REAL_HOME/Library/Keychains/login.keychain-db" ]]; then
    SIGN_HOME="$REAL_HOME"
  fi
fi

# Auto-detect ASC API Key ID from $SIGN_HOME/.appstoreconnect/private_keys/
if [[ -z "$API_KEY_ID" ]]; then
  shopt -s nullglob
  KEY_FILES=("$SIGN_HOME"/.appstoreconnect/private_keys/AuthKey_*.p8)
  shopt -u nullglob
  if [[ "${#KEY_FILES[@]}" -eq 1 ]]; then
    base="$(basename "${KEY_FILES[0]}")"
    API_KEY_ID="${base#AuthKey_}"
    API_KEY_ID="${API_KEY_ID%.p8}"
  fi
fi
API_KEY_PATH="$SIGN_HOME/.appstoreconnect/private_keys/AuthKey_${API_KEY_ID}.p8"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/loom-ios-testflight.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

# 1. Resolve Apple Distribution signing identity matching TEAM_ID
if [[ -z "$SIGN_ID" ]]; then
  SIGN_ID="$(
    HOME="$SIGN_HOME" python3 - "$TEAM_ID" <<'PY'
import re, subprocess, sys
team_id = sys.argv[1]
valid_out = subprocess.check_output(["security", "find-identity", "-v", "-p", "codesigning"], text=True)
identities = re.findall(r'\b([0-9A-F]{40})\b\s+"([^"]+)"', valid_out)
dist_hashes = [
    h for h, name in identities
    if name.startswith("Apple Distribution:") or name.startswith("iPhone Distribution:")
]
if not dist_hashes:
    sys.exit(1)

pem_all = subprocess.check_output(["security", "find-certificate", "-a", "-Z", "-p"], text=True)
chunks = re.split(r'(?=SHA-256 hash:)', pem_all)
cert_by_sha1 = {}
for c in chunks:
    m1 = re.search(r'SHA-1 hash:\s*([0-9A-F]{40})', c)
    mp = re.search(r'(-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----)', c, re.S)
    if m1 and mp:
        cert_by_sha1[m1.group(1)] = mp.group(1)

for h in dist_hashes:
    pem = cert_by_sha1.get(h)
    if not pem:
        continue
    subj = subprocess.check_output(["openssl", "x509", "-noout", "-subject"], input=pem, text=True)
    if f"OU={team_id}" in subj or f"OU = {team_id}" in subj:
        print(h)
        sys.exit(0)

print(dist_hashes[0])
PY
  )" || {
    echo "error: no valid 'Apple Distribution' signing identity found in $SIGN_HOME keychain for team ${TEAM_ID}." >&2
    exit 1
  }
fi

SIGN_LABEL="$(HOME="$SIGN_HOME" security find-identity -v -p codesigning | grep -F "$SIGN_ID" | head -n 1 | sed 's/^[[:space:]]*//' || true)"
echo "==> Distribution Identity: ${SIGN_LABEL:-$SIGN_ID}"

# 2. Locate and validate App Store Distribution Provisioning Profile for ${TEAM_ID}.${BUNDLE_ID}
PROF_META="$TMP_DIR/appstore_profile.json"
HOME="$SIGN_HOME" python3 - "$TEAM_ID" "$SIGN_ID" "$BUNDLE_ID" "$PROFILE_OVERRIDE" "$HOME" "$SIGN_HOME" "$PROF_META" <<'PY'
import datetime, glob, hashlib, json, os, plistlib, subprocess, sys

team_id, sign_sha1, bundle_id, override_path, home1, home2, out_json = sys.argv[1:8]
sign_sha1 = sign_sha1.upper()
full_id = f"{team_id}.{bundle_id}"
now = datetime.datetime.now(datetime.timezone.utc)

def load_profile(path):
    if not path or not os.path.isfile(path):
        return None
    try:
        raw = subprocess.check_output(["security", "cms", "-D", "-i", path], stderr=subprocess.DEVNULL)
        pl = plistlib.loads(raw)
    except Exception:
        return None
    if team_id not in (pl.get("TeamIdentifier") or []):
        return None
    exp = pl.get("ExpirationDate")
    if not exp:
        return None
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=datetime.timezone.utc)
    if exp <= now:
        return None
    # Must be iOS App Store Distribution (no ProvisionedDevices, get-task-allow=false, platform includes iOS)
    if pl.get("ProvisionedDevices") or pl.get("ProvisionsAllDevices"):
        return None
    plats = pl.get("Platform") or []
    if plats and "iOS" not in plats:
        return None
    ent = pl.get("Entitlements") or {}
    if ent.get("get-task-allow", False):
        return None
    if ent.get("application-identifier") != full_id:
        return None
    cert_sha1s = {hashlib.sha1(c).hexdigest().upper() for c in (pl.get("DeveloperCertificates") or [])}
    if len(sign_sha1) == 40 and sign_sha1 not in cert_sha1s:
        return None
    return {
        "path": path,
        "uuid": pl.get("UUID", ""),
        "name": pl.get("Name", ""),
        "app_id": ent.get("application-identifier", ""),
        "expires": exp.isoformat(),
        "exp_ts": exp.timestamp(),
        "beta_reports_active": bool(ent.get("beta-reports-active", False)),
    }

if override_path:
    prof = load_profile(override_path)
    if not prof:
        raise SystemExit(
            f"error: explicit profile '{override_path}' is invalid, expired, not iOS App Store Distribution for {full_id}, "
            f"or does not include certificate {sign_sha1}."
        )
else:
    candidates = []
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
                if rp in seen:
                    continue
                seen.add(rp)
                loaded = load_profile(p)
                if loaded:
                    candidates.append(loaded)
    if not candidates:
        raise SystemExit(
            f"error: no valid iOS App Store Distribution provisioning profile found for {full_id} "
            f"(matching cert {sign_sha1}).\n"
            f"hint: generate an App Store Connect profile for {bundle_id} in Xcode or Apple Developer Portal, "
            f"or pass --profile <path>."
        )
    candidates.sort(key=lambda x: x["exp_ts"], reverse=True)
    prof = candidates[0]

with open(out_json, "w", encoding="utf-8") as f:
    json.dump(prof, f, indent=2)

print(
    f"==> App Store Profile ({bundle_id}): {prof['name']} "
    f"(UUID={prof['uuid']}, Expires={prof['expires']}, beta-reports-active={prof['beta_reports_active']})"
)
PY

PROFILE_PATH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["path"])' "$PROF_META")"
BETA_REPORTS="$(python3 -c 'import json,sys; print("true" if json.load(open(sys.argv[1]))["beta_reports_active"] else "false")' "$PROF_META")"

# 3. Determine CFBundleShortVersionString and CFBundleVersion (auto-increment against ASC if unset)
SHORT_VER="$VERSION_OVERRIDE"
if [[ -z "$SHORT_VER" ]]; then
  SHORT_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$IOS_DIR/Info.plist")"
fi
BUILD_VER="$BUILD_OVERRIDE"
if [[ -z "$BUILD_VER" ]]; then
  LOCAL_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$IOS_DIR/Info.plist")"
  if [[ -n "$API_KEY_ID" && -n "$API_ISSUER_ID" && -f "$API_KEY_PATH" ]]; then
    REQUIRE_ASC_BUILD=0
    if [[ "$DO_VALIDATE" -eq 1 || "$DO_UPLOAD" -eq 1 ]]; then
      REQUIRE_ASC_BUILD=1
    fi
    BUILD_VER="$(
      python3 - "$API_KEY_ID" "$API_ISSUER_ID" "$API_KEY_PATH" "$APP_ID" "$LOCAL_BUILD" "$REQUIRE_ASC_BUILD" <<'PY'
import base64, json, subprocess, sys, time, urllib.error, urllib.request

key_id, issuer_id, key_path, app_id, local_build, require_asc_s = sys.argv[1:7]
require_asc = require_asc_s == "1"
try:
    local_num = int(local_build)
except ValueError:
    local_num = 1

def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def der_to_raw_ecdsa(der):
    idx = 2 + (der[1] & 0x7f if der[1] & 0x80 else 0)
    r_len = der[idx + 1]
    r = der[idx + 2 : idx + 2 + r_len]
    idx = idx + 2 + r_len
    s_len = der[idx + 1]
    s = der[idx + 2 : idx + 2 + s_len]
    return r.lstrip(b"\x00").rjust(32, b"\x00") + s.lstrip(b"\x00").rjust(32, b"\x00")

last_err = None
for attempt in range(1, 4):
    try:
        now = int(time.time())
        hdr = b64u(json.dumps({"alg": "ES256", "kid": key_id, "typ": "JWT"}, separators=(",", ":")).encode())
        pld = b64u(json.dumps({"iss": issuer_id, "iat": now, "exp": now + 300, "aud": "appstoreconnect-v1"}, separators=(",", ":")).encode())
        der_sig = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", key_path], input=f"{hdr}.{pld}".encode())
        token = f"{hdr}.{pld}.{b64u(der_to_raw_ecdsa(der_sig))}"
        req = urllib.request.Request(
            f"https://api.appstoreconnect.apple.com/v1/builds?filter[app]={app_id}&sort=-uploadedDate&limit=50",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode())
        max_remote = 0
        for item in data.get("data", []):
            v = item.get("attributes", {}).get("version", "")
            if v.isdigit():
                max_remote = max(max_remote, int(v))
        next_build = max(local_num, max_remote + 1)
        print(f"==> ASC remote max build for app {app_id}: {max_remote} -> next build: {next_build}", file=sys.stderr)
        print(next_build)
        sys.exit(0)
    except Exception as exc:
        last_err = exc
        if attempt < 3:
            time.sleep(3)

if require_asc:
    raise SystemExit(f"error: failed to query App Store Connect for latest build number: {last_err}")
print(f"WARN: ASC build query failed ({last_err}); falling back to local CFBundleVersion={local_num}", file=sys.stderr)
print(local_num)
PY
    )"
  else
    BUILD_VER="$LOCAL_BUILD"
  fi
fi
echo "==> Target Version: ${SHORT_VER} (Build ${BUILD_VER})"

# 4. Build Loom.app unless --skip-build
SRC_APP="$IOS_DIR/build/Loom.app"
if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Building Loom.app release bundle..."
  MACOSX_DEPLOYMENT_TARGET=14.0 DEVELOPER_DIR="$DEV_DIR" "$ROOT/scripts/build_ios.sh" --adhoc --out "$SRC_APP"
fi

if [[ ! -d "$SRC_APP" || ! -f "$SRC_APP/Loom" ]]; then
  echo "error: built iOS bundle not found at $SRC_APP" >&2
  exit 1
fi

# 5. Stage Payload/Loom.app
STAGE_ROOT="$IOS_DIR/build/appstore-stage"
SIGNED_APP="$STAGE_ROOT/Payload/Loom.app"
rm -rf "$STAGE_ROOT"
mkdir -p "$STAGE_ROOT/Payload"
cp -R "$SRC_APP" "$SIGNED_APP"

if [[ -f "$IOS_DIR/PrivacyInfo.xcprivacy" ]]; then
  cp "$IOS_DIR/PrivacyInfo.xcprivacy" "$SIGNED_APP/PrivacyInfo.xcprivacy"
fi

for lproj in "$IOS_DIR"/*.lproj; do
  if [[ -d "$lproj" ]]; then
    cp -R "$lproj" "$SIGNED_APP/$(basename "$lproj")"
  fi
done

# Re-run actool into staged app to get clean partial-info.plist for CFBundleIcons
AC_PLIST="$TMP_DIR/assetcatalog_generated_info.plist"
echo "==> Compiling ios/Assets.xcassets via actool..."
xcrun actool "$IOS_DIR/Assets.xcassets" \
  --compile "$SIGNED_APP" \
  --platform iphoneos \
  --minimum-deployment-target 16.0 \
  --target-device iphone \
  --target-device ipad \
  --app-icon AppIcon \
  --output-partial-info-plist "$AC_PLIST" >/dev/null

# 6. Populate required App Store Info.plist metadata
# Match Xcode's own iPhoneOS.platform/Info.plist AdditionalInfo contract:
#   DTXcodeBuild = $(XCODE_PRODUCT_BUILD_VERSION) -> Contents/version.plist:ProductBuildVersion
# (Contents/Info.plist:DTXcodeBuild records the *build host* Xcode that compiled Xcode.app itself,
# which can be one build behind the GA release and get rejected by App Store Connect as beta.)
SDK_VERSION="$(xcrun --sdk iphoneos --show-sdk-version)"
SDK_BUILD="$(xcrun --sdk iphoneos --show-sdk-build-version)"
SDK_NAME="iphoneos${SDK_VERSION}"
BUILD_OS="$(sw_vers -buildVersion)"
XCODE_APP_DIR="$(cd "$DEV_DIR/.." && pwd)"
DT_XCODE="$(/usr/libexec/PlistBuddy -c 'Print :DTXcode' "$XCODE_APP_DIR/Info.plist" 2>/dev/null || echo "2600")"
DT_XCODE_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :ProductBuildVersion' "$XCODE_APP_DIR/version.plist" 2>/dev/null || true)"
if [[ -z "$DT_XCODE_BUILD" ]]; then
  DT_XCODE_BUILD="$(DEVELOPER_DIR="$DEV_DIR" xcodebuild -version 2>/dev/null | awk '/^Build version / {print $3}' || true)"
fi
if [[ -z "$DT_XCODE_BUILD" ]]; then
  DT_XCODE_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :DTXcodeBuild' "$XCODE_APP_DIR/Info.plist" 2>/dev/null || echo "$SDK_BUILD")"
fi
echo "==> Xcode metadata: DTXcode=${DT_XCODE}, DTXcodeBuild=${DT_XCODE_BUILD}, SDK=${SDK_NAME} (${SDK_BUILD}), OS=${BUILD_OS}"

python3 - "$SIGNED_APP/Info.plist" "$AC_PLIST" "$BUNDLE_ID" "$SHORT_VER" "$BUILD_VER" \
  "$SDK_VERSION" "$SDK_BUILD" "$SDK_NAME" "$DT_XCODE" "$DT_XCODE_BUILD" "$BUILD_OS" <<'PY'
import plistlib, sys

(
    app_plist_path, ac_plist_path, bundle_id, short_ver, build_ver,
    sdk_ver, sdk_build, sdk_name, dt_xcode, dt_xcode_build, build_os
) = sys.argv[1:12]

with open(ac_plist_path, "rb") as f:
    ac_info = plistlib.load(f)

with open(app_plist_path, "rb") as f:
    pl = plistlib.load(f)

pl.update({
    "BuildMachineOSBuild": build_os,
    "CFBundleIdentifier": bundle_id,
    "CFBundleShortVersionString": short_ver,
    "CFBundleVersion": build_ver,
    "CFBundleSupportedPlatforms": ["iPhoneOS"],
    "DTCompiler": "com.apple.compilers.llvm.clang.1_0",
    "DTPlatformBuild": sdk_build,
    "DTPlatformName": "iphoneos",
    "DTPlatformVersion": sdk_ver,
    "DTSDKBuild": sdk_build,
    "DTSDKName": sdk_name,
    "DTXcode": dt_xcode,
    "DTXcodeBuild": dt_xcode_build,
    "MinimumOSVersion": "16.0",
    "UIRequiredDeviceCapabilities": ["arm64"],
    "ITSAppUsesNonExemptEncryption": False,
})
for k in ("CFBundleIcons", "CFBundleIcons~ipad"):
    if k in ac_info:
        pl[k] = ac_info[k]

with open(app_plist_path, "wb") as f:
    plistlib.dump(pl, f, fmt=plistlib.FMT_XML)
PY

# Embed App Store provisioning profile
cp "$PROFILE_PATH" "$SIGNED_APP/embedded.mobileprovision"

# 7. Write Distribution entitlements & sign with Apple Distribution + timestamp
PROF_HAS_APPLE_SIGNIN="$(
  python3 - "$PROFILE_PATH" <<'PY'
import plistlib, subprocess, sys
raw = subprocess.check_output(["security", "cms", "-D", "-i", sys.argv[1]], stderr=subprocess.DEVNULL)
pl = plistlib.loads(raw)
vals = (pl.get("Entitlements") or {}).get("com.apple.developer.applesignin")
print("1" if isinstance(vals, list) and "Default" in vals else "0")
PY
)"
APPLE_SIGNIN_XML=""
if [[ "$PROF_HAS_APPLE_SIGNIN" == "1" ]]; then
  APPLE_SIGNIN_XML=$'\t<key>com.apple.developer.applesignin</key>\n\t<array>\n\t\t<string>Default</string>\n\t</array>\n'
  echo "    Sign in with Apple entitlement: enabled"
elif [[ "${ENABLE_APPLE_SIGNIN:-0}" == "1" ]]; then
  echo "ERROR: ENABLE_APPLE_SIGNIN=1, but distribution profile lacks com.apple.developer.applesignin." >&2
  echo "       Enable 'Sign in with Apple' on App ID ${BUNDLE_ID} in Apple Developer Portal and regenerate profiles." >&2
  exit 1
else
  echo "WARN: Distribution profile does not yet include com.apple.developer.applesignin; signing without it." >&2
fi

APP_ENT="$TMP_DIR/Loom.appstore.entitlements"
BETA_XML=""
if [[ "$BETA_REPORTS" == "true" ]]; then
  BETA_XML=$'\t<key>beta-reports-active</key>\n\t<true/>\n'
fi
cat > "$APP_ENT" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>application-identifier</key>
	<string>${TEAM_ID}.${BUNDLE_ID}</string>
${APPLE_SIGNIN_XML}${BETA_XML}	<key>com.apple.developer.team-identifier</key>
	<string>${TEAM_ID}</string>
	<key>get-task-allow</key>
	<false/>
	<key>keychain-access-groups</key>
	<array>
		<string>${TEAM_ID}.${BUNDLE_ID}</string>
	</array>
</dict>
</plist>
EOF

echo "==> Distribution-signing $SIGNED_APP..."
HOME="$SIGN_HOME" codesign --force --sign "$SIGN_ID" \
  --entitlements "$APP_ENT" \
  --generate-entitlement-der \
  --timestamp \
  "$SIGNED_APP"

# 8. Strict App Store pre-flight compliance checks
echo "==> Running App Store pre-flight compliance checks..."
codesign --verify --deep --strict "$SIGNED_APP"

python3 - "$SIGNED_APP" "$IOS_DIR/Assets.xcassets/AppIcon.appiconset/AppIcon-Default.png" "$TEAM_ID" "$BUNDLE_ID" "$SDK_VERSION" <<'PY'
import json, os, plistlib, re, struct, subprocess, sys

app_path, icon1024_src, team_id, bid, expected_sdk = sys.argv[1:6]

assets_car = os.path.join(app_path, "Assets.car")
assert os.path.isfile(assets_car), "Missing Assets.car in app bundle!"
with open(icon1024_src, "rb") as f:
    hdr = f.read(26)
w, h, _, ct = struct.unpack(">IIBB", hdr[16:26])
assert (w, h) == (1024, 1024) and ct == 2, f"AppIcon-Default.png must be opaque 1024x1024 RGB, got {w}x{h} ct={ct}"

asset_info = json.loads(
    subprocess.check_output(["xcrun", "--sdk", "iphoneos", "assetutil", "--info", assets_car], stderr=subprocess.DEVNULL, text=True)
)
opaque_1024 = [
    e for e in asset_info
    if isinstance(e, dict) and e.get("Name") == "AppIcon"
    and e.get("PixelWidth") == 1024 and e.get("PixelHeight") == 1024
    and e.get("Opaque") is True
]
assert opaque_1024, "Assets.car missing opaque 1024x1024 AppIcon rendition!"

with open(os.path.join(app_path, "Info.plist"), "rb") as f:
    info = plistlib.load(f)
assert info.get("CFBundleIdentifier") == bid, "CFBundleIdentifier mismatch"
assert info.get("ITSAppUsesNonExemptEncryption") is False, "ITSAppUsesNonExemptEncryption must be false"
assert info.get("MinimumOSVersion") == "16.0", "MinimumOSVersion missing"
assert info.get("CFBundleSupportedPlatforms") == ["iPhoneOS"], "CFBundleSupportedPlatforms mismatch"
assert "arm64" in (info.get("UIRequiredDeviceCapabilities") or []), "UIRequiredDeviceCapabilities missing arm64"

priv_path = os.path.join(app_path, "PrivacyInfo.xcprivacy")
assert os.path.isfile(priv_path), "Missing PrivacyInfo.xcprivacy"
for lang in ("en", "zh-Hans"):
    lp = os.path.join(app_path, f"{lang}.lproj", "InfoPlist.strings")
    assert os.path.isfile(lp), f"Missing {lang}.lproj/InfoPlist.strings"

ent_xml = subprocess.check_output(["codesign", "-d", "--entitlements", ":-", app_path], stderr=subprocess.DEVNULL)
ent = plistlib.loads(ent_xml)
expected_aid = f"{team_id}.{bid}"
assert ent.get("application-identifier") == expected_aid, "application-identifier mismatch"
assert ent.get("com.apple.developer.team-identifier") == team_id, "team-identifier mismatch"
assert ent.get("get-task-allow") is False, "get-task-allow must be false"
assert ent.get("keychain-access-groups") == [expected_aid], "keychain-access-groups mismatch"

exports_out = subprocess.check_output(["xcrun", "dyld_info", "-exports", os.path.join(app_path, "Loom")], text=True)
for req_sym in ("_carafe_init", "_carafe_step_frame", "_carafe_on_lifecycle", "_carafe_on_open_url"):
    assert req_sym in exports_out, f"Missing required dynamic export {req_sym} in Loom Mach-O (strip -x broken?)"

otool_out = subprocess.check_output(["xcrun", "otool", "-l", os.path.join(app_path, "Loom")], text=True)
m_bv = re.search(r"cmd LC_BUILD_VERSION.*?(?=Load command|\Z)", otool_out, re.S)
assert m_bv, "Missing LC_BUILD_VERSION load command in Loom Mach-O"
m_sdk = re.search(r"^\s*sdk\s+([0-9.]+)\s*$", m_bv.group(0), re.M)
assert m_sdk, "Missing sdk field in LC_BUILD_VERSION"
actual_sdk = m_sdk.group(1)
assert actual_sdk == expected_sdk, (
    f"Mach-O LC_BUILD_VERSION sdk={actual_sdk} != active iphoneos SDK {expected_sdk} "
    f"(check /Applications/Xcode.app symlink and DEVELOPER_DIR)"
)

print(f"    OK {bid} v{info['CFBundleShortVersionString']} (build {info['CFBundleVersion']}), SDK={actual_sdk}, Assets.car=OK, Privacy=OK, Entitlements=OK, Exports=OK")
PY

# 9. Package .ipa (and preserve matching dSYM bundle alongside IPA for crash symbolication)
if [[ -z "$OUTPUT_IPA" ]]; then
  OUTPUT_IPA="$IOS_DIR/build/Loom-${SHORT_VER}-build${BUILD_VER}-AppStore.ipa"
fi
mkdir -p "$(dirname "$OUTPUT_IPA")"
rm -f "$OUTPUT_IPA"
if [[ -d "${SRC_APP}.dSYM" ]]; then
  OUT_DSYM="${OUTPUT_IPA%.ipa}.app.dSYM"
  rm -rf "$OUT_DSYM"
  cp -R "${SRC_APP}.dSYM" "$OUT_DSYM"
  echo "==> Preserved dSYM bundle: $OUT_DSYM"
fi
(cd "$STAGE_ROOT" && zip -qry "$OUTPUT_IPA" Payload)
IPA_SIZE_HR="$(du -h "$OUTPUT_IPA" | awk '{print $1}')"
echo "✓ App Store Distribution IPA ready: $OUTPUT_IPA ($IPA_SIZE_HR)"

# 10. Validate and/or upload via xcrun altool
run_altool() {
  local action="$1"
  local log_file="$TMP_DIR/altool_${action}.log"
  set +e
  HOME="$SIGN_HOME" xcrun altool "--${action}" -f "$OUTPUT_IPA" -t ios \
    --apiKey "$API_KEY_ID" --apiIssuer "$API_ISSUER_ID" 2>&1 | tee "$log_file"
  local rc="${PIPESTATUS[0]}"
  set -e
  # Xcode 26 altool can exit 0 even after printing VERIFY FAILED / Validation failed (409).
  if [[ "$rc" -ne 0 ]] || grep -qE "VERIFY FAILED|UPLOAD FAILED|Validation failed|STATE_ERROR\.VALIDATION_ERROR|ERROR: \[altool\.|ERROR: \[ContentDelivery\." "$log_file"; then
    echo "error: xcrun altool --${action} failed (exit=${rc})" >&2
    exit 1
  fi
}

if [[ "$DO_VALIDATE" -eq 1 || "$DO_UPLOAD" -eq 1 ]]; then
  if [[ -z "$API_KEY_ID" || -z "$API_ISSUER_ID" || ! -f "$API_KEY_PATH" ]]; then
    echo "error: --validate / --upload requires valid ASC API Key (found key='$API_KEY_ID', path='$API_KEY_PATH', issuer='$API_ISSUER_ID')." >&2
    exit 1
  fi
  if [[ "$DO_VALIDATE" -eq 1 ]]; then
    echo "==> Validating IPA with App Store Connect (xcrun altool --validate-app)..."
    run_altool "validate-app"
    echo "✓ App Store Connect validation passed!"
  fi
  if [[ "$DO_UPLOAD" -eq 1 ]]; then
    echo "==> Uploading IPA to App Store Connect / TestFlight (xcrun altool --upload-app)..."
    run_altool "upload-app"
    echo "✓ Upload to App Store Connect / TestFlight succeeded!"
  fi
fi

# 11. Optionally wait for VALID build & ensure Internal TestFlight group + tester
if [[ "$DO_WAIT" -eq 1 ]]; then
  echo "==> Polling App Store Connect for build ${BUILD_VER} (timeout ${WAIT_TIMEOUT_SECS}s)..."
  python3 - "$API_KEY_ID" "$API_ISSUER_ID" "$API_KEY_PATH" "$APP_ID" "$BUILD_VER" \
    "$ENSURE_INTERNAL" "$INTERNAL_GROUP_NAME" "$TESTER_EMAIL" "$WAIT_TIMEOUT_SECS" <<'PY'
import base64, json, subprocess, sys, time, urllib.error, urllib.request

(
    key_id, issuer_id, key_path, app_id, build_ver,
    ensure_internal_s, group_name, tester_email, timeout_s
) = sys.argv[1:10]
ensure_internal = ensure_internal_s == "1"
timeout = int(timeout_s)

def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

def der_to_raw_ecdsa(der):
    idx = 2 + (der[1] & 0x7f if der[1] & 0x80 else 0)
    r_len = der[idx + 1]
    r = der[idx + 2 : idx + 2 + r_len]
    idx = idx + 2 + r_len
    s_len = der[idx + 1]
    s = der[idx + 2 : idx + 2 + s_len]
    return r.lstrip(b"\x00").rjust(32, b"\x00") + s.lstrip(b"\x00").rjust(32, b"\x00")

def make_token():
    now = int(time.time())
    hdr = b64u(json.dumps({"alg": "ES256", "kid": key_id, "typ": "JWT"}, separators=(",", ":")).encode())
    pld = b64u(json.dumps({"iss": issuer_id, "iat": now, "exp": now + 900, "aud": "appstoreconnect-v1"}, separators=(",", ":")).encode())
    der_sig = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", key_path], input=f"{hdr}.{pld}".encode())
    return f"{hdr}.{pld}.{b64u(der_to_raw_ecdsa(der_sig))}"

def api_req(method, path, body=None):
    token = make_token()
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"https://api.appstoreconnect.apple.com{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode()
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()

deadline = time.time() + timeout
build_obj = None
while time.time() < deadline:
    code, res = api_req("GET", f"/v1/builds?filter[app]={app_id}&filter[version]={build_ver}&limit=5")
    if code == 200 and res.get("data"):
        build_obj = res["data"][0]
        state = build_obj["attributes"].get("processingState")
        print(f"    Build {build_ver} (id={build_obj['id']}): processingState={state}", flush=True)
        if state == "VALID":
            break
        if state in ("FAILED", "INVALID"):
            raise SystemExit(f"error: App Store Connect rejected build {build_ver} (state={state})")
    else:
        print(f"    Waiting for build {build_ver} to appear in App Store Connect...", flush=True)
    time.sleep(15)

if not build_obj or build_obj["attributes"].get("processingState") != "VALID":
    raise SystemExit(f"error: timed out waiting for build {build_ver} to become VALID")

attrs = build_obj["attributes"]
build_id = build_obj["id"]
print(f"✓ Build {build_ver} is VALID (id={build_id}, usesNonExemptEncryption={attrs.get('usesNonExemptEncryption')}, exp={attrs.get('expirationDate')})")

if not ensure_internal:
    sys.exit(0)

# Ensure Internal beta group exists (isInternalGroup=true, hasAccessToAllBuilds=true)
code, groups_res = api_req("GET", f"/v1/apps/{app_id}/betaGroups?limit=50")
if code != 200:
    raise SystemExit(f"error: GET betaGroups failed ({code}): {groups_res}")

group_id = None
for g in groups_res.get("data", []):
    ga = g.get("attributes", {})
    if ga.get("isInternalGroup") and ga.get("name") == group_name:
        group_id = g["id"]
        print(f"==> Existing Internal beta group: {group_name} (id={group_id}, hasAccessToAllBuilds={ga.get('hasAccessToAllBuilds')})")
        break

if not group_id:
    code, created = api_req("POST", "/v1/betaGroups", {
        "data": {
            "type": "betaGroups",
            "attributes": {
                "name": group_name,
                "isInternalGroup": True,
                "hasAccessToAllBuilds": True,
            },
            "relationships": {
                "app": {"data": {"type": "apps", "id": app_id}}
            },
        }
    })
    if code not in (200, 201):
        raise SystemExit(f"error: POST /v1/betaGroups failed ({code}): {created}")
    group_id = created["data"]["id"]
    print(f"✓ Created Internal beta group '{group_name}' (id={group_id}, hasAccessToAllBuilds=true)")

# Ensure tester is in the Internal beta group
if tester_email:
    code, existing_testers = api_req("GET", f"/v1/betaGroups/{group_id}/betaTesters?limit=50")
    in_group = any(
        (t.get("attributes", {}).get("email") or "").lower() == tester_email.lower()
        for t in (existing_testers.get("data", []) if code == 200 else [])
    )
    if in_group:
        print(f"==> Tester {tester_email} already in '{group_name}' group")
    else:
        first_name, last_name = "Tester", "Internal"
        cu, ru = api_req("GET", "/v1/users?limit=20")
        if cu == 200:
            for u in ru.get("data", []):
                ua = u.get("attributes", {})
                if (ua.get("username") or "").lower() == tester_email.lower():
                    first_name = ua.get("firstName") or first_name
                    last_name = ua.get("lastName") or last_name
                    break
        c3, r3 = api_req("POST", "/v1/betaTesters", {
            "data": {
                "type": "betaTesters",
                "attributes": {
                    "email": tester_email,
                    "firstName": first_name,
                    "lastName": last_name,
                },
                "relationships": {
                    "betaGroups": {"data": [{"type": "betaGroups", "id": group_id}]}
                },
            }
        })
        if c3 not in (200, 201):
            raise SystemExit(f"error: POST /v1/betaTesters failed ({c3}): {r3}")
        print(f"✓ Invited tester {tester_email} to '{group_name}' group")

# Verify build beta detail state
code, detail = api_req("GET", f"/v1/builds/{build_id}/buildBetaDetail")
if code == 200:
    da = detail.get("data", {}).get("attributes", {})
    print(f"✓ TestFlight Status: internalBuildState={da.get('internalBuildState')}, autoNotifyEnabled={da.get('autoNotifyEnabled')}")
PY
fi
