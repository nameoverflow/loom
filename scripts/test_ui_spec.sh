#!/usr/bin/env bash
# Run a single UI spec file directly without compiling all 10 suites in `ui/tests/all_specs.sdr`.
# Uses a temporary symlinked manifest dir so `ui/sidra.toml` is never modified and concurrent
# workers stay completely isolated while sharing `~/.sidra/cache` CGU/package caches.
#
# Usage:
#   ./scripts/test_ui_spec.sh nodes_picker_spec
#   ./scripts/test_ui_spec.sh topics_view_spec
#   ./scripts/test_ui_spec.sh tests/tasks_execution_spec.sdr

set -euo pipefail

if [ "$#" -lt 1 ]; then
    echo "Usage: $0 <spec-name-or-path> [more-specs...]" >&2
    echo "Available UI specs:" >&2
    for f in "$(cd "$(dirname "$0")/.." && pwd)/ui/tests/"*_spec.sdr; do
        basename "$f" .sdr | sed 's/^/  /' >&2
    done
    exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UI_DIR="$REPO_ROOT/ui"
WIRE_DIR="$REPO_ROOT/wire"
PQ_KEM_DIR="$REPO_ROOT/lib/pq_kem"

SPECS=()
for raw in "$@"; do
    cand="$raw"
    cand="${cand#ui/}"
    cand="${cand#tests/}"
    cand="${cand%.sdr}"
    if [ -f "$UI_DIR/tests/${cand}.sdr" ]; then
        SPECS+=("tests/${cand}.sdr")
    elif [ -f "$UI_DIR/tests/${cand}_spec.sdr" ]; then
        SPECS+=("tests/${cand}_spec.sdr")
    else
        echo "UI spec not found: $raw (looked in $UI_DIR/tests/)" >&2
        exit 1
    fi
done

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/loom_ui_spec.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

ln -s "$UI_DIR/src" "$TMP_DIR/src"
ln -s "$UI_DIR/tests" "$TMP_DIR/tests"
if [ -f "$UI_DIR/sidra.lock" ]; then
    ln -s "$UI_DIR/sidra.lock" "$TMP_DIR/sidra.lock"
fi

{
    echo 'name = "loom_ui"'
    echo 'version = "0.1.0"'
    echo 'entry = "src/main.sdr"'
    echo 'src_dir = "src"'
    echo 'tests = ['
    for s in "${SPECS[@]}"; do
        printf '  "%s",\n' "$s"
    done
    echo ']'
    echo ''
    echo '[deps]'
    grep '^carafe ' "$UI_DIR/sidra.toml"
    grep '^carafe_ui ' "$UI_DIR/sidra.toml"
    printf 'loom_wire = { path = "%s" }\n' "$WIRE_DIR"
    printf 'pq_kem = { path = "%s" }\n' "$PQ_KEM_DIR"
    grep '^json_sdr ' "$UI_DIR/sidra.toml"
    grep '^toml_sdr ' "$UI_DIR/sidra.toml" || true
    grep '^crypto_sdr ' "$UI_DIR/sidra.toml"
    grep '^js ' "$UI_DIR/sidra.toml" || true
} > "$TMP_DIR/sidra.toml"

cd "$TMP_DIR"
exec env MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.0}" sidra test
