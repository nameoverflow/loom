#!/usr/bin/env bash
set -euo pipefail

# Build reproducible static OpenSSL 3.6.2 (`libssl.a` + `libcrypto.a`, with QUIC + ML-KEM-768)
# for Android ARM64 (`aarch64-linux-android28`).
# Installs into `${SIDRA_HOME:-$HOME/.sidra}/deps/openssl-android/arm64-v8a`.

OPENSSL_VER="${OPENSSL_VER:-3.6.2}"
ANDROID_API="${ANDROID_API:-28}"
SIDRA_HOME="${SIDRA_HOME:-$HOME/.sidra}"
if [ ! -d "$SIDRA_HOME/deps" ] && [ -d "/Users/$(id -un)/.sidra/deps" ]; then
    SIDRA_HOME="/Users/$(id -un)/.sidra"
fi
OUT_DIR="${OPENSSL_ANDROID_DIR:-$SIDRA_HOME/deps/openssl-android/arm64-v8a}"
WORK_DIR="${OPENSSL_ANDROID_WORK:-$SIDRA_HOME/deps/openssl-android/.work-$OPENSSL_VER}"
TARBALL="${OPENSSL_TARBALL:-$SIDRA_HOME/deps/openssl-ios/.openssl-$OPENSSL_VER.tar.gz}"
JOBS="${JOBS:-$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 8)}"

if [ -f "$OUT_DIR/lib/libssl.a" ] && [ -f "$OUT_DIR/lib/libcrypto.a" ] && [ -f "$OUT_DIR/include/openssl/quic.h" ]; then
    echo "[loom-android] OpenSSL ${OPENSSL_VER} (arm64-v8a) already installed at $OUT_DIR"
    exit 0
fi

# Auto-detect ANDROID_HOME / ANDROID_NDK_HOME
if [ -z "${ANDROID_HOME:-}" ]; then
    for cand in "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" "/Users/$(id -un)/Library/Android/sdk" "$HOME/Android/Sdk"; do
        if [ -n "$cand" ] && [ -d "$cand/ndk" ]; then
            ANDROID_HOME="$cand"
            break
        fi
    done
fi
if [ -z "${ANDROID_NDK_HOME:-}" ]; then
    if [ -n "${ANDROID_NDK_ROOT:-}" ] && [ -d "$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt" ]; then
        ANDROID_NDK_HOME="$ANDROID_NDK_ROOT"
    elif [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/ndk" ]; then
        ANDROID_NDK_HOME="$(find "$ANDROID_HOME/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
    fi
fi
if [ -z "${ANDROID_NDK_HOME:-}" ] || [ ! -d "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" ]; then
    echo "ERROR: ANDROID_NDK_HOME not found" >&2
    exit 1
fi

export ANDROID_NDK_ROOT="$ANDROID_NDK_HOME"
PREBUILT="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
export PATH="$PREBUILT/bin:$PATH"

mkdir -p "$(dirname "$TARBALL")" "$(dirname "$OUT_DIR")"
if [ ! -f "$TARBALL" ]; then
    TARBALL="$SIDRA_HOME/deps/openssl-android/.openssl-$OPENSSL_VER.tar.gz"
    if [ ! -f "$TARBALL" ]; then
        mkdir -p "$(dirname "$TARBALL")"
        echo "[loom-android] Downloading OpenSSL ${OPENSSL_VER}..."
        curl -fL --retry 3 -o "$TARBALL.tmp" \
            "https://github.com/openssl/openssl/releases/download/openssl-${OPENSSL_VER}/openssl-${OPENSSL_VER}.tar.gz"
        mv "$TARBALL.tmp" "$TARBALL"
    fi
fi

rm -rf "$WORK_DIR" "$OUT_DIR"
mkdir -p "$WORK_DIR"
tar -xzf "$TARBALL" -C "$WORK_DIR" --strip-components=1

echo "[loom-android] Building static OpenSSL ${OPENSSL_VER} (android-arm64, API ${ANDROID_API})..."
(
    cd "$WORK_DIR"
    ./Configure android-arm64 \
        "-D__ANDROID_API__=${ANDROID_API}" \
        --prefix="$OUT_DIR" \
        --openssldir="$OUT_DIR/ssl" \
        no-shared \
        no-apps \
        no-docs \
        no-tests \
        no-ui-console \
        no-dso \
        no-engine \
        no-legacy \
        no-comp \
        -fPIC \
        -ffunction-sections \
        -fdata-sections
    make -j"$JOBS" build_libs
    make install_dev
)

"$PREBUILT/bin/llvm-nm" -g "$OUT_DIR/lib/libssl.a" 2>/dev/null | grep -F "T OSSL_QUIC_client_method" >/dev/null
"$PREBUILT/bin/llvm-nm" -g "$OUT_DIR/lib/libcrypto.a" 2>/dev/null | grep -F "T EVP_PKEY_encapsulate" >/dev/null
rm -rf "$WORK_DIR"
echo "[loom-android] Installed static OpenSSL ${OPENSSL_VER} (QUIC + ML-KEM-768) at $OUT_DIR"
