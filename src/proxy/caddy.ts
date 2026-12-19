// Caddy reverse proxy configuration generator for automatic Let's Encrypt HTTPS.

import { shellQuote } from "../buildpacks/index";

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const TLS_GROUP_TOKEN_RE = /^[a-z0-9_]{2,40}$/i;

export const DEFAULT_TLS_KEX = "x25519mlkem768 x25519";

export function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(domain.trim());
}

/** Resolve TLS key exchange algorithms, rejecting invalid overrides and falling back to default. */
export function resolveTlsKex(override?: string): string {
  // standards-ok: env-documented documented in cloud-agent/.env.example
  const raw = (override ?? process.env.CLOUD_AGENT_TLS_KEX)?.trim();
  if (!raw) return DEFAULT_TLS_KEX;
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.some((t) => !TLS_GROUP_TOKEN_RE.test(t))) {
    return DEFAULT_TLS_KEX;
  }
  return tokens.join(" ");
}

/** Render a Caddyfile site block routing each domain to `127.0.0.1:<upstreamPort>`. */
export function renderCaddySite(
  domains: string[],
  upstreamPort: number,
  projectSlug: string,
  tlsKexOverride?: string,
  onDemandTls = process.env.CLOUD_AGENT_ON_DEMAND_TLS === "1", // standards-ok: env-documented in cloud-agent/.env.example
): string {
  const valid = domains.map((d) => d.trim()).filter(isValidDomain);
  if (valid.length === 0) return "";
  const tlsKex = resolveTlsKex(tlsKexOverride);
  // Only emit a `tls` block when actually needed: on-demand TLS, or an explicit
  // key-exchange override. Stock Caddy builds reject `key_exchange_algorithms`,
  // and named sites auto-manage their Let's Encrypt cert without any tls block.
  // standards-ok: env-documented documented in cloud-agent/.env.example
  const emitKex = Boolean((tlsKexOverride ?? process.env.CLOUD_AGENT_TLS_KEX)?.trim());
  const tlsInner = [
    ...(onDemandTls ? [`    on_demand`] : []),
    ...(emitKex ? [`    key_exchange_algorithms ${tlsKex}`] : []),
  ];
  return [
    `# Perqz Cloud managed site for ${projectSlug}`,
    `${valid.join(", ")} {`,
    ...(tlsInner.length ? [`  tls {`, ...tlsInner, `  }`] : []),
    `  encode gzip`,
    `  reverse_proxy 127.0.0.1:${upstreamPort}`,
    `}`,
    "",
  ].join("\n");
}

/** Build remote shell commands to install the Caddy site snippet and reload Caddy safely. */
export function caddyConfigureCommands(
  proxyDir: string,
  projectSlug: string,
  domains: string[],
  upstreamPort: number,
  tlsKexOverride?: string,
): string[] {
  const content = renderCaddySite(domains, upstreamPort, projectSlug, tlsKexOverride);
  if (!content) return [];
  const siteFile = `${proxyDir.replace(/\/+$/, "")}/${projectSlug}.caddy`;
  const b64 = Buffer.from(content, "utf8").toString("base64");
  return [
    `mkdir -p ${shellQuote(proxyDir)}`,
    `printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(siteFile)}`,
    `caddy validate --config /etc/caddy/Caddyfile && caddy reload --config /etc/caddy/Caddyfile`,
  ];
}

/** Build a read-only TLS probe command to inspect the negotiated key-exchange group. */
export function tlsVerifyCommand(domain: string): string {
  const clean = domain.trim();
  if (!isValidDomain(clean)) {
    throw new Error(`Invalid domain for TLS probe: ${domain}`);
  }
  return `if command -v openssl >/dev/null 2>&1; then openssl s_client -connect ${shellQuote(`${clean}:443`)} -servername ${shellQuote(clean)} </dev/null 2>/dev/null | grep -iE 'Server Temp Key|Protocol|Cipher' || true; fi`;
}

export function parseTlsGroupOutput(stdout: string): {
  group: string | null;
  pqcHybrid: boolean;
  protocol: string | null;
} {
  const groupMatch = stdout.match(/Server Temp Key:\s*([^\r\n,]+)/i);
  const protoMatch = stdout.match(/Protocol\s*:\s*([^\r\n]+)/i);
  const group = groupMatch ? groupMatch[1].trim() : null;
  const protocol = protoMatch ? protoMatch[1].trim() : null;
  return {
    group,
    pqcHybrid: Boolean(group && /mlkem/i.test(group)),
    protocol,
  };
}

/** Build remote shell commands to remove a project's Caddy site snippet and reload Caddy. */
export function caddyRemoveCommands(proxyDir: string, projectSlug: string): string[] {
  const siteFile = `${proxyDir.replace(/\/+$/, "")}/${projectSlug}.caddy`;
  return [
    `rm -f ${shellQuote(siteFile)}`,
    `if command -v caddy >/dev/null 2>&1 && [ -f /etc/caddy/Caddyfile ]; then caddy validate --config /etc/caddy/Caddyfile && caddy reload --config /etc/caddy/Caddyfile; fi`,
  ];
}
