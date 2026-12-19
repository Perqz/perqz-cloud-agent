// Perqz Cloud deployment agent entry point & poll loop.
// Usage: node dist/src/index.js [--dry-run] [--once] [--job ./path-to-job.json]

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { resolve } from "node:path";
import {
  type AgentConfig,
  type AgentJob,
  type HeartbeatMetrics,
  CloudContractClient,
  ContractHttpError,
} from "./contract";
import { collectRemoteMetrics, isLocalTarget, JobExecutor } from "./executor";

function loadDotEnv(envPath: string): void {
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

function readConfig(args: string[]): AgentConfig {
  loadDotEnv(resolve(process.cwd(), ".env"));
  // standards-ok: env-documented documented in cloud-agent/.env.example
  const dryRun = args.includes("--dry-run") || process.env.PERQZ_CLOUD_DRY_RUN === "1";
  return {
    // standards-ok: env-documented documented in cloud-agent/.env.example
    apiUrl: process.env.PERQZ_CLOUD_API_URL || "http://127.0.0.1:3000",
    // standards-ok: env-documented documented in cloud-agent/.env.example
    agentToken: process.env.PERQZ_CLOUD_AGENT_TOKEN || "",
    // standards-ok: env-documented documented in cloud-agent/.env.example
    serverId: process.env.PERQZ_CLOUD_SERVER_ID || "srv_local_01",
    // standards-ok: env-documented documented in cloud-agent/.env.example
    sshKeyPath: process.env.PERQZ_CLOUD_SSH_KEY_PATH || "/root/.ssh/perqz_cloud_ed25519",
    // standards-ok: env-documented documented in cloud-agent/.env.example
    pollMs: Math.max(1000, Number(process.env.PERQZ_CLOUD_POLL_MS || 5000)),
    // standards-ok: env-documented documented in cloud-agent/.env.example
    workDir: process.env.PERQZ_CLOUD_WORK_DIR || "/var/lib/perqz-cloud/apps",
    // standards-ok: env-documented documented in cloud-agent/.env.example
    proxyDir: process.env.PERQZ_CLOUD_PROXY_DIR || "/etc/caddy/sites",
    dryRun,
  };
}

const SAMPLE_DRY_RUN_JOB: AgentJob = {
  id: "job_dryrun_01",
  type: "deploy",
  project: {
    id: "proj_demo",
    slug: "demo-app",
    sourceType: "git",
    gitRepoUrl: "https://github.com/example/demo-app.git",
    gitBranch: "main",
    buildPack: "nixpacks",
    port: 3000,
  },
  deployment: {
    id: "dep_dryrun_01",
    commitSha: "0123456789abcdef",
  },
  target: {
    host: "127.0.0.1",
    sshPort: 22,
    sshUser: "deploy",
  },
  env: [
    { key: "NODE_ENV", value: "production", isSecret: false },
    { key: "API_SECRET", value: "super-secret-value-123", isSecret: true },
  ],
  domains: [{ domain: "demo-app.perqz.cloud" }],
};

function getRootDiskFreeMb(): number | undefined {
  try {
    const stats = statfsSync("/");
    return Math.max(0, Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024)));
  } catch {
    const df = spawnSync("df", ["-Pm", "/"], { encoding: "utf8", timeout: 3000 });
    if (df.status === 0 && df.stdout) {
      const line = df.stdout.trim().split(/\r?\n/)[1];
      const cols = line?.trim().split(/\s+/);
      const mb = cols?.[3] ? Number.parseInt(cols[3], 10) : Number.NaN;
      if (Number.isFinite(mb)) return mb;
    }
    return undefined;
  }
}

function checkLocalDocker(): boolean {
  try {
    const res = spawnSync("docker", ["info"], { timeout: 3000, stdio: "ignore" });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function readAgentVersion(): string {
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const pkgPath = resolve(__dirname, rel);
      if (existsSync(pkgPath)) {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
        if (parsed.version) return parsed.version;
      }
    } catch {
      // fall through
    }
  }
  return "0.1.0";
}

export const AGENT_VERSION = readAgentVersion();

export class SingleJobGuard {
  private busy = false;

  get isBusy(): boolean {
    return this.busy;
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<{ skipped: boolean; value?: T }> {
    if (this.busy) return { skipped: true };
    this.busy = true;
    try {
      return { skipped: false, value: await fn() };
    } finally {
      this.busy = false;
    }
  }
}

export function nextBackoffMs(currentMs: number, maxMs = 60_000): number {
  return Math.min(maxMs, Math.max(1000, currentMs * 2));
}

export function hostMetrics(overrides?: {
  load1?: number;
  cpuCount?: number;
  totalMem?: number;
  freeMem?: number;
  diskFreeMb?: number;
  dockerAlive?: boolean;
}): HeartbeatMetrics {
  const cpuCount = Math.max(1, overrides?.cpuCount ?? cpus().length);
  const load1 = overrides?.load1 ?? loadavg()[0] ?? 0;
  const cpu = Math.min(100, Math.max(0, Math.round((load1 / cpuCount) * 100)));
  const total = overrides?.totalMem ?? totalmem();
  const free = overrides?.freeMem ?? freemem();
  const mem = total > 0 ? Math.round(((total - free) / total) * 100) : undefined;
  const disk = overrides?.diskFreeMb ?? getRootDiskFreeMb();
  const docker = overrides?.dockerAlive ?? checkLocalDocker();
  return {
    cpu,
    ...(mem !== undefined ? { mem } : {}),
    ...(disk !== undefined ? { disk } : {}),
    docker,
    agentVersion: AGENT_VERSION,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const once = args.includes("--once");
  const jobFlagIdx = args.indexOf("--job");
  const jobFile = jobFlagIdx >= 0 ? args[jobFlagIdx + 1] : null;

  const config = readConfig(args);
  const client = new CloudContractClient(config.apiUrl, config.agentToken, config.serverId);
  const executor = new JobExecutor(config, client);

  let stopping = false;
  const stop = () => {
    stopping = true;
    console.log("[cloud-agent] Shutting down gracefully...");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  if (jobFile) {
    const raw = readFileSync(resolve(process.cwd(), jobFile), "utf8");
    const job = JSON.parse(raw) as AgentJob;
    await executor.execute(job);
    return;
  }

  // standards-ok: env-documented documented in cloud-agent/.env.example
  let lastTarget: AgentJob["target"] | null = process.env.PERQZ_CLOUD_TARGET_HOST
    ? {
        // standards-ok: env-documented documented in cloud-agent/.env.example
        host: process.env.PERQZ_CLOUD_TARGET_HOST,
        // standards-ok: env-documented documented in cloud-agent/.env.example
        sshPort: Number(process.env.PERQZ_CLOUD_TARGET_PORT || 22),
        // standards-ok: env-documented documented in cloud-agent/.env.example
        sshUser: process.env.PERQZ_CLOUD_TARGET_USER || "deploy",
      }
    : null;

  const guard = new SingleJobGuard();
  let backoffMs = config.pollMs;
  while (!stopping) {
    try {
      const { value: job } = await guard.runExclusive(async () => {
        const claimed = await client.claim();
        if (claimed) {
          lastTarget = claimed.target;
          await executor.execute(claimed).catch((err) => {
            console.error("[cloud-agent] Job execution error:", err);
          });
        }
        return claimed;
      });
      if (job !== undefined) {
        backoffMs = config.pollMs;
      }
      const rawMetrics =
        !config.dryRun && lastTarget && !isLocalTarget(lastTarget.host)
          ? await collectRemoteMetrics(lastTarget, config.sshKeyPath, config.workDir)
          : hostMetrics();
      await client.heartbeat({ agentVersion: AGENT_VERSION, ...rawMetrics }).catch(() => undefined);
    } catch (err) {
      if (err instanceof ContractHttpError && (err.status === 401 || err.status === 404)) {
        if (err.status === 404 && config.dryRun) {
          console.log(
            "[cloud-agent] Control plane returned 404; running sample job in --dry-run mode",
          );
          await executor.execute(SAMPLE_DRY_RUN_JOB);
          if (once) break;
        } else {
          console.warn(
            `[cloud-agent] Control plane returned ${err.status}; backing off ${backoffMs}ms`,
          );
          backoffMs = nextBackoffMs(backoffMs);
        }
      } else if (config.dryRun && once) {
        console.log(
          "[cloud-agent] Control plane unreachable; running sample job in --dry-run mode",
        );
        await executor.execute(SAMPLE_DRY_RUN_JOB);
        break;
      } else {
        console.warn("[cloud-agent] Poll error:", err instanceof Error ? err.message : String(err));
        backoffMs = nextBackoffMs(backoffMs);
      }
    }

    if (once || stopping) break;
    await new Promise((r) => setTimeout(r, backoffMs));
  }
}

if (require.main === module) {
  void main();
}
