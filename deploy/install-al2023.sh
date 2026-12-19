#!/usr/bin/env bash
set -euo pipefail

# Idempotent bring-up for Perqz Cloud deployment agent on Amazon Linux 2023 (x86_64 / ARM64).
# Usage:
#   sudo bash cloud-agent/deploy/install-al2023.sh --api-url https://brand.perqz.in --server-id <ID> --token <TOKEN>
#   # or pre-populate /etc/perqz-cloud/agent.env and run: sudo bash cloud-agent/deploy/install-al2023.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALL_DIR="${PERQZ_AGENT_INSTALL_DIR:-/opt/perqz-cloud-agent}"
ENV_DIR="/etc/perqz-cloud"
ENV_FILE="${ENV_DIR}/agent.env"
SERVICE_NAME="perqz-cloud-agent"
SYSTEMD_UNIT="/etc/systemd/system/${SERVICE_NAME}.service"

TOKEN="${PERQZ_CLOUD_AGENT_TOKEN:-}"
API_URL="${PERQZ_CLOUD_API_URL:-}"
SERVER_ID="${PERQZ_CLOUD_SERVER_ID:-}"
TARGET_HOST="${PERQZ_CLOUD_TARGET_HOST:-127.0.0.1}"
PROXY_DIR="${PERQZ_CLOUD_PROXY_DIR:-/etc/caddy/sites}"

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --api-url) API_URL="${2:-}"; shift 2 ;;
    --server-id) SERVER_ID="${2:-}"; shift 2 ;;
    --target-host) TARGET_HOST="${2:-}"; shift 2 ;;
    --proxy-dir) PROXY_DIR="${2:-}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

# 1. Base packages + Docker + Node.js >= 20 + unzip/tar (AL2023 uses dnf, no ufw)
# NB: do NOT install `curl` on AL2023 -- it conflicts with the preinstalled curl-minimal
# (which already provides the curl binary). Installing it aborts the whole script.
dnf install -y -q git tar unzip ca-certificates >/dev/null
if ! command -v docker >/dev/null 2>&1; then
  echo "[al2023] Installing Docker..."
  dnf install -y -q docker
fi
systemctl enable --now docker

if ! command -v node >/dev/null 2>&1 || [ "$(node -p "process.versions.node.split('.')[0]")" -lt 20 ]; then
  echo "[al2023] Installing Node.js 20..."
  dnf install -y -q nodejs20 || (curl -fsSL https://rpm.nodesource.com/setup_20.x | bash - && dnf install -y -q nodejs)
fi

if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=128M count=16 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  echo '/swapfile swap swap defaults 0 0' >> /etc/fstab
fi

if ! command -v nixpacks >/dev/null 2>&1; then
  echo "[al2023] Installing Nixpacks..."
  curl -sSL https://nixpacks.com/install.sh | bash
fi

# 2. Native Caddy (via COPR or official GitHub release fallback) + /etc/caddy/sites
if ! command -v caddy >/dev/null 2>&1; then
  echo "[al2023] Installing native Caddy..."
  if dnf install -y -q 'dnf-command(copr)' && dnf copr enable -y @caddy/caddy epel-9-"$(uname -m)" && dnf install -y -q caddy; then
    true
  else
    ARCH="$(uname -m)"
    case "${ARCH}" in
      x86_64) CADDY_ARCH="amd64" ;;
      aarch64) CADDY_ARCH="arm64" ;;
      *) echo "Unsupported arch: ${ARCH}" >&2; exit 1 ;;
    esac
    CADDY_VER="2.9.1"
    curl -fsSL "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VER}/caddy_${CADDY_VER}_linux_${CADDY_ARCH}.tar.gz" -o /tmp/caddy.tgz
    tar -xzf /tmp/caddy.tgz -C /usr/local/bin caddy
    chmod 0755 /usr/local/bin/caddy
    rm -f /tmp/caddy.tgz
    id -u caddy >/dev/null 2>&1 || useradd --system --home /var/lib/caddy --create-home --shell /sbin/nologin caddy
  fi
fi

mkdir -p "${PROXY_DIR}" /etc/caddy /var/lib/perqz-cloud/apps
if [ ! -f /etc/caddy/Caddyfile ]; then
  # Per-app named sites (written by the agent to ${PROXY_DIR}) auto-manage their own
  # Let's Encrypt certs. No global on_demand_tls block: modern Caddy removed its
  # interval/burst form and requires an `ask` endpoint, which stock installs lack.
  cat > /etc/caddy/Caddyfile <<EOF
import ${PROXY_DIR}/*.caddy
EOF
elif ! grep -q "import ${PROXY_DIR}/\*.caddy" /etc/caddy/Caddyfile; then
  printf '\nimport %s/*.caddy\n' "${PROXY_DIR}" >> /etc/caddy/Caddyfile
fi

if [ ! -f /etc/systemd/system/caddy.service ] && [ ! -f /usr/lib/systemd/system/caddy.service ]; then
  CADDY_BIN="$(command -v caddy)"
  cat > /etc/systemd/system/caddy.service <<EOF
[Unit]
Description=Caddy web server
After=network.target network-online.target
Wants=network-online.target

[Service]
Type=notify
ExecStart=${CADDY_BIN} run --environ --config /etc/caddy/Caddyfile
ExecReload=${CADDY_BIN} reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF
fi
systemctl daemon-reload
systemctl enable --now caddy

# 3. Sync & build cloud-agent
mkdir -p "${INSTALL_DIR}" "${ENV_DIR}"
cp -r "${AGENT_DIR}/." "${INSTALL_DIR}/"
pushd "${INSTALL_DIR}" >/dev/null
npm ci --omit=dev 2>/dev/null || npm install --omit=dev
npx tsc -p tsconfig.json || true
popd >/dev/null

# 4. Write /etc/perqz-cloud/agent.env idempotently (mode 0600)
if [ ! -f "${ENV_FILE}" ]; then
  touch "${ENV_FILE}"
fi
chmod 0600 "${ENV_FILE}"

upsert_env() {
  local key="$1" val="$2" file="$3"
  [ -z "${val}" ] && return 0
  if grep -q "^${key}=" "${file}" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "${file}"
  else
    printf '%s=%s\n' "${key}" "${val}" >> "${file}"
  fi
}

upsert_env "PERQZ_CLOUD_API_URL" "${API_URL}" "${ENV_FILE}"
upsert_env "PERQZ_CLOUD_AGENT_TOKEN" "${TOKEN}" "${ENV_FILE}"
upsert_env "PERQZ_CLOUD_SERVER_ID" "${SERVER_ID}" "${ENV_FILE}"
upsert_env "PERQZ_CLOUD_TARGET_HOST" "${TARGET_HOST}" "${ENV_FILE}"
upsert_env "PERQZ_CLOUD_PROXY_DIR" "${PROXY_DIR}" "${ENV_FILE}"
upsert_env "CLOUD_AGENT_ON_DEMAND_TLS" "0" "${ENV_FILE}"

# 5. Install & start systemd unit reading /etc/perqz-cloud/agent.env
cat > "${SYSTEMD_UNIT}" <<EOF
[Unit]
Description=Perqz Cloud Deployment Agent
After=network-online.target docker.service caddy.service
Wants=network-online.target docker.service caddy.service

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=$(command -v node) ${INSTALL_DIR}/dist/src/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"
echo "[al2023] Installed and started ${SERVICE_NAME} (proxyDir=${PROXY_DIR}, targetHost=${TARGET_HOST})."
