# Perqz Cloud Deployment Agent

[![Sponsor Perqz](https://img.shields.io/badge/Sponsor-Perqz-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/Perqz)

Standalone Node 20 deployment agent for Perqz Cloud. Polls the control plane for deployment jobs, executes container builds and Caddy reverse-proxy configuration on target servers over SSH, streams ordered logs, and reports heartbeats.

## Operator Runbook

1. **Add the server in Perqz Admin -> Cloud:**
   - Open **Perqz Admin -> Cloud** and register your target Linux server (host, SSH port, SSH user).
   - Copy the **one-time agent token** and the **Server ID** shown after creation.
2. **Prepare the target host:**
   - Ensure Docker (running), `git`, `caddy` (with `/etc/caddy/Caddyfile` importing `/etc/caddy/sites/*.caddy`), and Node.js >= 20 are installed on the agent host, and the SSH key at `PERQZ_CLOUD_SSH_KEY_PATH` can access the target server.
3. **Configure `cloud-agent/.env`:**
   ```bash
   cd cloud-agent
   cp .env.example .env
   ```
   Set at minimum:
   - `PERQZ_CLOUD_API_URL` — control-plane base URL (e.g. `https://perqz.in`)
   - `PERQZ_CLOUD_AGENT_TOKEN` — the one-time agent token copied from Perqz Admin
   - `PERQZ_CLOUD_SERVER_ID` — the server ID from Perqz Admin
   - `PERQZ_CLOUD_SSH_KEY_PATH` — path to the SSH private key for target hosts
4. **Install and start the systemd service (idempotent):**
   ```bash
   sudo bash deploy/install.sh
   ```
   This installs Docker, Caddy, git, and Node 20 if missing, compiles TypeScript (`npm run build`), installs `/etc/systemd/system/perqz-cloud-agent.service`, and starts/restarts `perqz-cloud-agent`.
5. **Verify:**
   ```bash
   journalctl -u perqz-cloud-agent -f
   ```
   Trigger a **Provision Check** in Perqz Admin -> Cloud to verify `{ docker, dockerVersion, dockerWithoutSudo, git, caddy, diskFreeMb, ok }`.

## Throwaway-VM Quickstart (Bare Ubuntu 22.04 / 24.04)

```bash
# 1. On the fresh Ubuntu VM (as root or sudo user):

[![Sponsor Perqz](https://img.shields.io/badge/Sponsor-Perqz-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/Perqz)
git clone https://github.com/Perqz/perqz-platform.git /opt/perqz-src
cd /opt/perqz-src/cloud-agent

# 2. Generate SSH key if targeting localhost/remote hosts without one yet:

[![Sponsor Perqz](https://img.shields.io/badge/Sponsor-Perqz-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/Perqz)
sudo ssh-keygen -t ed25519 -N "" -f /root/.ssh/perqz_cloud_ed25519
sudo bash -c 'cat /root/.ssh/perqz_cloud_ed25519.pub >> /root/.ssh/authorized_keys'

# 3. One-shot provision (installs docker, caddy, git, node 20, builds, configures .env, enables systemd):

[![Sponsor Perqz](https://img.shields.io/badge/Sponsor-Perqz-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/Perqz)
sudo bash deploy/install.sh \
  --api-url "https://perqz.in" \
  --server-id "<SERVER_ID_FROM_ADMIN>" \
  --token "<ONE_TIME_AGENT_TOKEN>"

# 4. Tail live agent logs:

[![Sponsor Perqz](https://img.shields.io/badge/Sponsor-Perqz-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/Perqz)
sudo journalctl -u perqz-cloud-agent -f
```

## Local Development & Dry-Run

```bash
cd cloud-agent
npm install
npm run build
npm run typecheck
npm test
```

- **Local Docker E2E smoke test** (starts & tears down a real `nginx:alpine` container against the local Docker daemon):

  ```bash
  CLOUD_AGENT_E2E=1 npm test
  ```

- **Live poll loop:** `npm start`
- **Dry-run (no remote changes, fake job if control plane returns 404):**
  ```bash
  npm run dry-run
  ```
- **Dry-run a specific job file:**
  ```bash
  node dist/src/index.js --dry-run --once --job ./sample-job.json
  ```

## HTTP Job Contract v1

All requests include `Authorization: Bearer <PERQZ_CLOUD_AGENT_TOKEN>`:

- `POST /api/cloud/agent/claim` `{ serverId }` -> `200 { id, type, project?, deployment?, target, env, domains }` or `204`
- `POST /api/cloud/agent/jobs/{jobId}/logs` `{ lines: [{ seq, stream, line, at }] }`
- `POST /api/cloud/agent/jobs/{jobId}/status` `{ status: "running" | "done" | "failed", result? }`
- `POST /api/cloud/agent/heartbeat` `{ serverId, metrics: { cpu?, mem?, disk?, docker, proxy? } }`

## SSH Key Exchange (PQC-Hybrid)

`createSshRunner` passes `-o KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com,curve25519-sha256` by default, preferring post-quantum hybrid key exchange while retaining `curve25519-sha256` as the classical fallback for older hosts:

- `mlkem768x25519-sha256`: negotiated when both client and target host run **OpenSSH >= 9.9**
- `sntrup761x25519-sha512@openssh.com`: negotiated when both client and target host run **OpenSSH >= 9.0**
- `curve25519-sha256`: classical fallback for older OpenSSH servers

Override per fleet via `CLOUD_AGENT_SSH_KEX` in `.env`.

## Reverse Proxy TLS Key Exchange (PQC-Hybrid)

`renderCaddySite` emits `tls { key_exchange_algorithms x25519mlkem768 x25519 }` by default, placing `x25519mlkem768` first and `x25519` last as the classical fallback:

- **Requirement:** `x25519mlkem768` requires **Caddy 2.9+ built with Go 1.24+**.
- **Override:** set `CLOUD_AGENT_TLS_KEX` in `.env` (space-separated group names; invalid values fall back to `x25519mlkem768 x25519`).
- **Manual verification:**
  ```bash
  openssl s_client -connect app.example.com:443 -servername app.example.com </dev/null 2>/dev/null | grep -iE 'Server Temp Key|Protocol|Cipher'
  curl -svo /dev/null --tlsv1.3 https://app.example.com/ 2>&1 | grep -iE 'SSL connection|TLSv1.3'
  ```
