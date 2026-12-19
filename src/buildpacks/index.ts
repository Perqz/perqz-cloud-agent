// Buildpack detection and build command plans for Perqz Cloud deployments.

import type { AgentJob, BuildPack } from "../contract";

export interface BuildPlan {
  buildPack: BuildPack;
  commands: string[];
  defaultPort: number;
}

/**
 * Resolve which buildpack to use, falling back to repo inspection (`filesPresent`)
 * when an explicit pack is not provided or needs verification.
 */
export function detectBuildPack(
  explicit?: BuildPack | null,
  filesPresent: string[] = [],
): BuildPack {
  if (
    explicit === "nixpacks" ||
    explicit === "dockerfile" ||
    explicit === "static" ||
    explicit === "function"
  ) {
    return explicit;
  }
  const normalized = new Set(filesPresent.map((f) => f.toLowerCase()));
  if (normalized.has("dockerfile")) return "dockerfile";
  if (
    normalized.has("package.json") ||
    normalized.has("requirements.txt") ||
    normalized.has("go.mod")
  ) {
    return "nixpacks";
  }
  return "static";
}

/** Build the ordered shell commands executed in `appDir` on the target host. */
export function buildCommandPlan(job: AgentJob, appDir: string, imageTag: string): BuildPlan {
  const project = job.project;
  if (!project) throw new Error("buildCommandPlan requires job.project");

  if (project.sourceType === "image") {
    const imageRef = project.imageRef?.trim();
    if (!imageRef) throw new Error("image sourceType requires project.imageRef");
    return {
      buildPack: project.buildPack,
      commands: [
        `docker pull ${shellQuote(imageRef)}`,
        `docker tag ${shellQuote(imageRef)} ${shellQuote(imageTag)}`,
      ],
      defaultPort: project.port ?? 3000,
    };
  }

  const pack = detectBuildPack(project.buildPack);
  if (pack === "dockerfile") {
    return {
      buildPack: "dockerfile",
      commands: [`cd ${shellQuote(appDir)} && docker build -t ${shellQuote(imageTag)} .`],
      defaultPort: project.port ?? 3000,
    };
  }

  if (pack === "nixpacks") {
    return {
      buildPack: "nixpacks",
      commands: [`cd ${shellQuote(appDir)} && nixpacks build . --name ${shellQuote(imageTag)}`],
      defaultPort: project.port ?? 3000,
    };
  }

  if (pack === "function") {
    const fnRunner = [
      'import http from "node:http";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'const candidates = ["index.mjs", "index.js", "handler.mjs", "handler.js"];',
      "let fn = null;",
      "for (const file of candidates) {",
      "  const full = path.join(process.cwd(), file);",
      "  if (!fs.existsSync(full)) continue;",
      "  const mod = await import(pathToFileURL(full).href);",
      '  fn = typeof mod.default === "function" ? mod.default : typeof mod.handler === "function" ? mod.handler : typeof mod === "function" ? mod : null;',
      "  if (fn) break;",
      "}",
      "const port = Number(process.env.PORT || 3000);",
      "http.createServer(async (req, res) => {",
      '  if (req.url === "/_health") { res.writeHead(200, {"content-type":"application/json"}); res.end(JSON.stringify({ ok: true, runtime: "perqz-function" })); return; }',
      '  if (!fn) { res.writeHead(500, {"content-type":"application/json"}); res.end(JSON.stringify({ error: "No function handler exported" })); return; }',
      "  try {",
      "    if (fn.length >= 2) { await fn(req, res); return; }",
      "    const chunks = []; for await (const c of req) chunks.push(c);",
      "    const body = chunks.length ? Buffer.concat(chunks) : undefined;",
      "    const headers = new Headers();",
      '    for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);',
      '    const wreq = new Request("http://localhost" + (req.url || "/"), { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body });',
      "    const out = await fn(wreq);",
      "    if (out instanceof Response) { res.writeHead(out.status, Object.fromEntries(out.headers.entries())); res.end(Buffer.from(await out.arrayBuffer())); return; }",
      '    res.writeHead(200, {"content-type":"application/json"});',
      '    res.end(typeof out === "string" ? out : JSON.stringify(out ?? { ok: true }));',
      "  } catch (err) {",
      '    res.writeHead(500, {"content-type":"application/json"});',
      '    res.end(JSON.stringify({ error: err?.message || "Function error" }));',
      "  }",
      '}).listen(port, "0.0.0.0");',
    ].join("\n");
    const fnDockerfile = [
      "FROM node:20-alpine",
      "WORKDIR /app",
      "COPY . .",
      "ENV PORT=3000",
      "EXPOSE 3000",
      'CMD ["node", "_perqz_fn_runner.mjs"]',
    ].join("\n");
    const runnerB64 = Buffer.from(fnRunner, "utf8").toString("base64");
    const dfB64 = Buffer.from(fnDockerfile, "utf8").toString("base64");
    return {
      buildPack: "function",
      commands: [
        `cd ${shellQuote(appDir)} && printf '%s' ${shellQuote(runnerB64)} | base64 -d > _perqz_fn_runner.mjs && printf '%s' ${shellQuote(dfB64)} | base64 -d > .Dockerfile.perqz-function && docker build -f .Dockerfile.perqz-function -t ${shellQuote(imageTag)} .`,
      ],
      defaultPort: project.port ?? 3000,
    };
  }

  // Static site: write an ephemeral Dockerfile serving static files via caddy/nginx and build it
  const staticDockerfile = ["FROM caddy:2-alpine", "COPY . /usr/share/caddy", "EXPOSE 80"].join(
    "\\n",
  );
  return {
    buildPack: "static",
    commands: [
      `cd ${shellQuote(appDir)} && printf '${staticDockerfile}\\n' > .Dockerfile.perqz-static && docker build -f .Dockerfile.perqz-static -t ${shellQuote(imageTag)} .`,
    ],
    defaultPort: project.port ?? 80,
  };
}

export function shellQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}
