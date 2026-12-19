import assert from "node:assert/strict";
import test from "node:test";
import { buildCommandPlan, detectBuildPack } from "../src/buildpacks/index";
import {
  type AgentConfig,
  type AgentJob,
  CloudContractClient,
  ContractHttpError,
  type LogLine,
  LogBatcher,
} from "../src/contract";
import {
  buildSshArgs,
  cleanupOldImagesCommand,
  collectRemoteMetrics,
  createSmartRunner,
  DEFAULT_SSH_KEX,
  isHealthyHttpResponse,
  isLocalTarget,
  JobExecutor,
  parseContainerInspect,
  parseHeartbeatMetricsOutput,
  parseProvisionCheckOutput,
  runWithTransportRetry,
} from "../src/executor";
import { AGENT_VERSION, hostMetrics, nextBackoffMs, SingleJobGuard } from "../src/index";
import {
  caddyRemoveCommands,
  DEFAULT_TLS_KEX,
  parseTlsGroupOutput,
  renderCaddySite,
  resolveTlsKex,
  tlsVerifyCommand,
} from "../src/proxy/caddy";

const SAMPLE_JOB: AgentJob = {
  id: "job-1",
  type: "deploy",
  project: {
    id: "proj-1",
    slug: "my-site",
    sourceType: "git",
    gitRepoUrl: "https://github.com/example/my-site.git",
    gitBranch: "main",
    buildPack: "dockerfile",
    port: 3000,
  },
  deployment: {
    id: "dep-1",
    commitSha: "abcdef1234567890",
  },
  target: {
    host: "10.0.0.5",
    sshPort: 22,
    sshUser: "deploy",
  },
  env: [
    { key: "PUBLIC_VAR", value: "hello", isSecret: false },
    { key: "DB_PASS", value: "secret_pw_999", isSecret: true },
  ],
  domains: [{ domain: "app.example.com" }],
};

test("detectBuildPack and buildCommandPlan handle dockerfile, nixpacks, static, and image", () => {
  assert.equal(detectBuildPack(undefined, ["Dockerfile"]), "dockerfile");
  assert.equal(detectBuildPack(undefined, ["package.json"]), "nixpacks");
  assert.equal(detectBuildPack(undefined, ["index.html"]), "static");
  assert.equal(detectBuildPack("static", ["Dockerfile"]), "static");

  const df = buildCommandPlan(SAMPLE_JOB, "/apps/my-site", "perqz/my-site:abcdef");
  assert.equal(df.buildPack, "dockerfile");
  assert.match(df.commands[0], /docker build/);

  const nix = buildCommandPlan(
    { ...SAMPLE_JOB, project: { ...SAMPLE_JOB.project!, buildPack: "nixpacks" } },
    "/apps/my-site",
    "perqz/my-site:abcdef",
  );
  assert.match(nix.commands[0], /nixpacks build/);

  const img = buildCommandPlan(
    {
      ...SAMPLE_JOB,
      project: { ...SAMPLE_JOB.project!, sourceType: "image", imageRef: "ghcr.io/org/app:v1" },
    },
    "/apps/my-site",
    "perqz/my-site:abcdef",
  );
  assert.match(img.commands[0], /docker pull/);
});

test("renderCaddySite builds HTTPS reverse proxy block", () => {
  const cfg = renderCaddySite(["app.example.com", "bad domain!"], 12345, "my-site");
  assert.match(cfg, /app\.example\.com \{/);
  assert.match(cfg, /reverse_proxy 127\.0\.0\.1:12345/);
  assert.doesNotMatch(cfg, /bad domain/);
});

test("LogBatcher preserves seq order, batches lines, and redacts secrets", async () => {
  const sent: LogLine[][] = [];
  const batcher = new LogBatcher(
    "job-1",
    SAMPLE_JOB.env,
    async (_id, lines) => {
      sent.push(lines);
    },
    5000,
    2,
  );
  batcher.push("stdout", "Starting with DB_PASS=secret_pw_999");
  batcher.push("stderr", "Still secret_pw_999 here");
  await batcher.stop();

  const flat = sent.flat();
  assert.equal(flat.length, 2);
  assert.deepEqual(
    flat.map((l) => l.seq),
    [1, 2],
  );
  assert.equal(flat[0].line, "Starting with DB_PASS=[REDACTED]");
  assert.equal(flat[1].line, "Still [REDACTED] here");
});

test("CloudContractClient sends Bearer auth and handles 200, 204, and 401", async () => {
  const calls: Array<{ url: string; auth: string | null; body: string }> = [];
  const client = new CloudContractClient(
    "https://cloud.perqz.example",
    "tok-123",
    "srv-1",
    async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({
        url: input,
        auth: headers.Authorization ?? null,
        body: String(init?.body ?? ""),
      });
      if (input.endsWith("/claim") && calls.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => SAMPLE_JOB,
          text: async () => "",
        };
      }
      if (input.endsWith("/claim") && calls.length === 2) {
        return { ok: true, status: 204, json: async () => null, text: async () => "" };
      }
      if (input.endsWith("/claim")) {
        return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
      }
      if (input.endsWith("/heartbeat")) {
        return { ok: false, status: 401, json: async () => null, text: async () => "Unauthorized" };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" };
    },
  );

  const job = await client.claim();
  assert.equal(job?.id, "job-1");
  assert.equal(calls[0].auth, "Bearer tok-123");

  const empty = await client.claim();
  assert.equal(empty, null);

  const missingId = await client.claim();
  assert.equal(missingId, null);

  await client.updateStatus("job-1", "running");
  await assert.rejects(
    () => client.heartbeat({ docker: true }),
    (err: unknown) => err instanceof ContractHttpError && err.status === 401,
  );
});

test("JobExecutor executes deploy, stop, restart, provision_check with status updates and dry-run", async () => {
  const statuses: string[] = [];
  const logLines: LogLine[] = [];
  const client = new CloudContractClient(
    "https://cloud.perqz.example",
    "tok",
    "srv-1",
    async (url, init) => {
      if (url.endsWith("/status")) {
        const parsed = JSON.parse(String(init?.body)) as { status: string };
        statuses.push(parsed.status);
      }
      if (url.endsWith("/logs")) {
        const parsed = JSON.parse(String(init?.body)) as { lines: LogLine[] };
        logLines.push(...parsed.lines);
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  );

  const commands: string[] = [];
  const cfg: AgentConfig = {
    apiUrl: "https://cloud.perqz.example",
    agentToken: "tok",
    serverId: "srv-1",
    sshKeyPath: "/tmp/key",
    pollMs: 5000,
    workDir: "/var/lib/perqz-cloud/apps",
    proxyDir: "/etc/caddy/sites",
    dryRun: false,
  };

  const exec = new JobExecutor(
    cfg,
    client,
    async (_t, _k, cmd) => {
      commands.push(cmd);
      if (cmd.includes("docker inspect")) {
        return { code: 0, stdout: "true|false|0\n", stderr: "" };
      }
      if (cmd.includes("HTTP_CODE=")) {
        return { code: 0, stdout: "HTTP_CODE=200\n", stderr: "" };
      }
      if (cmd.includes("DOCKER_OK")) {
        return {
          code: 0,
          stdout:
            "DOCKER_OK\nDOCKER_VERSION=Docker version 27.1.1\nDOCKER_NO_SUDO_OK\nGIT_OK\nCADDY_OK\nDISK_FREE_MB=42000\n",
          stderr: "",
        };
      }
      return { code: 0, stdout: "ok\n", stderr: "" };
    },
    async () => undefined,
  );

  await exec.execute(SAMPLE_JOB);
  assert.deepEqual(statuses, ["running", "done"]);
  assert.ok(commands.some((c) => c.includes("docker build")));
  const nextRunIdx = commands.findIndex((c) =>
    c.includes("docker run -d --name 'perqz-my-site-next-"),
  );
  const liveRmIdx = commands.findIndex((c) => c.includes("docker rm -f 'perqz-my-site'"));
  const liveRunIdx = commands.findIndex((c) => c.includes("docker run -d --name 'perqz-my-site' "));
  assert.ok(nextRunIdx >= 0 && liveRmIdx > nextRunIdx && liveRunIdx > liveRmIdx);
  assert.ok(commands.some((c) => c.includes("caddy reload")));
  assert.ok(logLines.every((l) => !l.line.includes("secret_pw_999")));

  await exec.execute({ ...SAMPLE_JOB, id: "job-2", type: "stop" });
  assert.ok(commands.some((c) => c.includes("docker stop 'perqz-my-site'")));

  await exec.execute({ ...SAMPLE_JOB, id: "job-2b", type: "restart" });
  assert.ok(commands.some((c) => c.includes("docker restart 'perqz-my-site'")));

  const check = await exec.execute({
    id: "job-3",
    type: "provision_check",
    target: SAMPLE_JOB.target,
    env: [],
    domains: [],
  });
  assert.deepEqual(check.provision, {
    docker: true,
    dockerVersion: "Docker version 27.1.1",
    dockerWithoutSudo: true,
    git: true,
    caddy: true,
    diskFreeMb: 42000,
    ok: true,
  });

  // Dry-run executes cleanly without touching remote runner
  const dryExec = new JobExecutor({ ...cfg, dryRun: true }, client);
  await dryExec.execute(SAMPLE_JOB);
});

test("parseProvisionCheckOutput parses tool availability, docker version, sudo, and disk space", () => {
  assert.deepEqual(
    parseProvisionCheckOutput(
      "DOCKER_OK\nDOCKER_VERSION=Docker version 27.1.1\nDOCKER_NO_SUDO_OK\nGIT_OK\nCADDY_OK\nDISK_FREE_MB=15360\n",
    ),
    {
      docker: true,
      dockerVersion: "Docker version 27.1.1",
      dockerWithoutSudo: true,
      git: true,
      caddy: true,
      diskFreeMb: 15360,
      ok: true,
    },
  );
  assert.deepEqual(
    parseProvisionCheckOutput(
      "DOCKER_OK\nDOCKER_VERSION=Docker version 27.1.1\nDOCKER_SUDO_REQUIRED\nGIT_OK\nCADDY_OK\nDISK_FREE_MB=500\n",
    ),
    {
      docker: true,
      dockerVersion: "Docker version 27.1.1",
      dockerWithoutSudo: false,
      git: true,
      caddy: true,
      diskFreeMb: 500,
      ok: false,
    },
  );
  assert.deepEqual(parseProvisionCheckOutput("DOCKER_MISSING\nGIT_MISSING\nCADDY_MISSING\n"), {
    docker: false,
    dockerVersion: null,
    dockerWithoutSudo: false,
    git: false,
    caddy: false,
    diskFreeMb: 0,
    ok: false,
  });
});

test("parseHeartbeatMetricsOutput and collectRemoteMetrics handle full, partial, and error cases", async () => {
  assert.deepEqual(
    parseHeartbeatMetricsOutput("CPU_PCT=42\nMEM_PCT=64\nDISK_FREE_MB=20480\nDOCKER_OK\n"),
    { cpu: 42, mem: 64, disk: 20480, docker: true },
  );
  assert.deepEqual(parseHeartbeatMetricsOutput("MEM_PCT=40\nDOCKER_MISSING\n"), {
    mem: 40,
    docker: false,
  });

  const okMetrics = await collectRemoteMetrics(
    SAMPLE_JOB.target,
    "/tmp/key",
    "/var/lib/perqz-cloud/apps",
    async () => ({
      code: 0,
      stdout: "CPU_PCT=55\nMEM_PCT=32\nDISK_FREE_MB=9999\nDOCKER_OK\n",
      stderr: "",
    }),
  );
  assert.deepEqual(okMetrics, { cpu: 55, mem: 32, disk: 9999, docker: true });

  const failMetrics = await collectRemoteMetrics(
    SAMPLE_JOB.target,
    "/tmp/key",
    "/var/lib/perqz-cloud/apps",
    async () => {
      throw new Error("ssh unreachable");
    },
  );
  assert.deepEqual(failMetrics, { docker: false });
});

test("health-check helpers distinguish healthy, unhealthy, and no-port responses", () => {
  assert.deepEqual(parseContainerInspect("true|false|0|healthy\n"), {
    running: true,
    restarting: false,
    exitCode: 0,
    healthStatus: "healthy",
  });
  assert.deepEqual(parseContainerInspect("false|true|137|unhealthy\n"), {
    running: false,
    restarting: true,
    exitCode: 137,
    healthStatus: "unhealthy",
  });
  assert.equal(isHealthyHttpResponse("HTTP_CODE=200\n"), true);
  assert.equal(isHealthyHttpResponse("HTTP_CODE=302\n"), true);
  assert.equal(isHealthyHttpResponse("HTTP_CODE=502\n"), false);
  assert.equal(isHealthyHttpResponse("HTTP_SKIP\n"), true);
});

test("JobExecutor keeps previous container running and captures redacted logs when health check fails", async () => {
  const statuses: Array<{ status: string; result?: Record<string, unknown> }> = [];
  const logLines: LogLine[] = [];
  const client = new CloudContractClient(
    "https://cloud.perqz.example",
    "tok",
    "srv-1",
    async (url, init) => {
      if (url.endsWith("/status")) {
        statuses.push(
          JSON.parse(String(init?.body)) as { status: string; result?: Record<string, unknown> },
        );
      }
      if (url.endsWith("/logs")) {
        logLines.push(...(JSON.parse(String(init?.body)) as { lines: LogLine[] }).lines);
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  );
  const cfg: AgentConfig = {
    apiUrl: "https://cloud.perqz.example",
    agentToken: "tok",
    serverId: "srv-1",
    sshKeyPath: "/tmp/key",
    pollMs: 5000,
    workDir: "/var/lib/perqz-cloud/apps",
    proxyDir: "/etc/caddy/sites",
    dryRun: false,
  };

  const cmds: string[] = [];
  const exec = new JobExecutor(
    cfg,
    client,
    async (_t, _k, cmd) => {
      cmds.push(cmd);
      if (cmd.includes("docker inspect")) {
        return { code: 0, stdout: "true|false|0|none\n", stderr: "" };
      }
      if (cmd.includes("HTTP_CODE=")) {
        return { code: 0, stdout: "HTTP_CODE=502\n", stderr: "" };
      }
      if (cmd.includes("docker logs --tail 200")) {
        return { code: 0, stdout: "Fatal crash with secret_pw_999\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    async () => undefined,
  );

  await assert.rejects(() => exec.execute(SAMPLE_JOB), /failed HTTP health check/);
  assert.equal(statuses[0]?.status, "running");
  assert.equal(statuses[1]?.status, "failed");
  assert.equal(statuses[1]?.result?.phase, "health_check");
  assert.equal(statuses[1]?.result?.exitCode, 1);
  // Old live container must NOT be removed when staging health check fails
  assert.equal(
    cmds.some((c) => c.includes("docker rm -f 'perqz-my-site'")),
    false,
  );
  // Staging container must be cleaned up and its logs captured without leaking secrets
  assert.ok(cmds.some((c) => c.includes("docker rm -f 'perqz-my-site-next-")));
  assert.ok(cmds.some((c) => c.includes("docker logs --tail 200")));
  assert.ok(
    logLines.some((l) => l.line.includes("[REDACTED]") && !l.line.includes("secret_pw_999")),
  );
});

test("hostMetrics computes bounded CPU utilization, memory %, disk, and docker state", () => {
  const m = hostMetrics({
    load1: 2.0,
    cpuCount: 4,
    totalMem: 1000,
    freeMem: 250,
    diskFreeMb: 8192,
    dockerAlive: false,
  });
  assert.deepEqual(m, { cpu: 50, mem: 75, disk: 8192, docker: false, agentVersion: AGENT_VERSION });

  const clamped = hostMetrics({
    load1: 16,
    cpuCount: 4,
    totalMem: 1000,
    freeMem: 0,
    diskFreeMb: 100,
    dockerAlive: true,
  });
  assert.equal(clamped.cpu, 100);
  assert.equal(clamped.docker, true);
});

test("runWithTransportRetry retries only SSH/transport errors with bounded backoff", async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const recovered = await runWithTransportRetry(
    async () => {
      attempts++;
      if (attempts < 3) return { code: 255, stdout: "", stderr: "Connection reset" };
      return { code: 0, stdout: "ok", stderr: "" };
    },
    { baseDelayMs: 500, sleep: async (ms) => void sleeps.push(ms) },
  );
  assert.equal(recovered.code, 0);
  assert.deepEqual(sleeps, [500, 1000]);

  let buildAttempts = 0;
  const buildFail = await runWithTransportRetry(
    async () => {
      buildAttempts++;
      return { code: 1, stdout: "", stderr: "docker build failed" };
    },
    { baseDelayMs: 500, sleep: async () => undefined },
  );
  assert.equal(buildFail.code, 1);
  assert.equal(buildAttempts, 1);

  assert.equal(nextBackoffMs(5000), 10000);
  assert.equal(nextBackoffMs(40000), 60000);
});

test("JobExecutor deploy emits expected buildPack and container replacement sequence", async () => {
  const client = new CloudContractClient(
    "https://cloud.perqz.example",
    "tok",
    "srv-1",
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => "",
    }),
  );
  const cfg: AgentConfig = {
    apiUrl: "https://cloud.perqz.example",
    agentToken: "tok",
    serverId: "srv-1",
    sshKeyPath: "/tmp/key",
    pollMs: 5000,
    workDir: "/var/lib/perqz-cloud/apps",
    proxyDir: "/etc/caddy/sites",
    dryRun: false,
  };

  for (const variant of [
    {
      name: "nixpacks",
      sourceType: "git" as const,
      buildPack: "nixpacks" as const,
      expectCmd: "nixpacks build",
    },
    {
      name: "dockerfile",
      sourceType: "git" as const,
      buildPack: "dockerfile" as const,
      expectCmd: "docker build -t",
    },
    {
      name: "static",
      sourceType: "git" as const,
      buildPack: "static" as const,
      expectCmd: ".Dockerfile.perqz-static",
    },
    {
      name: "image",
      sourceType: "image" as const,
      buildPack: "dockerfile" as const,
      imageRef: "ghcr.io/perqz/app:1.0.0",
      expectCmd: "docker pull 'ghcr.io/perqz/app:1.0.0'",
    },
  ]) {
    const cmds: string[] = [];
    const exec = new JobExecutor(
      cfg,
      client,
      async (_t, _k, cmd) => {
        cmds.push(cmd);
        if (cmd.includes("docker inspect")) {
          return { code: 0, stdout: "true|false|0\n", stderr: "" };
        }
        if (cmd.includes("HTTP_CODE=")) {
          return { code: 0, stdout: "HTTP_CODE=200\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      async () => undefined,
    );
    await exec.execute({
      ...SAMPLE_JOB,
      id: `job-${variant.name}`,
      project: {
        ...SAMPLE_JOB.project!,
        slug: `app-${variant.name}`,
        sourceType: variant.sourceType,
        buildPack: variant.buildPack,
        imageRef: variant.imageRef,
      },
    });
    assert.ok(
      cmds.some((c) => c.includes(variant.expectCmd)),
      `${variant.name} build cmd`,
    );
    const rmIdx = cmds.findIndex((c) => c.includes(`docker rm -f 'perqz-app-${variant.name}'`));
    const runIdx = cmds.findIndex((c) =>
      c.includes(`docker run -d --name 'perqz-app-${variant.name}'`),
    );
    assert.ok(rmIdx >= 0 && runIdx > rmIdx, `${variant.name} replaces container before run`);
  }
});

test("JobExecutor rolls back to previous image on post-swap health failure and cleans up on stop", async () => {
  const statuses: Array<{ status: string; result?: Record<string, unknown> }> = [];
  const client = new CloudContractClient(
    "https://cloud.perqz.example",
    "tok",
    "srv-1",
    async (url, init) => {
      if (url.endsWith("/status")) {
        statuses.push(
          JSON.parse(String(init?.body)) as { status: string; result?: Record<string, unknown> },
        );
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  );
  const cfg: AgentConfig = {
    apiUrl: "https://cloud.perqz.example",
    agentToken: "tok",
    serverId: "srv-1",
    sshKeyPath: "/tmp/key",
    pollMs: 5000,
    workDir: "/var/lib/perqz-cloud/apps",
    proxyDir: "/etc/caddy/sites",
    dryRun: false,
  };

  const cmds: string[] = [];
  let httpCalls = 0;
  const exec = new JobExecutor(
    cfg,
    client,
    async (_t, _k, cmd) => {
      cmds.push(cmd);
      if (cmd.includes("{{.Config.Image}}")) {
        return { code: 0, stdout: "perqz/my-site:prev123\n", stderr: "" };
      }
      if (cmd.includes("docker inspect")) {
        return { code: 0, stdout: "true|false|0|none\n", stderr: "" };
      }
      if (cmd.includes("HTTP_CODE=")) {
        httpCalls++;
        // Call 1 = staging pre-check (200), Calls 2..5 = post-swap check (502), Call 6 = rollback check (200)
        return {
          code: 0,
          stdout: httpCalls >= 2 && httpCalls <= 5 ? "HTTP_CODE=502\n" : "HTTP_CODE=200\n",
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    async () => undefined,
  );

  await assert.rejects(() => exec.execute(SAMPLE_JOB), /failed HTTP health check/);
  const failed = statuses.find((s) => s.status === "failed");
  assert.equal(failed?.result?.phase, "swap");
  assert.equal(failed?.result?.rolledBack, true);
  assert.ok(cmds.some((c) => c.includes("perqz/my-site:prev123")));

  // stop removes Caddy site and prunes old images
  const stopCmds: string[] = [];
  const stopExec = new JobExecutor(
    cfg,
    client,
    async (_t, _k, cmd) => {
      stopCmds.push(cmd);
      return { code: 0, stdout: "", stderr: "" };
    },
    async () => undefined,
  );
  await stopExec.execute({ ...SAMPLE_JOB, id: "job-stop", type: "stop" });
  assert.ok(stopCmds.some((c) => c.includes("/etc/caddy/sites/my-site.caddy")));
  assert.ok(stopCmds.some((c) => c.includes(cleanupOldImagesCommand("my-site", 2))));
  assert.equal(caddyRemoveCommands("/etc/caddy/sites", "my-site").length, 2);
});

test("SingleJobGuard prevents concurrent claims and LogBatcher bounds failed buffer", async () => {
  const guard = new SingleJobGuard();
  let releaseFirst!: () => void;
  const first = guard.runExclusive(
    () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve("first-done");
      }),
  );
  assert.equal(guard.isBusy, true);
  const second = await guard.runExclusive(async () => "should-skip");
  assert.equal(second.skipped, true);
  releaseFirst();
  assert.deepEqual(await first, { skipped: false, value: "first-done" });
  assert.equal(guard.isBusy, false);

  const bounded = new LogBatcher(
    "job-bound",
    [],
    async () => {
      throw new Error("offline");
    },
    60_000,
    50,
    5,
  );
  for (let i = 0; i < 10; i++) bounded.push("stdout", `line-${i}`);
  await bounded.flush();
  await bounded.stop();
});

test("buildSshArgs prefers PQC-hybrid KEX first with classical fallback last and supports CLOUD_AGENT_SSH_KEX override", () => {
  const args = buildSshArgs(SAMPLE_JOB.target, "/tmp/key", "echo ok");
  const kexOpt = args.find((a) => a.startsWith("KexAlgorithms="));
  assert.equal(kexOpt, `KexAlgorithms=${DEFAULT_SSH_KEX}`);
  const algos = kexOpt!.replace("KexAlgorithms=", "").split(",");
  assert.deepEqual(algos, [
    "mlkem768x25519-sha256",
    "sntrup761x25519-sha512@openssh.com",
    "curve25519-sha256",
  ]);
  assert.equal(algos[algos.length - 1], "curve25519-sha256");

  const custom = buildSshArgs(SAMPLE_JOB.target, "/tmp/key", "echo ok", "curve25519-sha256");
  assert.ok(custom.includes("KexAlgorithms=curve25519-sha256"));
});

test("renderCaddySite emits on_demand TLS directive when enabled", () => {
  const site = renderCaddySite(["demo.apps.perqz.in"], 3000, "demo-site", undefined, true);
  assert.match(site, /on_demand/);
  assert.match(site, /demo\.apps\.perqz\.in/);
});

test("renderCaddySite emits PQC-hybrid TLS KEX first with classical fallback last and validates overrides", () => {
  const site = renderCaddySite(["app.example.com"], 3000, "my-site");
  // Stock Caddy rejects `key_exchange_algorithms`; by default a named site auto-certs with no tls block.
  assert.doesNotMatch(site, /key_exchange_algorithms/);
  assert.doesNotMatch(site, /\btls \{/);

  const kexSite = renderCaddySite(["app.example.com"], 3000, "my-site", "x25519mlkem768 x25519");
  assert.match(kexSite, /key_exchange_algorithms x25519mlkem768 x25519/);

  const groups = resolveTlsKex().split(" ");
  assert.equal(groups[0], "x25519mlkem768");
  assert.equal(groups[groups.length - 1], "x25519");

  assert.equal(resolveTlsKex("x25519mlkem768 p256"), "x25519mlkem768 p256");
  assert.equal(resolveTlsKex("invalid; { inject }"), DEFAULT_TLS_KEX);
  assert.equal(resolveTlsKex("   "), DEFAULT_TLS_KEX);

  const cmd = tlsVerifyCommand("app.example.com");
  assert.match(cmd, /openssl s_client/);
  assert.deepEqual(
    parseTlsGroupOutput("Protocol  : TLSv1.3\nServer Temp Key: X25519MLKEM768, 1216 bits\n"),
    { group: "X25519MLKEM768", pqcHybrid: true, protocol: "TLSv1.3" },
  );
  assert.deepEqual(
    parseTlsGroupOutput("Protocol  : TLSv1.3\nServer Temp Key: X25519, 253 bits\n"),
    { group: "X25519", pqcHybrid: false, protocol: "TLSv1.3" },
  );
});

test("JobExecutor handles bundle sourceType by fetching tarball, extracting, and building static image", async () => {
  const commands: string[] = [];
  const statuses: Array<{ status: string; result?: Record<string, unknown> }> = [];
  const client = {
    async updateStatus(
      _id: string,
      status: "running" | "done" | "failed",
      result?: Record<string, unknown>,
    ) {
      statuses.push({ status, result });
    },
    async streamLogs() {},
  } as unknown as CloudContractClient;

  const exec = new JobExecutor(
    {
      apiUrl: "https://api.example.com",
      agentToken: "tok",
      serverId: "srv-1",
      sshKeyPath: "/tmp/key",
      pollMs: 5000,
      workDir: "/opt/perqz/apps",
      proxyDir: "/etc/caddy/sites",
      dryRun: false,
    },
    client,
    async (_t, _k, cmd) => {
      commands.push(cmd);
      if (cmd.includes("docker inspect")) return { code: 0, stdout: "true|false|0\n", stderr: "" };
      if (cmd.includes("HTTP_CODE=")) return { code: 0, stdout: "HTTP_CODE=200\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  );

  const bundleJob: AgentJob = {
    ...SAMPLE_JOB,
    project: {
      id: "proj-bundle",
      slug: "my-static-app",
      sourceType: "bundle",
      buildPack: "static",
    },
    deployment: {
      id: "dep-bundle-1",
      bundleUrl: "https://storage.example.com/signed/bundle.tar.gz?token=abc",
    },
    domains: [{ domain: "my-static-app.apps.perqz.in" }],
  };

  await exec.execute(bundleJob);
  assert.ok(commands.some((c) => c.includes("curl -fsSL") && c.includes("tar -xzf")));
  assert.ok(commands.some((c) => c.includes(".Dockerfile.perqz-static")));
  assert.ok(commands.some((c) => c.includes("my-static-app.apps.perqz.in")));
  assert.equal(statuses[statuses.length - 1]?.status, "done");
});

test("JobExecutor applies per-project memoryMb, cpus, and port on dockerfile and image deploys", async () => {
  const commands: string[] = [];
  const client = {
    async updateStatus() {},
    async streamLogs() {},
  } as unknown as CloudContractClient;

  const exec = new JobExecutor(
    {
      apiUrl: "https://api.example.com",
      agentToken: "tok",
      serverId: "srv-1",
      sshKeyPath: "/tmp/key",
      pollMs: 5000,
      workDir: "/opt/perqz/apps",
      proxyDir: "/etc/caddy/sites",
      dryRun: false,
    },
    client,
    async (_t, _k, cmd) => {
      commands.push(cmd);
      if (cmd.includes("docker inspect")) return { code: 0, stdout: "true|false|0\n", stderr: "" };
      if (cmd.includes("HTTP_CODE=")) return { code: 0, stdout: "HTTP_CODE=200\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  );

  await exec.execute({
    ...SAMPLE_JOB,
    project: {
      id: "proj-custom",
      slug: "custom-api",
      sourceType: "image",
      buildPack: "dockerfile",
      imageRef: "ghcr.io/perqz/api:v1",
      port: 8080,
      memoryMb: 2048,
      cpus: 2,
    },
    deployment: { id: "dep-custom-1" },
    domains: [{ domain: "custom-api.apps.perqz.in" }],
  });

  assert.ok(commands.some((c) => c.includes("docker pull 'ghcr.io/perqz/api:v1'")));
  assert.ok(
    commands.some(
      (c) => c.includes("--memory 2048m --cpus 2 --pids-limit 256") && c.includes(":8080"),
    ),
  );
});

test("createSmartRunner routes 127.0.0.1/localhost to localRunner and remote hosts to sshRunner", async () => {
  assert.equal(isLocalTarget("127.0.0.1"), true);
  assert.equal(isLocalTarget("localhost"), true);
  assert.equal(isLocalTarget("10.0.0.5"), false);

  const calls: string[] = [];
  const runner = createSmartRunner(
    async (t) => {
      calls.push(`local:${t.host}`);
      return { code: 0, stdout: "ok", stderr: "" };
    },
    async (t) => {
      calls.push(`ssh:${t.host}`);
      return { code: 0, stdout: "ok", stderr: "" };
    },
  );
  await runner({ host: "127.0.0.1", sshPort: 22, sshUser: "ec2-user" }, "/k", "echo 1", () => {});
  await runner({ host: "localhost", sshPort: 22, sshUser: "ec2-user" }, "/k", "echo 1", () => {});
  await runner(
    { host: "203.0.113.10", sshPort: 22, sshUser: "ec2-user" },
    "/k",
    "echo 1",
    () => {},
  );
  assert.deepEqual(calls, ["local:127.0.0.1", "local:localhost", "ssh:203.0.113.10"]);
});
