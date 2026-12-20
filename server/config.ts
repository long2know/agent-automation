import { readFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import type { Config } from "./core.js";

function secret(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const path = env[`${key}_FILE`];
  if (env[key] && path) throw new Error(`Set only one of ${key} or ${key}_FILE`);
  return path ? readFileSync(path, "utf8").trim() : env[key]?.trim();
}

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const direct = secret(env, "DATABASE_URL");
  if (direct) return direct;
  const password = secret(env, "PGPASSWORD");
  if (!env.PGHOST || !env.PGUSER || !env.PGDATABASE || !password) {
    throw new Error("Configure DATABASE_URL or PostgreSQL host, database, user and password");
  }
  const host = env.PGHOST.replace(/^\[(.+)\]$/, "$1");
  const address = isIPv6(host)
    ? `[${host}]`
    : z
        .string()
        .regex(/^[a-zA-Z0-9._-]+$/)
        .parse(host);
  const port = positive(65535).parse(env.PGPORT ?? 5432);
  const login = `${encodeURIComponent(env.PGUSER)}:${encodeURIComponent(password)}`;
  return `postgresql://${login}@${address}:${port}/${encodeURIComponent(env.PGDATABASE)}`;
}

function origin(input: string, local = false): string {
  const url = new URL(input);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Configure an exact HTTPS origin without a path, credentials or query");
  }
  return url.origin;
}

const parts = (input?: string) =>
  (input || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
const positive = (maximum: number) => z.coerce.number().int().min(1).max(maximum);
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const keys = parts(secret(env, "ENCRYPTION_KEYS")).map((value) => {
    const bytes = Buffer.from(value, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== value) {
      throw new Error("Each encryption key must be 32 bytes in base64");
    }
    return bytes;
  });
  if (!keys.length) throw new Error("ENCRYPTION_KEYS_FILE or ENCRYPTION_KEYS is required");
  const trustedProxies = parts(env.TRUSTED_PROXIES);
  if (
    !trustedProxies.length ||
    !trustedProxies.every((peer) => {
      if (ipaddr.isValid(peer)) return true;
      if (!ipaddr.isValidCIDR(peer)) return false;
      const [network, bits] = ipaddr.parseCIDR(peer);
      return bits > (network instanceof ipaddr.IPv6 && network.isIPv4MappedAddress() ? 96 : 0);
    })
  ) {
    throw new Error("TRUSTED_PROXIES must identify trusted peers by IP or CIDR");
  }
  return {
    keys,
    trustedProxies,
    databaseUrl: databaseUrl(env),
    host: env.HOST || "0.0.0.0",
    port: positive(65535).parse(env.PORT ?? 3000),
    publicOrigin: origin(env.PUBLIC_ORIGIN || "", true),
    adminGroup: z
      .string()
      .trim()
      .min(1)
      .parse(env.ADMIN_GROUP || "agent-automation-admins"),
    allowedOrigins: parts(env.ALLOWED_ORIGINS).map((value) => origin(value)),
    githubClientId: env.GITHUB_CLIENT_ID || undefined,
    githubClientSecret: secret(env, "GITHUB_CLIENT_SECRET"),
    stravaClientId: env.STRAVA_CLIENT_ID || undefined,
    stravaClientSecret: secret(env, "STRAVA_CLIENT_SECRET"),
    allowStravaApi: z.enum(["true", "false"]).parse(env.ALLOW_STRAVA_API || "false") === "true",
    workerConcurrency: positive(16).parse(env.WORKER_CONCURRENCY ?? 4),
    uploadBytes: positive(64 * 1024 * 1024).parse(env.UPLOAD_BYTES ?? 16 * 1024 * 1024),
    logLevel: z.enum(["debug", "info", "warn", "error", "silent"]).parse(env.LOG_LEVEL || "info"),
  };
}
