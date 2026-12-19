import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import test from "node:test";
import { type AgentConfig, type AgentJob, CloudContractClient } from "../src/contract";
import { JobExecutor, type RemoteRunner } from "../src/executor";

// standards-ok: env-documented test-only E2E gate documented in cloud-agent/README.md
const E2E_ENABLED = process.env.CLOUD_AGENT_E2E === "1";

function useWslDocker(): boolean {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 3000 });
    return false;
  } catch {
    return true;
  }
}

function runShellSync(command: string, wsl: boolean): string {
  if (wsl) {
    return execFileSync("wsl", ["-d", "Ubuntu", "-u", "root", "--", "sh", "-c", command], {
      encoding: "utf8",
    }).trim();
  }
  return execFileSync("sh", ["-c", command], { encoding: "utf8" }).trim();
}

function createLoopbackRunner(wsl: boolean): RemoteRunner {
  return (_target, _sshKeyPath, command, onLine) =>
    new Promise((resolve, reject) => {
      const child = wsl
        ? spawn("wsl", ["-d", "Ubuntu", "-u", "root", "--", "sh", "-s"], {
            stdio: ["pipe", "pipe", "pipe"],
          })
        : spawn("sh", ["-s"], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => {
        const text = d.toString("utf8");
        stdout += text;
        for (const line of text.split(/\r?\n/)) {
          if (line.length > 0) onLine("stdout", line);
        }
      });
      child.stderr.on("data", (d: Buffer) => {
        const text = d.toString("utf8");
        stderr += text;
        for (const line of text.split(/\r?\n/)) {
          if (line.length > 0) onLine("stderr", line);
        }
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      child.stdin.write(`${command}\n`);
      child.stdin.end();
    });
}

test(
  "E2E smoke: provision_check -> deploy -> health gate -> swap -> rollback -> restart -> stop against real Docker",
  { skip: !E2E_ENABLED },
  async () => {
    const wsl = useWslDocker();
    const slug = `e2e-smoke-${Date.now()}`;
    const containerName = `perqz-${slug}`;
    const workDir = `/tmp/perqz-e2e-work-${slug}`;
    const proxyDir = `/tmp/perqz-e2e-proxy-${slug}`;
    const statuses: Array<{ status: string; result?: Record<string, unknown> }> = [];

    const client = new CloudContractClient(
      "http://127.0.0.1:0",
      "e2e-token",
      "srv-e2e",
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
      apiUrl: "http://127.0.0.1:0",
      agentToken: "e2e-token",
      serverId: "srv-e2e",
      sshKeyPath: "",
      pollMs: 5000,
      workDir,
      proxyDir,
      dryRun: false,
    };
    const baseRunner = createLoopbackRunner(wsl);
    const exec = new JobExecutor(cfg, client, baseRunner);

    const v1Job: AgentJob = {
      id: `job-${slug}-v1`,
      type: "deploy",
      project: {
        id: "proj-e2e",
        slug,
        sourceType: "image",
        buildPack: "dockerfile",
        imageRef: "nginx:alpine",
        port: 80,
      },
      deployment: { id: "dep-v1", commitSha: "v10000000001" },
      target: { host: "127.0.0.1", sshPort: 22, sshUser: "local" },
      env: [{ key: "E2E_SMOKE", value: "1", isSecret: false }],
      domains: [],
    };

    try {
      const check = await exec.execute({
        id: `check-${slug}`,
        type: "provision_check",
        target: v1Job.target,
        env: [],
        domains: [],
      });
      assert.equal(check.provision?.docker, true);

      // 1. Deploy v1 -> health gate -> swap
      await exec.execute(v1Job);
      const v1State = runShellSync(
        `docker inspect -f '{{.State.Running}}|{{.Config.Image}}' '${containerName}'`,
        wsl,
      );
      assert.equal(v1State, `true|perqz/${slug}:v10000000001`);

      // 2. Deploy v2 and force post-swap HTTP check to return 502 -> verify real rollback to v1!
      let postSwapPhase = false;
      const rollbackExec = new JobExecutor(cfg, client, async (target, key, cmd, onLine) => {
        if (cmd.includes(`docker rm -f '${containerName}'`)) {
          postSwapPhase = true;
        }
        if (postSwapPhase && cmd.includes("HTTP_CODE=") && !cmd.includes("127.0.0.1:10080")) {
          // Force post-swap live port probe failure, then allow rollback probe to succeed
          if (!statuses.some((s) => s.status === "running" && cmd.includes("v10000000001"))) {
            // On first 4 post-swap attempts (before rollback starts), simulate 502
            if (cmd.includes(":80/") && !rollbackStarted) {
              return { code: 0, stdout: "HTTP_CODE=502\n", stderr: "" };
            }
          }
        }
        if (cmd.includes(`perqz/${slug}:v10000000001`) && postSwapPhase) {
          rollbackStarted = true;
        }
        return baseRunner(target, key, cmd, onLine);
      });
      let rollbackStarted = false;

      await assert.rejects(
        () =>
          rollbackExec.execute({
            ...v1Job,
            id: `job-${slug}-v2`,
            deployment: { id: "dep-v2", commitSha: "v20000000002" },
          }),
        /failed HTTP health check/,
      );

      const failedV2 = statuses.filter((s) => s.status === "failed").pop();
      assert.equal(failedV2?.result?.phase, "swap");
      assert.equal(failedV2?.result?.rolledBack, true);

      const afterRollback = runShellSync(
        `docker inspect -f '{{.State.Running}}|{{.Config.Image}}' '${containerName}'`,
        wsl,
      );
      assert.equal(afterRollback, `true|perqz/${slug}:v10000000001`);

      // 3. Restart -> Stop
      await exec.execute({ ...v1Job, id: `restart-${slug}`, type: "restart" });
      assert.equal(
        runShellSync(`docker inspect -f '{{.State.Running}}' '${containerName}'`, wsl),
        "true",
      );

      await exec.execute({ ...v1Job, id: `stop-${slug}`, type: "stop" });
      assert.equal(
        runShellSync(`docker inspect -f '{{.State.Running}}' '${containerName}'`, wsl),
        "false",
      );
    } finally {
      runShellSync(
        `docker rm -f '${containerName}' >/dev/null 2>&1 || true; docker rmi 'perqz/${slug}:v10000000001' 'perqz/${slug}:v20000000002' >/dev/null 2>&1 || true; rm -rf '${workDir}' '${proxyDir}'`,
        wsl,
      );
    }
  },
);
