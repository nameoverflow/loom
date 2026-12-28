#!/usr/bin/env bash
set -euo pipefail

# Linux systemd installer for pure-Sidra `loom-relay`.
#
# Official cloud.loomd.dev Ed25519 ticket-only mode (DEFAULT):
#   sudo LOOM_RELAY_TICKET_PUBKEY="<base64url-32-byte-ed25519-pubkey>" \
#     ./deploy/loom-relay/install.sh [/path/to/loom-relay]
#
# Self-hosted HS256 single-owner mode (no cloud account required):
#   sudo LOOM_RELAY_TICKET_SECRET="<32+ byte secret>" \
#     ./deploy/loom-relay/install.sh [/path/to/loom-relay]
#   # or auto-generate a secret:
#   sudo LOOM_RELAY_SELF_HOSTED=1 ./deploy/loom-relay/install.sh [/path/to/loom-relay]

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BIN_SRC="${1:-${SCRIPT_DIR}/../../build/loom-relay}"

if [[ $EUID -ne 0 ]]; then
  echo "Please run as root (sudo)." >&2
  exit 1
fi

if [[ ! -x "$BIN_SRC" ]]; then
  echo "Binary not found or not executable: $BIN_SRC" >&2
  echo "Build first with: (cd relay && sidra build --release -o ../build/loom-relay)" >&2
  exit 1
fi

id -u loom-relay >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin loom-relay

install -m 0755 "$BIN_SRC" /usr/local/bin/loom-relay
install -d -m 0750 -o root -g loom-relay /etc/loom-relay
install -d -m 0750 -o loom-relay -g loom-relay /var/lib/loom-relay

if [[ ! -f /etc/loom-relay/env ]]; then
  PUBKEY="${LOOM_RELAY_TICKET_PUBKEY:-}"
  SECRET="${LOOM_RELAY_TICKET_SECRET:-}"
  SELF_HOSTED="${LOOM_RELAY_SELF_HOSTED:-0}"

  if [[ -n "$PUBKEY" ]]; then
    AUTH_BLOCK="LOOM_RELAY_TICKET_PUBKEY=${PUBKEY}
LOOM_RELAY_AUTH_ARGS=--ticket-pubkey ${PUBKEY}"
    MODE_MSG="official Ed25519 ticket-only mode (--ticket-pubkey; rejects unticketed standby/direct_dial)"
  elif [[ -n "$SECRET" || "$SELF_HOSTED" == "1" ]]; then
    if [[ -z "$SECRET" ]]; then
      SECRET="$(openssl rand -hex 24)"
    fi
    if [[ ${#SECRET} -lt 16 ]]; then
      echo "ERROR: LOOM_RELAY_TICKET_SECRET must be at least 16 bytes." >&2
      exit 1
    fi
    umask 027
    printf '%s\n' "$SECRET" > /etc/loom-relay/ticket.secret
    chown root:loom-relay /etc/loom-relay/ticket.secret
    chmod 0640 /etc/loom-relay/ticket.secret
    AUTH_BLOCK="# Self-hosted HS256 mode (single-owner, accountless):
LOOM_RELAY_AUTH_ARGS=--ticket-secret-file /etc/loom-relay/ticket.secret"
    MODE_MSG="self-hosted HS256 mode (/etc/loom-relay/ticket.secret)"
  else
    echo "ERROR: Missing ticket verifier configuration." >&2
    echo "  Official cloud.loomd.dev mode (recommended):" >&2
    echo "    sudo LOOM_RELAY_TICKET_PUBKEY=\"<base64url-32-byte-pubkey>\" $0 $BIN_SRC" >&2
    echo "  Self-hosted HS256 mode (single-owner, no cloud account):" >&2
    echo "    sudo LOOM_RELAY_TICKET_SECRET=\"<>=16 byte secret>\" $0 $BIN_SRC" >&2
    echo "    sudo LOOM_RELAY_SELF_HOSTED=1 $0 $BIN_SRC" >&2
    exit 1
  fi

  cat > /etc/loom-relay/env <<EOF
LOOM_RELAY_LISTEN=127.0.0.1:8443
${AUTH_BLOCK}
LOOM_RELAY_RATE_LIMIT_BPS=1048576
LOOM_RELAY_IDLE_TIMEOUT_SEC=300
LOOM_RELAY_MAX_FRAME_BYTES=65536
LOOM_RELAY_MONTHLY_CAP_GB=500
LOOM_RELAY_WARN_PCT=80
LOOM_RELAY_CUTOFF_PCT=95
LOOM_RELAY_METRICS_INTERVAL_SEC=60
EOF
  chown root:loom-relay /etc/loom-relay/env
  chmod 0640 /etc/loom-relay/env
  echo "Generated /etc/loom-relay/env in ${MODE_MSG}."
fi

install -m 0644 "${SCRIPT_DIR}/loom-relay.service" /etc/systemd/system/loom-relay.service
systemctl daemon-reload
systemctl enable --now loom-relay.service
systemctl status loom-relay.service --no-pager || true
echo ""
echo "Verify health endpoint: curl -s http://127.0.0.1:8443/healthz"
