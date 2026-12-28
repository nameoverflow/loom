#!/usr/bin/env bash
set -euo pipefail

# One-click pure-native Loom Android ARM64 APK builder.
# Shares 100% of pure-Sidra UI/state/protocol/transport logic with `ios/src/` + `ui/src/`,
# delegates packaging/signing to Carafe's `host/android/build_apk.sh`, and enforces strict
# ELF DT_NEEDED, undefined symbol, 16KB page alignment, and apksigner verification gates.
#
# Usage:
#   android/build_apk.sh [--out-apk PATH] [--carafe-root DIR] [--net-root DIR] [--api LEVEL]

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOOM_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OUT_APK="$LOOM_ROOT/android/build/loom-android-arm64.apk"
CARAFE_ROOT="${CARAFE_ROOT:-}"
NET_SDR_ROOT="${NET_SDR_ROOT:-}"
ANDROID_API="${ANDROID_API:-28}"
ANDROID_BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-35.0.0}"
KEYSTORE="${LOOM_ANDROID_KEYSTORE:-}"

while [ $# -gt 0 ]; do
    case "$1" in
        --out-apk)     OUT_APK="$2"; shift 2 ;;
        --carafe-root) CARAFE_ROOT="$2"; shift 2 ;;
        --net-root)    NET_SDR_ROOT="$2"; shift 2 ;;
        --api)         ANDROID_API="$2"; shift 2 ;;
        --keystore)    KEYSTORE="$2"; shift 2 ;;
        *) echo "Unknown arg: $1" >&2; exit 2 ;;
    esac
done

# Resolve real user HOME when running inside an isolated worker
REAL_HOME="$HOME"
if [ ! -d "$REAL_HOME/Library/Android/sdk" ] && [ -d "/Users/$(id -un)/Library/Android/sdk" ]; then
    REAL_HOME="/Users/$(id -un)"
fi

export ANDROID_HOME="${ANDROID_HOME:-$REAL_HOME/Library/Android/sdk}"
export JAVA_HOME="${JAVA_HOME:-$REAL_HOME/Library/Android/jdk/Contents/Home}"
if [ -x "$JAVA_HOME/bin/java" ]; then
    export PATH="$JAVA_HOME/bin:$PATH"
fi
export SIDRA_ANDROID_RUNTIME="${SIDRA_ANDROID_RUNTIME:-$REAL_HOME/.sidra/lib/libsidra_runtime_android.a}"

# Locate Carafe Android host
if [ -z "$CARAFE_ROOT" ]; then
    for cand in "$LOOM_ROOT/../carafe" "$REAL_HOME/code/carafe"; do
        if [ -f "$cand/host/android/build_apk.sh" ]; then
            CARAFE_ROOT="$cand"
            break
        fi
    done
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
    NET_CAND="$(find "${SIDRA_HOME:-$HOME/.sidra}/cache/p" "$REAL_HOME/.sidra/cache/p" -maxdepth 2 -type d -name 'net-*' 2>/dev/null | while read -r d; do [ -f "$d/native/sdr_udp.c" ] && echo "$d"; done | sort | tail -n 1 || true)"
    if [ -n "$NET_CAND" ]; then
        NET_SDR_ROOT="$NET_CAND"
    fi
fi
if [ -z "$NET_SDR_ROOT" ] || [ ! -f "$NET_SDR_ROOT/native/sdr_quic.c" ]; then
    echo "ERROR: net.sdr native sources not found. Pass --net-root or set NET_SDR_ROOT." >&2
    exit 1
fi

# Ensure static OpenSSL 3.6.2 (arm64-v8a, QUIC + ML-KEM-768) is available
OPENSSL_DIR="${OPENSSL_ANDROID_DIR:-$REAL_HOME/.sidra/deps/openssl-android/arm64-v8a}"
if [ ! -f "$OPENSSL_DIR/lib/libssl.a" ] || [ ! -f "$OPENSSL_DIR/lib/libcrypto.a" ]; then
    OPENSSL_ANDROID_DIR="$OPENSSL_DIR" ANDROID_API="$ANDROID_API" \
        bash "$SCRIPT_DIR/build_openssl_android.sh"
fi

WORK_DIR="$LOOM_ROOT/android/build/work_loom_android"
mkdir -p "$(dirname "$OUT_APK")"

EXTRA_ARGS=(
    --app-dir "$LOOM_ROOT/ios"
    --out-apk "$OUT_APK"
    --lib-name "carafe_app"
    --manifest "$SCRIPT_DIR/AndroidManifest.xml"
    --res-dir "$SCRIPT_DIR/res"
    --runtime "$SIDRA_ANDROID_RUNTIME"
    --api "$ANDROID_API"
    --work-dir "$WORK_DIR"
    --extra-java-dir "$SCRIPT_DIR/java"
    --extra-c "$SCRIPT_DIR/native/loom_android_helper.c"
    --extra-c "$LOOM_ROOT/lib/private_store/native/private_store_pal.c"
    --extra-c "$NET_SDR_ROOT/native/sdr_tls.c"
    --extra-c "$NET_SDR_ROOT/native/sdr_quic.c"
    --extra-c "$NET_SDR_ROOT/native/sdr_udp.c"
    --extra-cflag "-I$OPENSSL_DIR/include"
    --extra-ldflag "$OPENSSL_DIR/lib/libssl.a"
    --extra-ldflag "$OPENSSL_DIR/lib/libcrypto.a"
    --extra-ldflag "-lz"
    --extra-export carafe_set_safe_area
    --extra-export carafe_set_keyboard_height
    --extra-export carafe_set_system_dark
    --extra-export carafe_on_lifecycle
    --extra-export carafe_on_image_request
    --extra-export carafe_on_open_url
    --extra-export carafe_on_file_picked
    --extra-export carafe_on_file_handle
    --extra-export carafe_on_biometric_auth
    --extra-export carafe_on_apple_auth
    --extra-export carafe_hmr_save
    --extra-export carafe_hmr_restore
    --extra-export carafe_hmr_dispose
)
if [ -n "$KEYSTORE" ]; then
    EXTRA_ARGS+=(--keystore "$KEYSTORE")
fi

bash "$CARAFE_ROOT/host/android/build_apk.sh" "${EXTRA_ARGS[@]}"

# Strict Loom Android Verification Gate:
# 1. Verify DT_NEEDED only references official Android NDK system libraries
# 2. Verify zero undefined Sidra/Carafe/Loom/OpenSSL symbols
# 3. Verify Android 15+ 16KB page alignment (`zipalign -c -P 16 4`)
# 4. Verify APK signature (`apksigner verify`)
ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)}"
PREBUILT="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
LLVM_READELF="$PREBUILT/bin/llvm-readelf"
LLVM_NM="$PREBUILT/bin/llvm-nm"
BT_DIR="$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS"
if [ ! -d "$BT_DIR" ]; then
    BT_DIR="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
fi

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
BAD_UNDEF="$(printf '%s\n' "$UNDEF" | grep -E '^(carafe_|__sidra_|sdr_|rc_|__sdr_|loom_|SSL_|OSSL_|EVP_|OPENSSL_|HMAC|SHA256|RAND_bytes)' || true)"
if [ -n "$BAD_UNDEF" ]; then
    echo "ERROR: Undefined symbols in $SO_PATH:" >&2
    echo "$BAD_UNDEF" >&2
    exit 1
fi

echo "[loom-android] Verifying 16KB page alignment & APK signature..."
"$BT_DIR/zipalign" -c -P 16 4 "$OUT_APK"
"$BT_DIR/apksigner" verify --print-certs "$OUT_APK" | head -n 4
echo "[loom-android] ALL GATES PASSED: $OUT_APK ($(wc -c < "$OUT_APK" | tr -d ' ') bytes)"
