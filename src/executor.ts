// Perqz Cloud job executor: SSH transport, deploy/stop/restart/provision_check, and log streaming.

import { spawn } from "node:child_process";
import { buildCommandPlan, shellQuote } from "./buildpacks/index";
import {
  type AgentConfig,
  type AgentJob,
  type CloudContractClient,
  type HeartbeatMetrics,
  type LogStream,
  type ProvisionCheckResult,
  LogBatcher,
  redactSecrets,
} from "./contract";
import {
  caddyConfigureCommands,
  caddyRemoveCommands,
  isValidDomain,
  parseTlsGroupOutput,
  tlsVerifyCommand,
} from "./proxy/caddy";

export function cleanupOldImagesCommand(projectSlug: string, keepCount = 2): string {
  return `docker images --format '{{.Repository}}:{{.Tag}}' ${shellQuote(`perqz/${projectSlug}`)} 2>/dev/null | grep -v '<none>' | tail -n +${keepCount + 1} | xargs -r docker rmi >/dev/null 2>&1 || true`;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface RemoteResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RemoteRunner = (
  target: AgentJob["target"],
  sshKeyPath: string,
  command: string,
  onLine: (stream: LogStream, line: string) => void,
) => Promise<RemoteResult>;

export class RemoteCommandError extends Error {
  constructor(
    message: string,
    public readonly exitCode?: number,
  ) {
    super(message);
    this.name = "RemoteCommandError";
  }
}

export async function runWithTransportRetry(
  fn: () => Promise<RemoteResult>,
  opts?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, reason: string) => void;
  },
): Promise<RemoteResult> {
  const maxAttempts = opts?.maxAttempts ?? 3;
  const baseDelayMs = opts?.baseDelayMs ?? 500;
  const sleepFn = opts?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fn();
      // OpenSSH exits 255 on transport/connection failure; genuine remote command failures exit != 255.
      if (res.code === 255 && attempt < maxAttempts) {
        const delay = Math.min(5000, baseDelayMs * 2 ** (attempt - 1));
        opts?.onRetry?.(attempt, `SSH transport exited 255; retrying in ${delay}ms`);
        await sleepFn(delay);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      const delay = Math.min(5000, baseDelayMs * 2 ** (attempt - 1));
      const msg = err instanceof Error ? err.message : String(err);
      opts?.onRetry?.(attempt, `SSH transport error (${msg}); retrying in ${delay}ms`);
      await sleepFn(delay);
    }
  }
  return fn();
}

export const DEFAULT_SSH_KEX =
  "mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com,curve25519-sha256";

export function buildSshArgs(
  target: AgentJob["target"],
  sshKeyPath: string,
  command: string,
  kexOverride?: string,
): string[] {
  // standards-ok: env-documented documented in cloud-agent/.env.example
  const kex = (kexOverride ?? process.env.CLOUD_AGENT_SSH_KEX)?.trim() || DEFAULT_SSH_KEX;
  return [
    "-i",
    sshKeyPath,
    "-p",
    String(target.sshPort || 22),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=15",
    "-o",
    `KexAlgorithms=${kex}`,
    `${target.sshUser}@${target.host}`,
    command,
  ];
}

export function isLocalTarget(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function wireChildLines(
  child: ReturnType<typeof spawn>,
  onLine: (stream: LogStream, line: string) => void,
): Promise<RemoteResult> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const wire = (stream: "stdout" | "stderr", chunk: Buffer, acc: (s: string) => void) => {
      const text = chunk.toString("utf8");
      acc(text);
      for (const line of text.split(/\r?\n/)) {
        if (line.length > 0) onLine(stream, line);
      }
    };
    child.stdout?.on("data", (d: Buffer) => wire("stdout", d, (s) => (stdout += s)));
    child.stderr?.on("data", (d: Buffer) => wire("stderr", d, (s) => (stderr += s)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export function createLocalRunner(): RemoteRunner {
  return (_target, _sshKeyPath, command, onLine) => {
    const child = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
    return wireChildLines(child, onLine);
  };
}

export function createSshRunner(): RemoteRunner {
  return (target, sshKeyPath, command, onLine) =>
    runWithTransportRetry(
      () =>
        wireChildLines(
          spawn("ssh", buildSshArgs(target, sshKeyPath, command), {
            stdio: ["ignore", "pipe", "pipe"],
          }),
          onLine,
        ),
      {
        onRetry: (_attempt, reason) => onLine("system", reason),
      },
    );
}

export function createSmartRunner(
  localRunner: RemoteRunner = createLocalRunner(),
  sshRunner: RemoteRunner = createSshRunner(),
): RemoteRunner {
  return (target, sshKeyPath, command, onLine) =>
    isLocalTarget(target.host)
      ? localRunner(target, sshKeyPath, command, onLine)
      : sshRunner(target, sshKeyPath, command, onLine);
}

function containerPortFor(slug: string, explicitPort?: number): number {
  if (explicitPort && explicitPort > 0 && explicitPort < 65536) return explicitPort;
  let hash = 0;
  for (let i = 0; i < slug.length; i++) hash = (hash * 31 + slug.charCodeAt(i)) % 10000;
  return 10000 + hash;
}

export function parseProvisionCheckOutput(stdout: string, dryRun = false): ProvisionCheckResult {
  if (dryRun) {
    return {
      docker: true,
      dockerVersion: "Docker version dry-run",
      dockerWithoutSudo: true,
      git: true,
      caddy: true,
      diskFreeMb: 10240,
      ok: true,
    };
  }
  const docker = stdout.includes("DOCKER_OK");
  const verMatch = stdout.match(/DOCKER_VERSION=([^\r\n]+)/);
  const dockerVersion = verMatch ? verMatch[1].trim() : null;
  const dockerWithoutSudo = stdout.includes("DOCKER_NO_SUDO_OK");
  const git = stdout.includes("GIT_OK");
  const caddy = stdout.includes("CADDY_OK");
  const diskMatch = stdout.match(/DISK_FREE_MB=(\d+)/);
  const diskFreeMb = diskMatch ? Number.parseInt(diskMatch[1], 10) : 0;
  return {
    docker,
    dockerVersion,
    dockerWithoutSudo,
    git,
    caddy,
    diskFreeMb,
    ok: docker && dockerWithoutSudo && git && caddy && diskFreeMb > 0,
  };
}

export function parseHeartbeatMetricsOutput(stdout: string): HeartbeatMetrics {
  const cpuPctMatch = stdout.match(/CPU_PCT=(\d+)/);
  const cpuLoadMatch = stdout.match(/CPU_LOAD=([\d.]+)/);
  const memMatch = stdout.match(/MEM_PCT=(\d+)/);
  const diskMatch = stdout.match(/DISK_FREE_MB=(\d+)/);
  let cpu: number | undefined;
  if (cpuPctMatch) {
    cpu = Math.min(100, Math.max(0, Number.parseInt(cpuPctMatch[1], 10)));
  } else if (cpuLoadMatch) {
    cpu = Math.min(100, Math.max(0, Math.round(Number.parseFloat(cpuLoadMatch[1]) * 100)));
  }
  const mem = memMatch ? Number.parseInt(memMatch[1], 10) : undefined;
  const disk = diskMatch ? Number.parseInt(diskMatch[1], 10) : undefined;
  return {
    ...(cpu !== undefined && Number.isFinite(cpu) ? { cpu } : {}),
    ...(mem !== undefined && Number.isFinite(mem) ? { mem } : {}),
    ...(disk !== undefined && Number.isFinite(disk) ? { disk } : {}),
    docker: stdout.includes("DOCKER_OK"),
  };
}

export async function collectRemoteMetrics(
  target: AgentJob["target"],
  sshKeyPath: string,
  workDir: string,
  runner: RemoteRunner = createSmartRunner(),
): Promise<HeartbeatMetrics> {
  const cmd = [
    'L=$(awk \'{print $1}\' /proc/loadavg 2>/dev/null || echo \'\'); C=$(nproc 2>/dev/null || echo 1); if [ -n "$L" ]; then awk -v l="$L" -v c="$C" \'BEGIN{p=int((l/c)*100+0.5); if(p>100)p=100; if(p<0)p=0; printf "CPU_PCT=%d\\n", p}\'; fi',
    "free -m 2>/dev/null | awk '/^Mem:/ {if ($2>0) printf \"MEM_PCT=%d\\n\", ($3*100)/$2}' || true",
    `df -Pm ${shellQuote(workDir || "/")} 2>/dev/null | awk 'NR==2 {print "DISK_FREE_MB=" $4}' || df -Pm / 2>/dev/null | awk 'NR==2 {print "DISK_FREE_MB=" $4}' || true`,
    "(command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && echo DOCKER_OK || echo DOCKER_MISSING)",
  ].join("; ");
  try {
    const res = await runner(target, sshKeyPath, cmd, () => undefined);
    return parseHeartbeatMetricsOutput(res.stdout);
  } catch {
    return { docker: false };
  }
}

export function parseContainerInspect(stdout: string): {
  running: boolean;
  restarting: boolean;
  exitCode: number;
  healthStatus: string;
} {
  const [runRaw = "", restartRaw = "", codeRaw = "0", healthRaw = "none"] = stdout
    .trim()
    .split("|");
  const exitCode = Number.parseInt(codeRaw, 10);
  return {
    running: runRaw.trim() === "true",
    restarting: restartRaw.trim() === "true",
    exitCode: Number.isFinite(exitCode) ? exitCode : 1,
    healthStatus: healthRaw.trim() || "none",
  };
}

export function isHealthyHttpResponse(stdout: string): boolean {
  if (stdout.includes("HTTP_SKIP")) return true;
  const match = stdout.match(/HTTP_CODE=(\d+)/);
  if (!match) return false;
  const code = Number.parseInt(match[1], 10);
  return code >= 200 && code < 400;
}

export class JobExecutor {
  private readonly runner: RemoteRunner;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: AgentConfig,
    private readonly client: CloudContractClient,
    runner?: RemoteRunner,
    sleep?: (ms: number) => Promise<void>,
  ) {
    this.runner = runner ?? createSmartRunner();
    this.sleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async captureContainerLogs(
    target: AgentJob["target"],
    containerName: string,
    env: AgentJob["env"],
    log: (stream: LogStream, msg: string) => void,
  ): Promise<void> {
    if (this.config.dryRun) return;
    try {
      const res = await this.runner(
        target,
        this.config.sshKeyPath,
        `docker logs --tail 200 ${shellQuote(containerName)} 2>&1 || true`,
        () => undefined,
      );
      for (const line of res.stdout.split(/\r?\n/)) {
        if (line.trim().length > 0) {
          log("stderr", `[container:${containerName}] ${redactSecrets(line, env)}`);
        }
      }
    } catch {
      // Best-effort log capture; never mask the original deployment error.
    }
  }

  private async verifyContainerHealth(
    containerName: string,
    port: number | null,
    env: AgentJob["env"],
    runStep: (cmd: string) => Promise<RemoteResult>,
  ): Promise<void> {
    const inspectCmd = `docker inspect -f '{{.State.Running}}|{{.State.Restarting}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' ${shellQuote(containerName)}`;
    const maxInspectAttempts = 10; // up to ~30s at 3s intervals while Docker HEALTHCHECK is "starting"
    for (let attempt = 1; attempt <= maxInspectAttempts; attempt++) {
      const inspectRes = await runStep(inspectCmd);
      if (this.config.dryRun) break;
      const safeOut = redactSecrets(inspectRes.stdout, env);
      const state = parseContainerInspect(safeOut);
      if (!state.running || state.restarting || state.healthStatus === "unhealthy") {
        throw new RemoteCommandError(
          `Container ${containerName} unhealthy (running=${state.running}, restarting=${state.restarting}, health=${state.healthStatus}, exitCode=${state.exitCode})`,
          state.exitCode,
        );
      }
      if (state.healthStatus === "none" || state.healthStatus === "healthy") {
        break;
      }
      if (attempt === maxInspectAttempts) {
        throw new RemoteCommandError(
          `Container ${containerName} timed out waiting for healthy status (${state.healthStatus})`,
          state.exitCode,
        );
      }
      await this.sleep(3000);
    }

    if (port && port > 0) {
      const delays = [500, 1000, 2000];
      const probeCmd = `if command -v curl >/dev/null 2>&1; then code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${port}/ || echo 000); echo "HTTP_CODE=$code"; else echo "HTTP_SKIP"; fi`;
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        const res = await runStep(probeCmd);
        const safeOut = redactSecrets(res.stdout, env);
        if (this.config.dryRun || isHealthyHttpResponse(safeOut)) {
          return;
        }
        if (attempt < delays.length) {
          await this.sleep(delays[attempt]);
        }
      }
      throw new RemoteCommandError(
        `Container ${containerName} failed HTTP health check on port ${port}`,
        1,
      );
    }
  }

  async execute(
    job: AgentJob,
  ): Promise<{ metrics?: HeartbeatMetrics; provision?: ProvisionCheckResult }> {
    if (job.project && !SLUG_RE.test(job.project.slug)) {
      throw new Error(`Unsafe project slug: ${job.project.slug}`);
    }

    const batcher = new LogBatcher(job.id, job.env ?? [], (id, lines) =>
      this.config.dryRun ? Promise.resolve() : this.client.pushLogs(id, lines),
    );
    batcher.start();

    const log = (stream: LogStream, msg: string) => {
      batcher.push(stream, msg);
      if (this.config.dryRun) {
        console.log(`[dry-run][${job.id}][${stream}] ${redactSecrets(msg, job.env ?? [])}`);
      }
    };

    const runStep = async (cmd: string): Promise<RemoteResult> => {
      log("system", `$ ${cmd}`);
      if (this.config.dryRun) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const res = await this.runner(job.target, this.config.sshKeyPath, cmd, (s, line) =>
        log(s, line),
      );
      if (res.code !== 0) {
        throw new RemoteCommandError(`Remote command exited with code ${res.code}`, res.code);
      }
      return res;
    };

    let activeLogContainer: string | null = null;
    let currentPhase = "execute";
    let rolledBack = false;
    try {
      if (!this.config.dryRun) {
        await this.client.updateStatus(job.id, "running");
      }
      const targetLabel = job.project?.slug ?? job.target.host;
      log("system", `Starting ${job.type} for ${targetLabel} (${job.target.host})`);

      if (job.type === "provision_check") {
        const res = await runStep(
          [
            "command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && echo DOCKER_OK || echo DOCKER_MISSING",
            'DOCKER_VER=$(docker --version 2>/dev/null | head -n1 || true); [ -n "$DOCKER_VER" ] && echo "DOCKER_VERSION=$DOCKER_VER" || true',
            "docker ps >/dev/null 2>&1 && echo DOCKER_NO_SUDO_OK || echo DOCKER_SUDO_REQUIRED",
            "command -v git >/dev/null 2>&1 && echo GIT_OK || echo GIT_MISSING",
            "command -v caddy >/dev/null 2>&1 && echo CADDY_OK || echo CADDY_MISSING",
            "df -Pm / 2>/dev/null | awk 'NR==2 {print \"DISK_FREE_MB=\" $4}' || echo DISK_FREE_MB=0",
          ].join("; "),
        );
        const provision = parseProvisionCheckOutput(res.stdout, this.config.dryRun);
        const metrics: HeartbeatMetrics = {
          docker: provision.docker,
          proxy: provision.caddy,
          disk: provision.diskFreeMb,
        };
        if (!this.config.dryRun) {
          await this.client.heartbeat(metrics);
          await this.client.updateStatus(job.id, "done", { ...provision });
        }
        log(
          "system",
          `Provision check complete: docker=${provision.docker} version=${provision.dockerVersion ?? "none"} noSudo=${provision.dockerWithoutSudo} git=${provision.git} caddy=${provision.caddy} diskFreeMb=${provision.diskFreeMb} ok=${provision.ok}`,
        );
        await batcher.stop();
        return { metrics, provision };
      }

      const project = job.project;
      if (!project) {
        throw new Error(`Job ${job.id} (${job.type}) requires project`);
      }

      const containerName = `perqz-${project.slug}`;
      activeLogContainer = containerName;
      let doneResult: Record<string, unknown> = { slug: project.slug, containerName };

      if (job.type === "stop") {
        await runStep(`docker stop ${shellQuote(containerName)} || true`);
        for (const cmd of caddyRemoveCommands(this.config.proxyDir, project.slug)) {
          await runStep(cmd);
        }
        await runStep(cleanupOldImagesCommand(project.slug, 2));
        doneResult = { slug: project.slug, containerName, action: "stop" };
      } else if (job.type === "restart") {
        await runStep(`docker restart ${shellQuote(containerName)}`);
        doneResult = { slug: project.slug, containerName, action: "restart" };
      } else {
        // deploy
        const deployment = job.deployment;
        if (!deployment) {
          throw new Error(`Job ${job.id} (${job.type}) requires deployment`);
        }
        const imageTag = `perqz/${project.slug}:${deployment.commitSha?.slice(0, 12) || deployment.id}`;
        const appDir = `${this.config.workDir.replace(/\/+$/, "")}/${project.slug}`;
        await runStep(`mkdir -p ${shellQuote(appDir)}`);

        if (project.sourceType === "bundle") {
          currentPhase = "bundle_fetch";
          const bundleUrl = deployment.bundleUrl?.trim();
          if (!bundleUrl || !/^https?:\/\//i.test(bundleUrl)) {
            throw new Error("bundle deploy requires deployment.bundleUrl");
          }
          const archivePath = `/tmp/perqz-bundle-${deployment.id}`;
          await runStep(
            `rm -rf ${shellQuote(appDir)} && mkdir -p ${shellQuote(appDir)} && curl -fsSL ${shellQuote(bundleUrl)} -o ${shellQuote(archivePath)} && (if head -c 2 ${shellQuote(archivePath)} | grep -q 'PK'; then unzip -oq ${shellQuote(archivePath)} -d ${shellQuote(appDir)}; else tar -xzf ${shellQuote(archivePath)} -C ${shellQuote(appDir)}; fi) && rm -f ${shellQuote(archivePath)}`,
          );
        } else if (project.sourceType !== "image") {
          currentPhase = "git_sync";
          const repo = project.gitRepoUrl?.trim();
          const branch = project.gitBranch?.trim() || "main";
          if (!repo) throw new Error("git/dockerfile deploy requires project.gitRepoUrl");
          await runStep(
            `if [ -d ${shellQuote(`${appDir}/.git`)} ]; then cd ${shellQuote(appDir)} && git fetch origin ${shellQuote(branch)} && git checkout ${shellQuote(branch)} && git reset --hard ${shellQuote(`origin/${branch}`)}; else git clone --depth 1 --branch ${shellQuote(branch)} ${shellQuote(repo)} ${shellQuote(appDir)}; fi`,
          );
          if (deployment.commitSha) {
            await runStep(
              `cd ${shellQuote(appDir)} && git checkout ${shellQuote(deployment.commitSha)}`,
            );
          }
        }

        currentPhase = "build";
        const plan = buildCommandPlan(job, appDir, imageTag);
        for (const cmd of plan.commands) {
          await runStep(cmd);
        }

        const hostPort = containerPortFor(project.slug, project.port);
        const containerPort = plan.defaultPort;
        const memMb = Math.max(256, Math.min(32768, Math.round(project.memoryMb ?? 512)));
        const cpusLimit = Math.max(0.25, Math.min(16, project.cpus ?? 1));
        const nextContainerName = `perqz-${project.slug}-next-${deployment.id.slice(0, 8)}`;
        const stagingPort = hostPort < 55535 ? hostPort + 10000 : hostPort - 10000;

        // Write env file on target host (mode 0600, deleted right after docker run) so secrets never
        // appear in process args or command logs.
        const envLines = (job.env ?? [])
          .filter((e) => ENV_KEY_RE.test(e.key))
          .map((e) => `${e.key}=${e.value.replace(/\r?\n/g, " ")}`)
          .join("\n");
        const envB64 = Buffer.from(envLines, "utf8").toString("base64");
        const envFile = `${appDir}/.env.perqz.tmp`;

        await runStep(
          `umask 077 && printf '%s' ${shellQuote(envB64)} | base64 -d > ${shellQuote(envFile)}`,
        );
        let stagingCreated = false;
        try {
          // Stage and health-check the new container before touching the live container.
          currentPhase = "stage_run";
          activeLogContainer = nextContainerName;
          await runStep(`docker rm -f ${shellQuote(nextContainerName)} >/dev/null 2>&1 || true`);
          stagingCreated = true;
          await runStep(
            `docker run -d --name ${shellQuote(nextContainerName)} --memory ${memMb}m --cpus ${cpusLimit} --pids-limit 256 --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 --label ${shellQuote(`perqz.project=${project.id}`)} --label ${shellQuote(`perqz.deployment=${deployment.id}`)} --env-file ${shellQuote(envFile)} -p ${shellQuote(`127.0.0.1:${stagingPort}:${containerPort}`)} ${shellQuote(imageTag)}`,
          );
          try {
            currentPhase = "health_check";
            await this.verifyContainerHealth(
              nextContainerName,
              stagingPort,
              job.env ?? [],
              runStep,
            );
          } catch (healthErr) {
            await this.captureContainerLogs(job.target, nextContainerName, job.env ?? [], log);
            activeLogContainer = null;
            throw healthErr;
          }

          // New container is healthy; capture previous image for rollback, then swap onto live port.
          currentPhase = "swap";
          await runStep(`docker rm -f ${shellQuote(nextContainerName)} >/dev/null 2>&1 || true`);
          stagingCreated = false;
          const prevRes = await runStep(
            `docker inspect -f '{{.Config.Image}}' ${shellQuote(containerName)} 2>/dev/null || true`,
          );
          const previousImage = this.config.dryRun ? "" : prevRes.stdout.trim();
          activeLogContainer = containerName;
          await runStep(`docker rm -f ${shellQuote(containerName)} >/dev/null 2>&1 || true`);
          await runStep(
            `docker run -d --name ${shellQuote(containerName)} --restart unless-stopped --memory ${memMb}m --cpus ${cpusLimit} --pids-limit 256 --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 --label ${shellQuote(`perqz.project=${project.id}`)} --label ${shellQuote(`perqz.deployment=${deployment.id}`)} --env-file ${shellQuote(envFile)} -p ${shellQuote(`127.0.0.1:${hostPort}:${containerPort}`)} ${shellQuote(imageTag)}`,
          );
          try {
            await this.verifyContainerHealth(containerName, hostPort, job.env ?? [], runStep);
          } catch (swapHealthErr) {
            await this.captureContainerLogs(job.target, containerName, job.env ?? [], log);
            activeLogContainer = null;
            await runStep(
              `docker rm -f ${shellQuote(containerName)} >/dev/null 2>&1 || true`,
            ).catch(() => undefined);
            if (previousImage) {
              log("system", `Rolling back ${containerName} to previous image ${previousImage}`);
              await runStep(
                `docker run -d --name ${shellQuote(containerName)} --restart unless-stopped --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 --label ${shellQuote(`perqz.project=${project.id}`)} --env-file ${shellQuote(envFile)} -p ${shellQuote(`127.0.0.1:${hostPort}:${containerPort}`)} ${shellQuote(previousImage)}`,
              );
              await this.verifyContainerHealth(containerName, hostPort, job.env ?? [], runStep);
              rolledBack = true;
            }
            throw swapHealthErr;
          }
        } finally {
          if (stagingCreated) {
            await runStep(
              `docker rm -f ${shellQuote(nextContainerName)} >/dev/null 2>&1 || true`,
            ).catch(() => undefined);
          }
          await runStep(`rm -f ${shellQuote(envFile)}`).catch(() => undefined);
        }

        currentPhase = "proxy";

        const domainNames = (job.domains ?? []).map((d) => d.domain).filter(Boolean);
        for (const cmd of caddyConfigureCommands(
          this.config.proxyDir,
          project.slug,
          domainNames,
          hostPort,
        )) {
          await runStep(cmd);
        }
        await runStep(cleanupOldImagesCommand(project.slug, 2));

        const firstValidDomain = domainNames.find(isValidDomain);
        let tlsInfo:
          | { group: string | null; pqcHybrid: boolean; protocol: string | null }
          | undefined;
        if (firstValidDomain) {
          const tlsRes = await runStep(tlsVerifyCommand(firstValidDomain)).catch(() => ({
            code: 0,
            stdout: "",
            stderr: "",
          }));
          tlsInfo = parseTlsGroupOutput(tlsRes.stdout);
          if (tlsInfo.group) {
            log(
              "system",
              `TLS verified for ${firstValidDomain}: group=${tlsInfo.group} pqcHybrid=${tlsInfo.pqcHybrid}`,
            );
          }
        }

        doneResult = {
          slug: project.slug,
          containerName,
          imageTag,
          hostPort,
          domains: domainNames,
          ...(tlsInfo ? { tls: tlsInfo } : {}),
        };
      }

      log("system", `${job.type} finished for ${project.slug}`);
      await batcher.stop();
      if (!this.config.dryRun) {
        await this.client.updateStatus(job.id, "done", doneResult);
      }
      return {};
    } catch (e) {
      if (job.type === "deploy" && activeLogContainer) {
        await this.captureContainerLogs(job.target, activeLogContainer, job.env ?? [], log);
      }
      const message = redactSecrets(e instanceof Error ? e.message : String(e), job.env ?? []);
      const exitCode = e instanceof RemoteCommandError ? e.exitCode : undefined;
      log("stderr", `Job failed (${currentPhase}): ${message}`);
      await batcher.stop();
      if (!this.config.dryRun) {
        await this.client
          .updateStatus(job.id, "failed", {
            error: message,
            phase: currentPhase,
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(rolledBack ? { rolledBack: true } : {}),
          })
          .catch(() => undefined);
      }
      throw e;
    }
  }
}
