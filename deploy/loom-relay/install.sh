#!/usr/bin/env bash
set -euo pipefail

# One-click Linux systemd installer for pure-Sidra `loom-relay`.
# Usage:
#   sudo LOOM_RELAY_TICKET_SECRET="<32+ byte secret>" ./deploy/loom-relay/install.sh [/path/to/loom-relay]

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
  SECRET="${LOOM_RELAY_TICKET_SECRET:-$(openssl rand -hex 24)}"
  cat > /etc/loom-relay/env <<EOF
LOOM_RELAY_LISTEN=127.0.0.1:8443
LOOM_RELAY_TICKET_SECRET=${SECRET}
# Or use Ed25519 public key verification instead of shared secret:
# LOOM_RELAY_TICKET_PUBKEY=<base64url-32-byte-pubkey>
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
  echo "Generated /etc/loom-relay/env (keep LOOM_RELAY_TICKET_SECRET synchronized with cf-signal)."
fi

install -m 0644 "${SCRIPT_DIR}/loom-relay.service" /etc/systemd/system/loom-relay.service
systemctl daemon-reload
systemctl enable --now loom-relay.service
systemctl status loom-relay.service --no-pager || true
echo ""
echo "Verify health endpoint: curl -s http://127.0.0.1:8443/healthz"
