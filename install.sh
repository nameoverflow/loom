#!/bin/sh
# Loom installer — https://loomd.dev/install.sh
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh
#   curl -fsSL https://loomd.dev/install.sh | sh
#   curl -fsSL https://loomd.dev/install.sh | sh -s -- --dry-run
#
# Flags:
#   --dry-run, -n          Print resolved platform, URLs, and target path without downloading
#   --dir <path>           Override install directory (same as LOOM_INSTALL_DIR)
#   --version <tag>        Override release tag or "latest" (same as LOOM_VERSION)
#   --help, -h             Show this help message
#
# Environment overrides:
#   LOOM_INSTALL_DIR       Target bin directory (default: $HOME/.local/bin)
#   LOOM_VERSION           Release tag or "latest" (default: latest)
#   LOOM_REPO              GitHub repo slug (default: nameoverflow/loom)
#   LOOM_RELEASE_BASE_URL  Override download base URL (mirrors / local testing)
set -eu

LOOM_REPO="${LOOM_REPO:-nameoverflow/loom}"
LOOM_VERSION="${LOOM_VERSION:-latest}"
LOOM_INSTALL_DIR="${LOOM_INSTALL_DIR:-${HOME}/.local/bin}"
DRY_RUN=0

say() {
    printf '%s\n' "$*"
}

err() {
    printf 'error: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Loom installer (macOS arm64, Linux x86_64 / arm64)

Usage:
  install.sh [--dry-run] [--dir <path>] [--version <tag>] [--help]

Environment variables:
  LOOM_INSTALL_DIR       Target bin directory (default: $HOME/.local/bin)
  LOOM_VERSION           Release tag or "latest" (default: latest)
  LOOM_REPO              GitHub repo slug (default: nameoverflow/loom)
  LOOM_RELEASE_BASE_URL  Override download base URL (mirrors / local testing)

Examples:
  curl -fsSL https://loomd.dev/install.sh | sh
  curl -fsSL https://loomd.dev/install.sh | sh -s -- --dry-run
  LOOM_VERSION=v0.1.0 curl -fsSL https://loomd.dev/install.sh | sh
EOF
}

parse_args() {
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --dry-run|-n)
                DRY_RUN=1
                shift
                ;;
            --dir)
                [ "$#" -ge 2 ] || err "missing value for --dir"
                LOOM_INSTALL_DIR="$2"
                shift 2
                ;;
            --dir=*)
                LOOM_INSTALL_DIR="${1#--dir=}"
                shift
                ;;
            --version)
                [ "$#" -ge 2 ] || err "missing value for --version"
                LOOM_VERSION="$2"
                shift 2
                ;;
            --version=*)
                LOOM_VERSION="${1#--version=}"
                shift
                ;;
            --help|-h)
                usage
                exit 0
                ;;
            *)
                err "unknown argument: $1 (try --help)"
                ;;
        esac
    done

    case "$LOOM_INSTALL_DIR" in
        "") err "LOOM_INSTALL_DIR must not be empty" ;;
        /) ;;
        */) LOOM_INSTALL_DIR="${LOOM_INSTALL_DIR%/}" ;;
    esac
}

need_cmd() {
    command -v "$1" >/dev/null 2>&1
}

detect_os() {
    os_raw="$(uname -s 2>/dev/null || printf 'unknown')"
    case "$os_raw" in
        Darwin) printf 'darwin' ;;
        Linux)  printf 'linux' ;;
        *)
            err "unsupported operating system: ${os_raw}. Prebuilt binaries support macOS (arm64) and Linux (x86_64, arm64). Windows desktop builds are published as Loom-windows-x86_64.exe. Build from source: https://github.com/${LOOM_REPO}/blob/main/INSTALL.md#build-from-source"
            ;;
    esac
}

detect_arch() {
    os_name="$1"
    arch_raw="$(uname -m 2>/dev/null || printf 'unknown')"
    case "$arch_raw" in
        arm64|aarch64)
            printf 'arm64'
            ;;
        x86_64|amd64)
            if [ "$os_name" = "darwin" ]; then
                # Handle Rosetta 2 shells on Apple Silicon.
                if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf '0')" = "1" ]; then
                    printf 'arm64'
                    return
                fi
                err "prebuilt macOS binaries target Apple Silicon (darwin-arm64). For Intel Macs, build from source: https://github.com/${LOOM_REPO}/blob/main/INSTALL.md#build-from-source"
            fi
            printf 'x86_64'
            ;;
        *)
            err "unsupported CPU architecture: ${arch_raw}. Supported targets: darwin-arm64, linux-x86_64, linux-arm64."
            ;;
    esac
}

download_file() {
    url="$1"
    dest="$2"
    if need_cmd curl; then
        curl -fsSL --retry 3 --connect-timeout 15 -o "$dest" "$url"
    elif need_cmd wget; then
        wget -q -T 15 -O "$dest" "$url"
    else
        err "neither curl nor wget is installed; please install curl and re-run."
    fi
}

sha256_file() {
    file="$1"
    if need_cmd sha256sum; then
        sha256sum "$file" | awk '{print $1}'
    elif need_cmd shasum; then
        shasum -a 256 "$file" | awk '{print $1}'
    elif need_cmd openssl; then
        openssl dgst -sha256 "$file" | awk '{print $NF}'
    else
        err "no SHA-256 tool found (expected sha256sum, shasum, or openssl)."
    fi
}

lookup_expected_sha256() {
    sums_file="$1"
    asset_name="$2"
    awk -v target="$asset_name" '
        {
            file = $2
            sub(/^\*/, "", file)
            if (file == target) {
                print tolower($1)
                exit 0
            }
        }
    ' "$sums_file"
}

is_in_path() {
    dir="$1"
    case ":${PATH:-}:" in
        *":${dir}:"*) return 0 ;;
        *) return 1 ;;
    esac
}

print_path_hint() {
    dir="$1"
    shell_name="$(basename "${SHELL:-sh}")"
    say ""
    say "Add ${dir} to your PATH to run 'loom' from anywhere:"
    case "$shell_name" in
        fish)
            say "  fish_add_path ${dir}"
            ;;
        zsh)
            say "  echo 'export PATH=\"${dir}:\$PATH\"' >> ~/.zshrc"
            say "  export PATH=\"${dir}:\$PATH\""
            ;;
        bash)
            say "  echo 'export PATH=\"${dir}:\$PATH\"' >> ~/.bashrc"
            say "  export PATH=\"${dir}:\$PATH\""
            ;;
        *)
            say "  export PATH=\"${dir}:\$PATH\""
            ;;
    esac
}

main() {
    parse_args "$@"

    os_name="$(detect_os)"
    arch_name="$(detect_arch "$os_name")"
    asset="loom-${os_name}-${arch_name}"

    if [ -n "${LOOM_RELEASE_BASE_URL:-}" ]; then
        base_url="${LOOM_RELEASE_BASE_URL%/}"
        version_label="${LOOM_VERSION}"
    elif [ "$LOOM_VERSION" = "latest" ]; then
        base_url="https://github.com/${LOOM_REPO}/releases/latest/download"
        version_label="latest"
    else
        case "$LOOM_VERSION" in
            v*) tag="$LOOM_VERSION" ;;
            *)  tag="v${LOOM_VERSION}" ;;
        esac
        base_url="https://github.com/${LOOM_REPO}/releases/download/${tag}"
        version_label="$tag"
    fi

    bin_url="${base_url}/${asset}"
    sums_url="${base_url}/SHA256SUMS"
    dest_bin="${LOOM_INSTALL_DIR}/loom"

    if [ "$DRY_RUN" -eq 1 ]; then
        say "Dry run — no files will be downloaded or modified."
        say "  repo:     ${LOOM_REPO}"
        say "  version:  ${version_label}"
        say "  platform: ${os_name}-${arch_name}"
        say "  asset:    ${asset}"
        say "  binary:   ${bin_url}"
        say "  checksum: ${sums_url}"
        say "  target:   ${dest_bin}"
        exit 0
    fi

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/loom-install.XXXXXX")"
    trap 'rm -rf "$tmp_dir"' EXIT HUP INT TERM

    say "Downloading ${asset} (${version_label})..."
    if ! download_file "$bin_url" "${tmp_dir}/${asset}"; then
        err "failed to download ${bin_url}. Check that release '${version_label}' exists at https://github.com/${LOOM_REPO}/releases (or build from source: https://github.com/${LOOM_REPO}/blob/main/INSTALL.md#build-from-source)"
    fi

    if ! download_file "$sums_url" "${tmp_dir}/SHA256SUMS"; then
        err "failed to download ${sums_url} for checksum verification."
    fi

    expected="$(lookup_expected_sha256 "${tmp_dir}/SHA256SUMS" "$asset")"
    if [ -z "$expected" ]; then
        err "no checksum entry for '${asset}' found in SHA256SUMS."
    fi
    case "$expected" in
        *[!0-9a-f]*)
            err "invalid SHA-256 entry for '${asset}' in SHA256SUMS."
            ;;
    esac
    if [ "${#expected}" -ne 64 ]; then
        err "unexpected SHA-256 digest length for '${asset}' in SHA256SUMS."
    fi

    actual="$(sha256_file "${tmp_dir}/${asset}" | tr '[:upper:]' '[:lower:]')"
    if [ "$actual" != "$expected" ]; then
        err "SHA-256 verification failed for ${asset} (expected ${expected}, got ${actual})."
    fi
    say "Verified SHA-256 checksum."

    mkdir -p "$LOOM_INSTALL_DIR"
    stage_bin="${LOOM_INSTALL_DIR}/.loom.tmp.$$"
    cp "${tmp_dir}/${asset}" "$stage_bin"
    chmod 755 "$stage_bin"
    mv -f "$stage_bin" "$dest_bin"

    say "Installed Loom to ${dest_bin}"

    if ! is_in_path "$LOOM_INSTALL_DIR"; then
        print_path_hint "$LOOM_INSTALL_DIR"
    fi

    say ""
    say "Next steps:"
    say "  loom init && loom serve    # detect local CLIs and start at http://127.0.0.1:7420"
    say "  loom pair                  # optional: 5-min E2EE invite for https://app.loomd.dev or iPhone"
    say "  loom service install       # optional (macOS): keep Loom running via launchd"
}

main "$@"
