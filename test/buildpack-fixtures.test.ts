import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { buildCommandPlan, detectBuildPack } from "../src/buildpacks/index";
import type { AgentJob } from "../src/contract";

const FIXTURES_DIR = resolve(__dirname, "../../..", "examples", "cloud-apps");

function makeJob(slug: string, buildPack: "static" | "nixpacks" | "dockerfile"): AgentJob {
  return {
    id: `fixture-${slug}`,
    type: "deploy",
    project: {
      id: `proj-${slug}`,
      slug,
      sourceType: "git",
      gitRepoUrl: `https://github.com/example/${slug}.git`,
      gitBranch: "main",
      buildPack,
    },
    deployment: { id: `dep-${slug}`, commitSha: "abc123def456" },
    target: { host: "127.0.0.1", sshPort: 22, sshUser: "deploy" },
    env: [],
    domains: [],
  };
}

test("examples/cloud-apps fixtures resolve to expected buildPacks and BuildPlans", () => {
  const cases = [
    {
      dir: "static-site",
      expectedPack: "static" as const,
      expectedPort: 80,
      expectedCmdMatch: /\.Dockerfile\.perqz-static/,
    },
    {
      dir: "node-service",
      expectedPack: "nixpacks" as const,
      expectedPort: 3000,
      expectedCmdMatch: /nixpacks build/,
    },
    {
      dir: "nextjs-stub",
      expectedPack: "dockerfile" as const,
      expectedPort: 3000,
      expectedCmdMatch: /docker build -t/,
    },
  ];

  for (const c of cases) {
    const files = readdirSync(resolve(FIXTURES_DIR, c.dir));
    const detected = detectBuildPack(undefined, files);
    assert.equal(detected, c.expectedPack, `${c.dir} buildPack`);

    const plan = buildCommandPlan(
      makeJob(c.dir, detected),
      `/apps/${c.dir}`,
      `perqz/${c.dir}:abc123`,
    );
    assert.equal(plan.buildPack, c.expectedPack);
    assert.equal(plan.defaultPort, c.expectedPort);
    assert.match(plan.commands[0], c.expectedCmdMatch);
  }
});
