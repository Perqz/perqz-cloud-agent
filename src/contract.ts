// Perqz Cloud Job Contract v1: types, secret-redacting LogBatcher, and HTTP client.

export type JobType = "deploy" | "stop" | "restart" | "provision_check";
export type SourceType = "git" | "dockerfile" | "image" | "bundle";
export type BuildPack = "nixpacks" | "dockerfile" | "static" | "function";
export type LogStream = "stdout" | "stderr" | "system";
export type JobStatus = "running" | "done" | "failed";

export interface JobEnvVar {
  key: string;
  value: string;
  isSecret: boolean;
}

export interface AgentJob {
  id: string;
  type: JobType;
  project?: {
    id: string;
    slug: string;
    sourceType: SourceType;
    gitRepoUrl?: string | null;
    gitBranch?: string | null;
    buildPack: BuildPack;
    imageRef?: string | null;
    port?: number;
    memoryMb?: number;
    cpus?: number;
  };
  deployment?: {
    id: string;
    commitSha?: string | null;
    bundleUrl?: string | null;
  };
  target: {
    host: string;
    sshPort: number;
    sshUser: string;
  };
  env: JobEnvVar[];
  domains: Array<{ domain: string }>;
}

export interface ProvisionCheckResult {
  docker: boolean;
  dockerVersion: string | null;
  dockerWithoutSudo: boolean;
  git: boolean;
  caddy: boolean;
  diskFreeMb: number;
  ok: boolean;
}

export interface LogLine {
  seq: number;
  stream: LogStream;
  line: string;
  at: string;
}

export interface HeartbeatMetrics {
  cpu?: number;
  mem?: number;
  disk?: number;
  docker: boolean;
  proxy?: boolean;
  agentVersion?: string;
}

export interface AgentConfig {
  apiUrl: string;
  agentToken: string;
  serverId: string;
  sshKeyPath: string;
  pollMs: number;
  workDir: string;
  proxyDir: string;
  dryRun: boolean;
}

export class ContractHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ContractHttpError";
  }
}

export function redactSecrets(text: string, env: JobEnvVar[]): string {
  let out = text;
  for (const item of env) {
    if (item.isSecret && item.value) {
      out = out.split(item.value).join("[REDACTED]");
    }
  }
  return out;
}

export class LogBatcher {
  private seq = 1;
  private buffer: LogLine[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly jobId: string,
    private readonly secrets: JobEnvVar[],
    private readonly send: (jobId: string, lines: LogLine[]) => Promise<void>,
    private readonly flushIntervalMs = 1000,
    private readonly maxBatchSize = 50,
    private readonly maxBufferSize = 2000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
  }

  push(stream: LogStream, rawLine: string): void {
    const line = redactSecrets(rawLine, this.secrets);
    this.buffer.push({
      seq: this.seq++,
      stream,
      line,
      at: new Date().toISOString(),
    });
    if (this.buffer.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (this.buffer.length === 0) return;
      const batch = this.buffer.splice(0, this.buffer.length);
      try {
        await this.send(this.jobId, batch);
      } catch {
        // Re-queue failed lines at the front if transport is temporarily unavailable, bounded to maxBufferSize
        this.buffer.unshift(...batch);
        if (this.buffer.length > this.maxBufferSize) {
          this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
        }
      }
    });
    return this.flushing;
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export class CloudContractClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly apiUrl: string,
    private readonly agentToken: string,
    private readonly serverId: string,
    fetchImpl?: FetchLike,
  ) {
    this.baseUrl = apiUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async postJson<T>(
    path: string,
    body: unknown,
  ): Promise<{ status: number; data: T | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.agentToken}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 204) return { status: 204, data: null };
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new ContractHttpError(
        res.status,
        `HTTP ${res.status} on ${path}${msg ? `: ${msg.slice(0, 200)}` : ""}`,
      );
    }
    const data = (await res.json().catch(() => null)) as T | null;
    return { status: res.status, data };
  }

  async claim(): Promise<AgentJob | null> {
    const { status, data } = await this.postJson<Partial<AgentJob>>("/api/cloud/agent/claim", {
      serverId: this.serverId,
    });
    if (status === 204 || !data?.id) return null;
    return data as AgentJob;
  }

  async pushLogs(jobId: string, lines: LogLine[]): Promise<void> {
    if (lines.length === 0) return;
    await this.postJson(`/api/cloud/agent/jobs/${encodeURIComponent(jobId)}/logs`, { lines });
  }

  async updateStatus(
    jobId: string,
    status: JobStatus,
    result?: Record<string, unknown>,
  ): Promise<void> {
    await this.postJson(`/api/cloud/agent/jobs/${encodeURIComponent(jobId)}/status`, {
      status,
      ...(result ? { result } : {}),
    });
  }

  async heartbeat(metrics: HeartbeatMetrics): Promise<void> {
    await this.postJson("/api/cloud/agent/heartbeat", {
      serverId: this.serverId,
      metrics,
    });
  }
}
