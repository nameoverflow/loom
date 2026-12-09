#!/usr/bin/env bash
# Build, compile AppIcon asset catalog, sign, and optionally install Loom.app on a connected iPhone.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT/ios"
OUT_APP="${OUT_APP:-$IOS_DIR/build/Loom.app}"
DEV_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
BUNDLE_ID="com.hcyue.loom"
INSTALL=0
DEVICE_UDID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install) INSTALL=1; shift ;;
    --device) DEVICE_UDID="$2"; shift 2 ;;
    --out) OUT_APP="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$(dirname "$OUT_APP")"
rm -rf "$OUT_APP"

echo "==> Building Loom iOS binary with Sidra..."
(cd "$IOS_DIR" && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --target ios-app --release -o "$OUT_APP")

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

# Locate matching provisioning profile for com.hcyue.loom
PROFILE_PATH="${PROVISIONING_PROFILE:-}"
if [[ -z "$PROFILE_PATH" ]]; then
  for dir in \
    "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles" \
    "$HOME/Library/MobileDevice/Provisioning Profiles"; do
    [[ -d "$dir" ]] || continue
    for f in "$dir"/*.mobileprovision; do
      [[ -f "$f" ]] || continue
      if security cms -D -i "$f" 2>/dev/null | grep -q "<string>.*\\.${BUNDLE_ID}</string>"; then
        PROFILE_PATH="$f"
        break 2
      fi
    done
  done
fi

if [[ -n "$PROFILE_PATH" && -f "$PROFILE_PATH" ]]; then
  echo "==> Embedding provisioning profile: $(basename "$PROFILE_PATH")"
  cp "$PROFILE_PATH" "$OUT_APP/embedded.mobileprovision"

  ENT_PLIST="$IOS_DIR/build/entitlements.plist"
  PROF_PLIST="$IOS_DIR/build/profile.plist"
  security cms -D -i "$PROFILE_PATH" > "$PROF_PLIST" 2>/dev/null
  TEAM_ID="$(/usr/libexec/PlistBuddy -c 'Print :TeamIdentifier:0' "$PROF_PLIST")"
  cat > "$ENT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>application-identifier</key>
  <string>${TEAM_ID}.${BUNDLE_ID}</string>
  <key>com.apple.developer.team-identifier</key>
  <string>${TEAM_ID}</string>
  <key>get-task-allow</key>
  <true/>
  <key>keychain-access-groups</key>
  <array>
    <string>${TEAM_ID}.${BUNDLE_ID}</string>
  </array>
</dict>
</plist>
EOF

  SIGN_ID="${CODESIGN_IDENTITY:-}"
  if [[ -z "$SIGN_ID" ]]; then
    SIGN_ID="$(security find-identity -v -p codesigning | awk -F'"' '/Apple Development:/ {print $2; exit}')"
  fi
  if [[ -z "$SIGN_ID" ]]; then
    echo "ERROR: No Apple Development signing identity found." >&2
    exit 1
  fi
  echo "==> Code signing with: $SIGN_ID"
  codesign --force --sign "$SIGN_ID" --entitlements "$ENT_PLIST" "$OUT_APP"
  codesign --verify --deep --strict --verbose=2 "$OUT_APP"
else
  echo "WARN: No provisioning profile found for $BUNDLE_ID; keeping ad-hoc signature." >&2
fi

if [[ "$INSTALL" -eq 1 ]]; then
  if [[ -z "$DEVICE_UDID" ]]; then
    DEVICE_UDID="$(DEVELOPER_DIR="$DEV_DIR" xcrun devicectl list devices | awk '/physical/ && /connected/ {for (i=1;i<=NF;i++) if ($i ~ /^[0-9A-F]{8}-[0-9A-F]{16}$/) {print $i; exit}}')"
  fi
  if [[ -z "$DEVICE_UDID" ]]; then
    echo "ERROR: No connected physical iOS device found." >&2
    exit 1
  fi
  echo "==> Installing $OUT_APP to device $DEVICE_UDID..."
  DEVELOPER_DIR="$DEV_DIR" xcrun devicectl device install app --device "$DEVICE_UDID" "$OUT_APP"
fi

echo "==> Done: $OUT_APP"
