#!/usr/bin/env bash
set -euo pipefail

# Idempotent one-shot provisioner & installer for the Perqz Cloud deployment agent on Ubuntu/Debian.
# Usage:
#   sudo bash deploy/install.sh --token <AGENT_TOKEN> --api-url <URL> --server-id <SERVER_ID>
#   # or via env: PERQZ_CLOUD_AGENT_TOKEN=... PERQZ_CLOUD_API_URL=... PERQZ_CLOUD_SERVER_ID=... sudo -E bash deploy/install.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALL_DIR="${PERQZ_AGENT_INSTALL_DIR:-/opt/perqz-cloud-agent}"
SERVICE_NAME="perqz-cloud-agent"
SYSTEMD_UNIT="/etc/systemd/system/${SERVICE_NAME}.service"

TOKEN="${PERQZ_CLOUD_AGENT_TOKEN:-}"
API_URL="${PERQZ_CLOUD_API_URL:-}"
SERVER_ID="${PERQZ_CLOUD_SERVER_ID:-}"
SSH_KEY_PATH="${PERQZ_CLOUD_SSH_KEY_PATH:-/root/.ssh/perqz_cloud_ed25519}"

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --api-url) API_URL="${2:-}"; shift 2 ;;
    --server-id) SERVER_ID="${2:-}"; shift 2 ;;
    --ssh-key) SSH_KEY_PATH="${2:-}"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

# 1. Bare Ubuntu host dependencies: git, curl, docker, caddy, node >= 20
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    echo "[install] Installing base packages (git, curl, ca-certificates, gnupg)..."
    apt-get update -qq
    apt-get install -y -qq git curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https
  fi

  if ! command -v docker >/dev/null 2>&1; then
    echo "[install] Installing Docker..."
    apt-get update -qq
    apt-get install -y -qq docker.io
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker >/dev/null 2>&1 || true
  fi

  if ! command -v caddy >/dev/null 2>&1; then
    echo "[install] Installing Caddy..."
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt-get update -qq
    apt-get install -y -qq caddy
  fi
  mkdir -p /etc/caddy/sites
  if [ -f /etc/caddy/Caddyfile ]; then
    if ! grep -q 'on_demand_tls' /etc/caddy/Caddyfile; then
      TMP_CADDY="$(mktemp)"
      printf '{\n  on_demand_tls {\n    interval 2m\n    burst 5\n  }\n}\n\n' > "${TMP_CADDY}"
      cat /etc/caddy/Caddyfile >> "${TMP_CADDY}"
      mv "${TMP_CADDY}" /etc/caddy/Caddyfile
    fi
    if ! grep -q '/etc/caddy/sites/\*.caddy' /etc/caddy/Caddyfile; then
      printf '\nimport /etc/caddy/sites/*.caddy\n' >> /etc/caddy/Caddyfile
    fi
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow 80/tcp >/dev/null 2>&1 || true
    ufw allow 443/tcp >/dev/null 2>&1 || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now caddy >/dev/null 2>&1 || true
  fi

  NEED_NODE=0
  if ! command -v node >/dev/null 2>&1; then
    NEED_NODE=1
  elif [ "$(node -p "process.versions.node.split('.')[0]")" -lt 20 ]; then
    NEED_NODE=1
  fi
  if [ "${NEED_NODE}" -eq 1 ]; then
    echo "[install] Installing Node.js 20..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y -qq nodejs
  fi
fi

if ! command -v node >/dev/null 2>&1 || [ "$(node -p "process.versions.node.split('.')[0]")" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required." >&2
  exit 1
fi

# 2. Create or update .env idempotently without clobbering existing install config
ENV_FILE="${AGENT_DIR}/.env"
if [ ! -f "${ENV_FILE}" ] && [ -f "${INSTALL_DIR}/.env" ]; then
  echo "[install] Preserving existing ${INSTALL_DIR}/.env..."
  cp "${INSTALL_DIR}/.env" "${ENV_FILE}"
elif [ ! -f "${ENV_FILE}" ] && [ -f "${AGENT_DIR}/.env.example" ]; then
  cp "${AGENT_DIR}/.env.example" "${ENV_FILE}"
fi

upsert_env() {
  local key="$1" val="$2" file="$3"
  [ -z "${val}" ] && return 0
  if grep -q "^${key}=" "${file}" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "${file}"
  else
    printf '%s=%s\n' "${key}" "${val}" >> "${file}"
  fi
}

if [ -f "${ENV_FILE}" ]; then
  upsert_env "PERQZ_CLOUD_API_URL" "${API_URL}" "${ENV_FILE}"
  upsert_env "PERQZ_CLOUD_AGENT_TOKEN" "${TOKEN}" "${ENV_FILE}"
  upsert_env "PERQZ_CLOUD_SERVER_ID" "${SERVER_ID}" "${ENV_FILE}"
  upsert_env "PERQZ_CLOUD_SSH_KEY_PATH" "${SSH_KEY_PATH}" "${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
else
  echo "Error: ${ENV_FILE} not found and no .env.example to seed from." >&2
  exit 1
fi

# 3. Install npm deps and build TypeScript
echo "[install] Installing dependencies and building in ${AGENT_DIR}..."
cd "${AGENT_DIR}"
if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi
npm run build

if [ "${AGENT_DIR}" != "${INSTALL_DIR}" ]; then
  echo "[install] Syncing agent files to ${INSTALL_DIR}..."
  mkdir -p "${INSTALL_DIR}"
  cp -r "${AGENT_DIR}/dist" "${AGENT_DIR}/package.json" "${AGENT_DIR}/deploy" "${INSTALL_DIR}/"
  if [ ! -f "${INSTALL_DIR}/.env" ] || [ -n "${API_URL}${TOKEN}${SERVER_ID}" ]; then
    cp "${ENV_FILE}" "${INSTALL_DIR}/.env"
    chmod 600 "${INSTALL_DIR}/.env"
  else
    echo "[install] Keeping existing ${INSTALL_DIR}/.env (no credential overrides passed)."
  fi
  if [ -d "${AGENT_DIR}/node_modules" ]; then
    rm -rf "${INSTALL_DIR}/node_modules"
    cp -r "${AGENT_DIR}/node_modules" "${INSTALL_DIR}/node_modules"
  fi
fi

# 4. Install & start systemd unit
if command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
  echo "[install] Installing systemd unit ${SYSTEMD_UNIT}..."
  sed "s|/opt/perqz-cloud-agent|${INSTALL_DIR}|g" "${AGENT_DIR}/deploy/perqz-cloud-agent.service" > "${SYSTEMD_UNIT}"
  systemctl daemon-reload
  systemctl enable --now "${SERVICE_NAME}"
  systemctl restart "${SERVICE_NAME}"
  echo "[install] Service ${SERVICE_NAME} is active. Check logs with: journalctl -u ${SERVICE_NAME} -f"
else
  echo "[install] systemd not detected; start manually with: cd ${INSTALL_DIR} && node dist/src/index.js"
fi
