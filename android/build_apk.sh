#!/usr/bin/env bash
set -euo pipefail

# One-click pure-native Loom Android ARM64 APK builder.
# Shares 100% of pure-Sidra UI/state/protocol/transport logic with `ios/src/` + `ui/src/`,
# delegates packaging/signing to Carafe's `host/android/build_apk.sh`, and enforces strict
# ELF DT_NEEDED, undefined symbol, 16KB page alignment, and apksigner verification gates.
#
# Usage:
#   android/build_apk.sh [--out-apk PATH] [--carafe-root DIR] [--net-root DIR] [--objc-root DIR]
#       [--api LEVEL] [--keystore PATH] [--key-alias ALIAS]
#       [--version-name VER] [--version-code NUM]

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOOM_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OUT_APK="$LOOM_ROOT/android/build/Loom-android-arm64.apk"
CARAFE_ROOT="${CARAFE_ROOT:-}"
NET_SDR_ROOT="${NET_SDR_ROOT:-}"
OBJC_SDR_ROOT="${OBJC_SDR_ROOT:-}"
ANDROID_API="${ANDROID_API:-28}"
ANDROID_BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-35.0.0}"
KEYSTORE="${LOOM_ANDROID_KEYSTORE:-}"
KEY_ALIAS="${LOOM_ANDROID_KEY_ALIAS:-loom-release}"
VERSION_NAME="${LOOM_ANDROID_VERSION_NAME:-}"
VERSION_CODE="${LOOM_ANDROID_VERSION_CODE:-}"

while [ $# -gt 0 ]; do
    case "$1" in
        --out-apk)      OUT_APK="$2"; shift 2 ;;
        --carafe-root)  CARAFE_ROOT="$2"; shift 2 ;;
        --net-root)     NET_SDR_ROOT="$2"; shift 2 ;;
        --objc-root)    OBJC_SDR_ROOT="$2"; shift 2 ;;
        --api)          ANDROID_API="$2"; shift 2 ;;
        --keystore)     KEYSTORE="$2"; shift 2 ;;
        --key-alias)    KEY_ALIAS="$2"; shift 2 ;;
        --version-name) VERSION_NAME="$2"; shift 2 ;;
        --version-code) VERSION_CODE="$2"; shift 2 ;;
        *) echo "Unknown arg: $1" >&2; exit 2 ;;
    esac
done

# Resolve real user HOME when running inside an isolated macOS worker
REAL_HOME="$HOME"
if [ ! -d "$REAL_HOME/Library/Android/sdk" ] && [ -d "/Users/$(id -un)/Library/Android/sdk" ]; then
    REAL_HOME="/Users/$(id -un)"
fi

if [ -z "${ANDROID_HOME:-}" ]; then
    for cand in "${ANDROID_SDK_ROOT:-}" "$REAL_HOME/Library/Android/sdk" "$REAL_HOME/Android/Sdk" "/usr/local/lib/android/sdk"; do
        if [ -n "$cand" ] && [ -d "$cand/platforms" ]; then
            ANDROID_HOME="$cand"
            break
        fi
    done
fi
export ANDROID_HOME="${ANDROID_HOME:-$REAL_HOME/Library/Android/sdk}"

if [ -z "${JAVA_HOME:-}" ] && [ -x "$REAL_HOME/Library/Android/jdk/Contents/Home/bin/java" ]; then
    export JAVA_HOME="$REAL_HOME/Library/Android/jdk/Contents/Home"
fi
if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
    export PATH="$JAVA_HOME/bin:$PATH"
fi

if [ -z "${SIDRA_ANDROID_RUNTIME:-}" ]; then
    for cand in "${SIDRA_HOME:-$HOME/.sidra}/lib/libsidra_runtime_android.a" "$REAL_HOME/.sidra/lib/libsidra_runtime_android.a"; do
        if [ -f "$cand" ]; then
            SIDRA_ANDROID_RUNTIME="$cand"
            break
        fi
    done
fi
export SIDRA_ANDROID_RUNTIME="${SIDRA_ANDROID_RUNTIME:-}"

# Helper to list unique Sidra package cache directories
sidra_pkg_dirs() {
    local d1="${SIDRA_HOME:-$HOME/.sidra}/cache/p"
    local d2="$REAL_HOME/.sidra/cache/p"
    [ -d "$d1" ] && printf '%s\n' "$d1"
    if [ "$d2" != "$d1" ] && [ -d "$d2" ]; then
        printf '%s\n' "$d2"
    fi
}

# Locate Carafe Android host
if [ -z "$CARAFE_ROOT" ]; then
    for cand in "$LOOM_ROOT/../carafe" "$REAL_HOME/code/carafe"; do
        if [ -f "$cand/host/android/build_apk.sh" ]; then
            CARAFE_ROOT="$cand"
            break
        fi
    done
fi
if [ -z "$CARAFE_ROOT" ]; then
    while IFS= read -r pdir; do
        CARAFE_CAND="$(find "$pdir" -maxdepth 1 -type d -name 'carafe-*' 2>/dev/null | while read -r d; do [ -f "$d/host/android/build_apk.sh" ] && echo "$d"; done | sort | tail -n 1 || true)"
        if [ -n "$CARAFE_CAND" ]; then
            CARAFE_ROOT="$CARAFE_CAND"
            break
        fi
    done < <(sidra_pkg_dirs)
fi
if [ -z "$CARAFE_ROOT" ] || [ ! -f "$CARAFE_ROOT/host/android/build_apk.sh" ]; then
    echo "ERROR: Carafe Android host not found. Pass --carafe-root or set CARAFE_ROOT." >&2
    exit 1
fi

# Locate net.sdr native C sources (`sdr_tls.c`, `sdr_quic.c`, `sdr_udp.c`)
if [ -z "$NET_SDR_ROOT" ]; then
    for cand in "$LOOM_ROOT/../net.sdr" "$REAL_HOME/code/net.sdr"; do
        if [ -f "$cand/native/sdr_quic.c" ] && [ -f "$cand/native/sdr_udp.c" ]; then
            NET_SDR_ROOT="$cand"
            break
        fi
    done
fi
if [ -z "$NET_SDR_ROOT" ]; then
    while IFS= read -r pdir; do
        NET_CAND="$(find "$pdir" -maxdepth 1 -type d -name 'net-*' 2>/dev/null | while read -r d; do [ -f "$d/native/sdr_quic.c" ] && [ -f "$d/native/sdr_udp.c" ] && echo "$d"; done | sort | tail -n 1 || true)"
        if [ -n "$NET_CAND" ]; then
            NET_SDR_ROOT="$NET_CAND"
            break
        fi
    done < <(sidra_pkg_dirs)
fi
if [ -z "$NET_SDR_ROOT" ] || [ ! -f "$NET_SDR_ROOT/native/sdr_quic.c" ]; then
    echo "ERROR: net.sdr native sources not found. Pass --net-root or set NET_SDR_ROOT." >&2
    exit 1
fi

# Locate objc.sdr native C stubs (`native/sdr_objc.c` provides non-Apple linker stubs for ios/src/native_apple)
if [ -z "$OBJC_SDR_ROOT" ]; then
    for cand in "$LOOM_ROOT/../objc.sdr" "$REAL_HOME/code/objc.sdr"; do
        if [ -f "$cand/native/sdr_objc.c" ] && grep -q 'objc_msgSend' "$cand/native/sdr_objc.c"; then
            OBJC_SDR_ROOT="$cand"
            break
        fi
    done
fi
if [ -z "$OBJC_SDR_ROOT" ]; then
    while IFS= read -r pdir; do
        OBJC_CAND="$(find "$pdir" -maxdepth 1 -type d -name 'objc-*' 2>/dev/null | while read -r d; do [ -f "$d/native/sdr_objc.c" ] && grep -q 'objc_msgSend' "$d/native/sdr_objc.c" && echo "$d"; done | sort | tail -n 1 || true)"
        if [ -n "$OBJC_CAND" ]; then
            OBJC_SDR_ROOT="$OBJC_CAND"
            break
        fi
    done < <(sidra_pkg_dirs)
fi
if [ -z "$OBJC_SDR_ROOT" ] || [ ! -f "$OBJC_SDR_ROOT/native/sdr_objc.c" ]; then
    echo "ERROR: objc.sdr native stubs (native/sdr_objc.c) not found. Pass --objc-root or set OBJC_SDR_ROOT." >&2
    exit 1
fi

# Ensure static OpenSSL 3.6.2 (arm64-v8a, QUIC + ML-KEM-768) is available
OPENSSL_DIR="${OPENSSL_ANDROID_DIR:-$REAL_HOME/.sidra/deps/openssl-android/arm64-v8a}"
if [ ! -f "$OPENSSL_DIR/lib/libssl.a" ] || [ ! -f "$OPENSSL_DIR/lib/libcrypto.a" ]; then
    OPENSSL_ANDROID_DIR="$OPENSSL_DIR" ANDROID_API="$ANDROID_API" \
        bash "$SCRIPT_DIR/build_openssl_android.sh"
fi

WORK_DIR="$LOOM_ROOT/android/build/work_loom_android"
TMP_STAGE="$(mktemp -d)"
trap 'rm -rf "$TMP_STAGE"' EXIT
mkdir -p "$(dirname "$OUT_APK")"

MANIFEST_PATH="$SCRIPT_DIR/AndroidManifest.xml"
if [ -n "$VERSION_NAME" ] || [ -n "$VERSION_CODE" ]; then
    MANIFEST_PATH="$TMP_STAGE/AndroidManifest.xml"
    cp "$SCRIPT_DIR/AndroidManifest.xml" "$MANIFEST_PATH"
    if [ -n "$VERSION_CODE" ]; then
        sed -i.bak "s/android:versionCode=\"[^\"]*\"/android:versionCode=\"${VERSION_CODE}\"/" "$MANIFEST_PATH"
        rm -f "$MANIFEST_PATH.bak"
    fi
    if [ -n "$VERSION_NAME" ]; then
        sed -i.bak "s/android:versionName=\"[^\"]*\"/android:versionName=\"${VERSION_NAME}\"/" "$MANIFEST_PATH"
        rm -f "$MANIFEST_PATH.bak"
    fi
fi

# Validate release keystore credentials up front if a custom keystore is supplied
USE_RELEASE_SIGNING=0
if [ -n "$KEYSTORE" ]; then
    if [ ! -f "$KEYSTORE" ]; then
        echo "ERROR: Keystore not found at $KEYSTORE" >&2
        exit 1
    fi
    if [ -z "${LOOM_ANDROID_KEYSTORE_PASSWORD:-}" ]; then
        echo "ERROR: LOOM_ANDROID_KEYSTORE_PASSWORD must be set when signing with --keystore / LOOM_ANDROID_KEYSTORE" >&2
        exit 1
    fi
    export LOOM_ANDROID_KEYSTORE_PASSWORD
    export LOOM_ANDROID_KEY_PASSWORD="${LOOM_ANDROID_KEY_PASSWORD:-$LOOM_ANDROID_KEYSTORE_PASSWORD}"
    USE_RELEASE_SIGNING=1
fi

EXTRA_ARGS=(
    --app-dir "$LOOM_ROOT/ios"
    --out-apk "$OUT_APK"
    --lib-name "carafe_app"
    --manifest "$MANIFEST_PATH"
    --res-dir "$SCRIPT_DIR/res"
    --api "$ANDROID_API"
    --work-dir "$WORK_DIR"
    --extra-java-dir "$SCRIPT_DIR/java"
    --extra-c "$SCRIPT_DIR/native/loom_android_helper.c"
    --extra-c "$LOOM_ROOT/lib/private_store/native/private_store_pal.c"
    --extra-c "$NET_SDR_ROOT/native/sdr_tls.c"
    --extra-c "$NET_SDR_ROOT/native/sdr_quic.c"
    --extra-c "$NET_SDR_ROOT/native/sdr_udp.c"
    --extra-c "$OBJC_SDR_ROOT/native/sdr_objc.c"
    --extra-cflag "-I$OPENSSL_DIR/include"
    --extra-ldflag "$OPENSSL_DIR/lib/libssl.a"
    --extra-ldflag "$OPENSSL_DIR/lib/libcrypto.a"
    --extra-ldflag "-lz"
    --extra-export carafe_set_safe_area
    --extra-export carafe_set_keyboard_height
    --extra-export carafe_set_system_dark
    --extra-export carafe_set_reduced_motion
    --extra-export carafe_set_system_locale
    --extra-export carafe_back_action
    --extra-export carafe_on_lifecycle
    --extra-export carafe_on_image_request
    --extra-export carafe_on_open_url
    --extra-export carafe_on_file_picked
    --extra-export carafe_on_file_handle
    --extra-export carafe_file_paste_info
    --extra-export carafe_on_file_pasted
    --extra-export carafe_on_biometric_auth
    --extra-export carafe_on_apple_auth
    --extra-export carafe_on_preview_status
    --extra-export carafe_hmr_save
    --extra-export carafe_hmr_restore
    --extra-export carafe_hmr_dispose
    --extra-export carafe_invalidate_gpu_state
)
if [ -n "$SIDRA_ANDROID_RUNTIME" ]; then
    EXTRA_ARGS+=(--runtime "$SIDRA_ANDROID_RUNTIME")
fi
if [ "$USE_RELEASE_SIGNING" -eq 1 ]; then
    # Carafe's host script hardcodes pass:android when signing; hand it a throwaway debug
    # keystore so it produces $WORK_DIR/aligned.apk, then re-sign cleanly with our release key.
    EXTRA_ARGS+=(--keystore "$TMP_STAGE/temp_debug.keystore")
fi

bash "$CARAFE_ROOT/host/android/build_apk.sh" "${EXTRA_ARGS[@]}"

BT_DIR="$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS"
if [ ! -d "$BT_DIR" ]; then
    BT_DIR="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
fi

if [ "$USE_RELEASE_SIGNING" -eq 1 ]; then
    echo "[loom-android] Signing release APK with keystore $KEYSTORE (alias: $KEY_ALIAS)..."
    rm -f "$OUT_APK" "${OUT_APK}.idsig"
    "$BT_DIR/apksigner" sign \
        --ks "$KEYSTORE" \
        --ks-key-alias "$KEY_ALIAS" \
        --ks-pass "env:LOOM_ANDROID_KEYSTORE_PASSWORD" \
        --key-pass "env:LOOM_ANDROID_KEY_PASSWORD" \
        --out "$OUT_APK" \
        "$WORK_DIR/aligned.apk"
    rm -f "${OUT_APK}.idsig"
fi

# Strict Loom Android Verification Gate:
# 1. Verify DT_NEEDED only references official Android NDK system libraries
# 2. Verify zero undefined Sidra/Carafe/Loom/ObjC/OpenSSL symbols
# 3. Verify required loom_* dynamic helper symbols are exported
# 4. Verify Android 15+ 16KB page alignment (`zipalign -c -P 16 4`)
# 5. Verify APK signature (`apksigner verify`) & manifest badging (`aapt2 dump badging`)
ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)}"
PREBUILT="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
LLVM_READELF="$PREBUILT/bin/llvm-readelf"
LLVM_NM="$PREBUILT/bin/llvm-nm"

SO_PATH="$WORK_DIR/apk/lib/arm64-v8a/libcarafe_app.so"
echo "[loom-android] Auditing DT_NEEDED in $SO_PATH..."
NEEDED="$("$LLVM_READELF" -d "$SO_PATH" | awk '/\(NEEDED\)/ { gsub(/[\[\]]/, "", $NF); print $NF }')"
echo "$NEEDED" | sed 's/^/  NEEDED: /'
BAD_NEEDED="$(printf '%s\n' "$NEEDED" | grep -Ev '^(libEGL\.so|libGLESv3\.so|libandroid\.so|libjnigraphics\.so|liblog\.so|libm\.so|libdl\.so|libz\.so|libc\.so)$' || true)"
if [ -n "$BAD_NEEDED" ]; then
    echo "ERROR: Non-NDK dynamic library dependency detected in $SO_PATH:" >&2
    echo "$BAD_NEEDED" >&2
    exit 1
fi

UNDEF="$("$LLVM_NM" -D --undefined-only "$SO_PATH" | awk '{print $NF}')"
BAD_UNDEF="$(printf '%s\n' "$UNDEF" | grep -E '^(carafe_|__sidra_|sdr_|rc_|__sdr_|loom_|objc_|sel_registerName|class_addMethod|SSL_|OSSL_|EVP_|OPENSSL_|HMAC|SHA256|RAND_bytes)' || true)"
if [ -n "$BAD_UNDEF" ]; then
    echo "ERROR: Undefined symbols in $SO_PATH:" >&2
    echo "$BAD_UNDEF" >&2
    exit 1
fi

DEFINED="$("$LLVM_NM" -D --defined-only "$SO_PATH" | awk '{print $NF}' | sed 's/@.*$//')"
for req in \
    loom_android_free \
    loom_android_pref_set loom_android_pref_get loom_android_system_lang loom_android_tz_offset_min \
    loom_android_secret_save loom_android_secret_read loom_android_secret_delete \
    loom_android_open_oauth_url \
    loom_android_play_video loom_android_share_file loom_android_save_image_to_photos loom_android_copy_image_to_pasteboard \
    loom_android_net_start loom_android_net_refresh loom_android_net_stop loom_android_net_snapshot loom_android_net_wait \
    carafe_invalidate_gpu_state carafe_set_system_locale carafe_back_action \
    carafe_file_paste_info carafe_on_file_pasted carafe_on_file_handle \
    carafe_android_jvm carafe_android_files_dir carafe_android_cache_dir \
    carafe_android_register_font_file carafe_android_unregister_font_file; do
    case $'\n'"$DEFINED"$'\n' in
        *$'\n'"$req"$'\n'*) ;;
        *)
            echo "ERROR: Missing expected dynamic helper export '$req' in $SO_PATH" >&2
            exit 1
            ;;
    esac
done

FORBIDDEN_LEGACY="$(printf '%s\n' "$DEFINED" | grep -E '^(loom_ios_|loom_apple_|loom_win_|loom_relay_ws_|loom_rendezvous_|loom_mdns_browser_|loom_zlib_|loom_device_|loom_scan_invite|loom_is_desktop)' || true)"
if [ -n "$FORBIDDEN_LEGACY" ]; then
    echo "ERROR: Forbidden legacy weak-symbol C helper exports found in $SO_PATH:" >&2
    echo "$FORBIDDEN_LEGACY" >&2
    exit 1
fi

echo "[loom-android] Verifying 16KB page alignment, APK signature & manifest badging..."
"$BT_DIR/zipalign" -c -P 16 4 "$OUT_APK"
CERT_INFO="$("$BT_DIR/apksigner" verify --verbose --print-certs "$OUT_APK")"
printf '%s\n' "$CERT_INFO" | grep -E 'Verifies|Verified using|Signer #1 certificate (DN|SHA-256)'
BADGING="$("$BT_DIR/aapt2" dump badging "$OUT_APK")"
printf '%s\n' "$BADGING" | grep -E '^(package:|sdkVersion:|targetSdkVersion:|application-label:|native-code:)'
echo "[loom-android] ALL GATES PASSED: $OUT_APK ($(wc -c < "$OUT_APK" | tr -d ' ') bytes)"
