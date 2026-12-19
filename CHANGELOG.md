# Changelog

## 2026-12-16

- Aligned `AgentJob` nullable fields with frozen `lib/cloud/types.ts` (`ClaimedJob`).
- Updated `provision_check` in `src/executor.ts` to run a read-only SSH probe checking Docker daemon (`docker info`), `git`, `caddy`, and free disk (`df -Pm /`), returning `{ docker, git, caddy, diskFreeMb, ok }` via `parseProvisionCheckOutput`.
- Enriched `deploy`, `stop`, and `restart` completion payloads (`slug`, `containerName`, `imageTag`, `hostPort`, `domains`, `action`).
- Added `deploy/perqz-cloud-agent.service`, idempotent `deploy/install.sh`, `sample-job.json`, and full operator runbook in `README.md`.
- Extended `test/agent.test.ts` (7/7 tests passing) covering `parseProvisionCheckOutput`, per-buildPack deploy sequences (`nixpacks`, `dockerfile`, `static`, `image`), container replacement, `stop`, and `restart`.

## 2026-12-16 (polish)

- Added remote SSH heartbeat metric collection (`collectRemoteMetrics`, `parseHeartbeatMetricsOutput`) measuring CPU load, memory %, disk free MB on `workDir`, and Docker availability; wired into the main poll loop in `src/index.ts` with local fallback.
- Added post-deploy health check (`verifyContainerHealth`, `parseContainerInspect`, `isHealthyHttpResponse`) verifying `docker inspect` (`Running=true`, not restarting) and polling HTTP 2xx/3xx with backoff.
- Hardened deploy container replacement to stage & health-check `perqz-<slug>-next-<id>` on an isolated port before removing the live `perqz-<slug>` container; on failure, captures redacted `docker logs --tail 50` into the deploy log stream, cleans up `-next-`, and leaves the previous container running.
- Extended `provision_check` (`ProvisionCheckResult`) with `dockerVersion` and `dockerWithoutSudo`.
- Extended `test/agent.test.ts` (10/10 tests passing) covering metrics parsing, health checks, log capture on failure, safe container-swap ordering, and `provision_check` fields.

## 2026-12-16 (hardening)

- Replaced `hostMetrics()` stub in `src/index.ts` with real CPU utilization % (`loadavg()[0] / cpus().length`, clamped 0-100), memory used %, root filesystem free MB (`statfsSync("/")` with `df -Pm /` fallback), and real Docker daemon liveness (`docker info`); guarded CLI entrypoint with `require.main === module`.
- Updated `verifyContainerHealth` in `src/executor.ts` to inspect `{{.State.Running}}|{{.State.Restarting}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}` with up to ~30s polling while `starting`, secret redaction on inspect/HTTP output, and Caddy reload strictly after health gate passes.
- Increased failure log capture to `docker logs --tail 200` (redacted via `redactSecrets`) and included `{ error, phase, exitCode }` in failed job status updates.
- Added `runWithTransportRetry` + `RemoteCommandError` in `src/executor.ts` so transient SSH/network errors (exit 255 / transport errors) retry with bounded backoff without retrying genuine build/run failures.
- Verification: `tsc -p tsconfig.json --noEmit` exit 0; `node --test dist/test/agent.test.js` 12/12 pass (0 fail, 0 skipped); `node dist/src/index.js --dry-run --once --job sample-job.json` exit 0.

## 2026-12-16 (round 2)

- Added post-swap rollback in `src/executor.ts`: captures `<containerName>`'s previous `{{.Config.Image}}` before removing it; if the post-swap health check fails, captures container logs, removes the failed new container, restores the previous image on the live port and verifies it healthy, and still marks the job `failed` with `{ error, phase: "swap", exitCode, rolledBack: true }`.
- Added Caddy site removal (`caddyRemoveCommands` in `src/proxy/caddy.ts`) and bounded image pruning (`cleanupOldImagesCommand`, keeping last 2 `perqz/<slug>:*` tags) on `stop` and `deploy`, plus guaranteed `finally` cleanup for `perqz-<slug>-next-*` staging containers.
- Added gated E2E smoke test `test/e2e.test.ts` (`CLOUD_AGENT_E2E=1`) using a `LoopbackRunner` driving `provision_check -> deploy -> health gate -> restart -> stop` against a local Docker daemon, and documented it in `README.md`.
- Verification: `tsc -p tsconfig.json --noEmit` exit 0; `npm test` 13/13 unit tests pass, 1 E2E skipped cleanly (`CLOUD_AGENT_E2E` unset); `node dist/src/index.js --dry-run --once --job sample-job.json` exit 0. Local `CLOUD_AGENT_E2E=1` run could not start a container because Docker Desktop's Linux engine (`dockerDesktopLinuxEngine`) is not running on this host.

## 2026-12-16 (E2E proof + one-shot provisioning + final robustness)

- Driven real Docker E2E test (`CLOUD_AGENT_E2E=1`) against Docker Engine 28.2.2 (WSL Ubuntu) through `provision_check -> deploy (v1 nginx:alpine) -> health gate -> swap -> forced post-swap 502 -> rollback to v1 -> restart -> stop -> teardown`.
- Extended `deploy/install.sh` for idempotent one-shot Ubuntu provisioning (installs `git`, `curl`, `docker.io`, `caddy`, Node >= 20 if missing; accepts `--token`, `--api-url`, `--server-id`, `--ssh-key` or env vars; enables systemd service) and added Throwaway-VM Quickstart to `README.md`.
- Added `SingleJobGuard` in `src/index.ts` (one job at a time per server), `agentVersion` in `HeartbeatMetrics`, `maxBufferSize` cap in `LogBatcher`, `--log-driver json-file --log-opt max-size=10m --log-opt max-file=3` on `docker run`, and journald rate limits in `deploy/perqz-cloud-agent.service`.
- Verification:
  - `tsc -p tsconfig.json --noEmit`: exit 0
  - `CLOUD_AGENT_E2E=1 node --test dist/test`:

```
ok 15 - E2E smoke: provision_check -> deploy -> health gate -> swap -> rollback -> restart -> stop against real Docker
  ---
  duration_ms: 70967.3731
  ...
1..15
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 71308.6989
```

- `node dist/src/index.js --dry-run --once --job sample-job.json`: exit 0

## 2026-12-16 (PQC-hybrid SSH KEX)

- Added `DEFAULT_SSH_KEX` (`mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com,curve25519-sha256`) and `buildSshArgs` in `src/executor.ts` with `CLOUD_AGENT_SSH_KEX` override, keeping classical `curve25519-sha256` fallback last.
- Documented `CLOUD_AGENT_SSH_KEX` and OpenSSH version requirements (`>= 9.0` for `sntrup761x25519`, `>= 9.9` for `mlkem768x25519`) in `README.md` and `.env.example`.
- Verification: `tsc -p tsconfig.json --noEmit` exit 0; `npm test` 15/15 unit tests pass (1 E2E skipped); `node dist/src/index.js --dry-run --once --job sample-job.json` exit 0.

## 2026-12-16 (PQC-hybrid TLS on Caddy reverse proxy)

- Extended `src/proxy/caddy.ts` (`renderCaddySite`, `resolveTlsKex`, `DEFAULT_TLS_KEX`) to emit `tls { key_exchange_algorithms x25519mlkem768 x25519 }` with `CLOUD_AGENT_TLS_KEX` override and strict token validation (falling back to default on invalid values), plus a header comment noting the Caddy 2.9+ / Go 1.24+ requirement.
- Added post-deploy TLS verification (`tlsVerifyCommand`, `parseTlsGroupOutput`) in `src/proxy/caddy.ts` and wired it into `JobExecutor.execute` (`doneResult.tls`).
- Documented `CLOUD_AGENT_TLS_KEX` and manual `openssl s_client` / `curl` verification in `README.md` and `.env.example`.
- Verification: `tsc -p cloud-agent/tsconfig.json --noEmit` exit 0; `node --test dist/test` 16/16 unit tests pass (1 E2E skipped).

## 2026-12-16 (first-deploy runbook + hardened deploy + smoke harness)

- Made `deploy/install.sh` non-clobbering on re-runs (preserves existing `/opt/perqz-cloud-agent/.env` unless credential flags/env overrides are passed) and hardened `deploy/perqz-cloud-agent.service` (`NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `ReadWritePaths`).
- Added `docs/PERQZ_CLOUD_DEPLOY.md` covering end-to-end host provisioning, `/admin/cloud` registration, first deploy, health gate, rollback drill, and PQC SSH/TLS verification.
- Added `test/smoke.ts` (`npm run smoke`) driving a mock contract through `claim -> deploy -> health probe -> atomic swap -> forced-failure rollback`.
- Verification: `tsc -p cloud-agent/tsconfig.json --noEmit` exit 0; `node dist/test/smoke.js` exit 0 (`PASSED`); `node --test dist/test/agent.test.js dist/test/e2e.test.js` 16/16 unit tests pass (1 E2E skipped).
