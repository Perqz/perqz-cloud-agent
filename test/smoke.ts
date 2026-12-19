// Dry-run staging smoke harness: drives a mock HTTP contract through
// claim -> deploy -> health probe -> atomic swap -> forced-failure rollback.
// Exits 0 on full pass, non-zero on any gap.

import assert from "node:assert/strict";
import { type AgentConfig, type AgentJob, CloudContractClient } from "../src/contract";
import { JobExecutor } from "../src/executor";

async function runSmoke(): Promise<void> {
  const queue: AgentJob[] = [
    {
      id: "smoke-job-v1",
      type: "deploy",
      project: {
        id: "proj-smoke",
        slug: "smoke-app",
        sourceType: "image",
        buildPack: "dockerfile",
        imageRef: "ghcr.io/perqz/smoke:v1",
        port: 3000,
      },
      deployment: { id: "dep-v1", commitSha: "aaaa1111bbbb" },
      target: { host: "127.0.0.1", sshPort: 22, sshUser: "deploy" },
      env: [{ key: "APP_SECRET", value: "smoke-secret-value", isSecret: true }],
      domains: [{ domain: "smoke.example.com" }],
    },
    {
      id: "smoke-job-v2",
      type: "deploy",
      project: {
        id: "proj-smoke",
        slug: "smoke-app",
        sourceType: "image",
        buildPack: "dockerfile",
        imageRef: "ghcr.io/perqz/smoke:v2",
        port: 3000,
      },
      deployment: { id: "dep-v2", commitSha: "cccc2222dddd" },
      target: { host: "127.0.0.1", sshPort: 22, sshUser: "deploy" },
      env: [{ key: "APP_SECRET", value: "smoke-secret-value", isSecret: true }],
      domains: [{ domain: "smoke.example.com" }],
    },
  ];

  const statuses: Array<{ jobId: string; status: string; result?: Record<string, unknown> }> = [];
  const logs: string[] = [];

  const client = new CloudContractClient(
    "https://mock.perqz.local",
    "smoke-token",
    "srv-smoke",
    async (url, init) => {
      if (url.endsWith("/claim")) {
        const next = queue.shift();
        if (!next) return { ok: true, status: 204, json: async () => null, text: async () => "" };
        return { ok: true, status: 200, json: async () => next, text: async () => "" };
      }
      if (url.endsWith("/status")) {
        const jobId = url.split("/").slice(-2)[0];
        const body = JSON.parse(String(init?.body)) as {
          status: string;
          result?: Record<string, unknown>;
        };
        statuses.push({ jobId, ...body });
      }
      if (url.endsWith("/logs")) {
        const body = JSON.parse(String(init?.body)) as { lines: Array<{ line: string }> };
        logs.push(...body.lines.map((l) => l.line));
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" };
    },
  );

  const cfg: AgentConfig = {
    apiUrl: "https://mock.perqz.local",
    agentToken: "smoke-token",
    serverId: "srv-smoke",
    sshKeyPath: "/tmp/smoke-key",
    pollMs: 5000,
    workDir: "/var/lib/perqz-cloud/apps",
    proxyDir: "/etc/caddy/sites",
    dryRun: false,
  };

  let liveImage = "";
  let inV2PostSwap = false;
  let v2HttpAttempts = 0;

  const exec = new JobExecutor(
    cfg,
    client,
    async (_t, _k, cmd) => {
      if (cmd.includes("{{.Config.Image}}")) {
        return { code: 0, stdout: liveImage ? `${liveImage}\n` : "", stderr: "" };
      }
      if (cmd.includes("docker run -d --name 'perqz-smoke-app' ")) {
        const parts = cmd.trim().split(/\s+/);
        const img = parts[parts.length - 1].replace(/^'|'$/g, "");
        if (img.includes("cccc2222dddd")) {
          inV2PostSwap = true;
        } else if (inV2PostSwap) {
          inV2PostSwap = false;
        }
        liveImage = img;
      }
      if (cmd.includes("docker inspect")) {
        return { code: 0, stdout: "true|false|0|none\n", stderr: "" };
      }
      if (cmd.includes("HTTP_CODE=")) {
        if (inV2PostSwap && cmd.includes(":3000/") && v2HttpAttempts < 4) {
          v2HttpAttempts++;
          return { code: 0, stdout: "HTTP_CODE=502\n", stderr: "" };
        }
        return { code: 0, stdout: "HTTP_CODE=200\n", stderr: "" };
      }
      if (cmd.includes("docker logs --tail 200")) {
        return { code: 0, stdout: "boot error with smoke-secret-value\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    async () => undefined,
  );

  // 1. Claim + deploy v1
  const job1 = await client.claim();
  assert.equal(job1?.id, "smoke-job-v1");
  await exec.execute(job1!);
  assert.equal(liveImage, "perqz/smoke-app:aaaa1111bbbb");

  // 2. Claim + deploy v2 (forced post-swap failure -> automatic rollback to v1)
  const job2 = await client.claim();
  assert.equal(job2?.id, "smoke-job-v2");
  await assert.rejects(() => exec.execute(job2!), /failed HTTP health check/);

  // 3. Empty queue returns null
  assert.equal(await client.claim(), null);

  // Verify statuses, rollback, and secret redaction
  const v1Done = statuses.find((s) => s.jobId === "smoke-job-v1" && s.status === "done");
  assert.ok(v1Done, "v1 deploy must reach done");

  const v2Failed = statuses.find((s) => s.jobId === "smoke-job-v2" && s.status === "failed");
  assert.equal(v2Failed?.result?.phase, "swap");
  assert.equal(v2Failed?.result?.rolledBack, true);
  assert.equal(liveImage, "perqz/smoke-app:aaaa1111bbbb", "live image must be rolled back to v1");
  assert.ok(
    logs.some((l) => l.includes("[REDACTED]") && !l.includes("smoke-secret-value")),
    "secrets must be redacted from captured logs",
  );

  console.log("cloud-agent smoke harness: claim -> deploy -> health -> swap -> rollback PASSED");
}

runSmoke().catch((err) => {
  console.error("cloud-agent smoke harness FAILED:", err);
  process.exit(1);
});
