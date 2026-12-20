import { readFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { isAbsolute } from "node:path";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { azureApiMode, connectionConfig } from "../shared/index.js";
import type { Config } from "./core.js";

function secret(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const path = env[`${key}_FILE`];
  if (env[key] && path) throw new Error(`Set only one of ${key} or ${key}_FILE`);
  return path ? readFileSync(path, "utf8").trim() : env[key]?.trim();
}

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const direct = secret(env, "DATABASE_URL");
  if (direct || env.DATABASE_URL_FILE) {
    if (!direct || !/^postgres(ql)?:\/\//.test(direct))
      throw new Error("DATABASE_URL must be a PostgreSQL URL");
    return direct;
  }
  const password = secret(env, "PGPASSWORD");
  if (!env.PGHOST && !env.PGUSER && !env.PGDATABASE && !env.PGPORT && !password && !env.PGPASSWORD_FILE) {
    const path = env.SQLITE_PATH || "/data/agent-automation.sqlite";
    if (!isAbsolute(path)) throw new Error("SQLITE_PATH must be an absolute file path");
    return `sqlite:${path}`;
  }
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

export function isLoopbackHost(hostname: string) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

function origin(input: string, local = false): string {
  const url = new URL(input);
  if (
    (url.protocol !== "https:" && !(local && isLoopbackHost(url.hostname) && url.protocol === "http:")) ||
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
const flag = z.stringbool({ truthy: ["true"], falsy: ["false"] });
const principal = z.string().regex(/^authentik:[^\s,]{1,256}$/);

function hosting(env: NodeJS.ProcessEnv) {
  const base = env.BASE_URL?.trim() || "/";
  const address = /^https?:\/\//i.test(base) ? new URL(base) : undefined;
  if (address && (address.username || address.password || address.search || address.hash)) {
    throw new Error("Use a BASE_URL without credentials, query or fragment");
  }
  const basePath = (address?.pathname ?? base).replace(/\/$/, "");
  if (!/^(?:\/[a-zA-Z0-9_-]+)*$/.test(basePath)) {
    throw new Error("BASE_URL must be a mount path or an absolute public URL");
  }
  const configured = address?.origin || env.PUBLIC_ORIGIN?.trim();
  const publicOrigin = configured ? origin(configured, true) : undefined;
  const logoutUrl = env.AUTHENTIK_LOGOUT_URL?.trim() || "/outpost.goauthentik.io/sign_out";
  if (!publicOrigin && /^\/(?!\/)/.test(logoutUrl) && !/[\\\r\n\t]/.test(logoutUrl)) {
    return { publicOrigin, basePath, logoutUrl };
  }
  const signOut = URL.parse(logoutUrl, publicOrigin);
  if (
    !signOut ||
    signOut.username ||
    signOut.password ||
    (signOut.protocol !== "https:" && signOut.origin !== publicOrigin)
  ) {
    throw new Error("Use a same-origin or HTTPS AUTHENTIK_LOGOUT_URL without credentials");
  }
  return { publicOrigin, basePath, logoutUrl: signOut.href };
}

function azureOptions(env: NodeJS.ProcessEnv): Config["azure"] {
  const apiKey = secret(env, "AZURE_OPENAI_API_KEY");
  const resource = env.AZURE_RESOURCE_NAME?.trim();
  const configured = env.AZURE_OPENAI_ENDPOINT?.trim();
  const names = [...new Set([...parts(env.AZURE_OPENAI_DEPLOYMENT), ...parts(env.AZURE_OPENAI_DEPLOYMENTS)])];
  const defaults = parts(env.AZURE_OPENAI_DEFAULT_MODELS);
  const users = parts(env.AZURE_USERS).map((value) => principal.parse(value));
  if (!apiKey && !resource && !configured && !names.length && !defaults.length && !users.length) return;
  if (!apiKey || !/^[!-~]+$/.test(apiKey) || (!resource && !configured) || !names.length) {
    throw new Error("Provide the Azure API key, resource name or endpoint, and at least one deployment");
  }
  if (resource && !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(resource))
    throw new Error("Invalid AZURE_RESOURCE_NAME");
  const url = new URL(configured || `https://${resource}.openai.azure.com`);
  if (
    !["/", "/openai/v1", "/openai/v1/"].includes(url.pathname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use the Azure resource origin, not a deployment URL");
  }
  const endpoint = origin(url.origin);
  if (names.some((id) => !/^[a-zA-Z0-9][\w.-]{0,119}$/.test(id))) {
    throw new Error("AZURE_OPENAI_DEPLOYMENT must contain comma-separated deployment names");
  }
  const roles = new Map<string, string>();
  for (const entry of defaults) {
    const [role, model, ...extra] = entry.split(":").map((part) => part.trim());
    const key = role.toLowerCase();
    if (!["chat", "memory"].includes(key) || !names.includes(model) || roles.has(key) || extra.length) {
      throw new Error("Use chat:<deployment>,memory:<deployment> with configured Azure deployments");
    }
    roles.set(key, model);
  }
  const apiVersion = env.AZURE_OPENAI_API_VERSION?.trim() || undefined;
  if (apiVersion && !/^(?:v1|preview|\d{4}-\d{2}-\d{2}(?:-preview)?)$/.test(apiVersion)) {
    throw new Error("Use v1, preview or a dated Azure API version");
  }
  const apiMode = azureApiMode.parse(env.AZURE_OPENAI_API_MODE?.toLowerCase() || "auto");
  const config = connectionConfig.parse({
    auth: "key",
    ...(apiVersion && { apiVersion }),
    apiMode,
    deployments: names.map((id) => ({ id, tools: apiMode !== "chat-only" })),
  });
  return {
    apiKey,
    users,
    config: {
      ...config,
      endpoint,
      defaultModel: roles.get("chat") ?? names[0],
      memoryModel: roles.get("memory") ?? names[0],
    },
  };
}

function creditOptions(env: NodeJS.ProcessEnv, azure: Config["azure"]): Config["azureCredit"] {
  const viewer = env.AZURE_CREDIT_VIEWER?.trim();
  const monthlyUsd = env.AZURE_CREDIT_MONTHLY_USD;
  const subscriptionId = env.AZURE_CREDIT_SUBSCRIPTION_ID;
  const tenantId = env.AZURE_CREDIT_TENANT_ID;
  const clientId = env.AZURE_CREDIT_CLIENT_ID;
  const clientSecret = secret(env, "AZURE_CREDIT_CLIENT_SECRET");
  if (!viewer && !monthlyUsd && !subscriptionId && !tenantId && !clientId && !clientSecret) return;
  const parsed = z
    .object({
      viewer: principal,
      monthlyUsd: z.coerce.number().positive().multipleOf(0.01),
      subscriptionId: z.guid(),
      tenantId: z.guid(),
      clientId: z.guid(),
    })
    .safeParse({ viewer, monthlyUsd, subscriptionId, tenantId, clientId });
  if (!parsed.success || !clientSecret || clientSecret === azure?.apiKey) {
    throw new Error("Configure all six AZURE_CREDIT settings using a separate billing service principal");
  }
  return { ...parsed.data, clientSecret };
}

function searchOptions(env: NodeJS.ProcessEnv): Config["search"] {
  const endpoint = env.SEARCH_ENDPOINT?.trim() || undefined;
  if (endpoint && (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(endpoint) || !URL.canParse(endpoint))) {
    throw new Error("SEARCH_ENDPOINT must be a SearXNG HTTP(S) origin without credentials or path");
  }
  return {
    enabled: flag.parse(env.SEARCH_ENABLED || "true"),
    endpoint,
    braveApiKey: secret(env, "BRAVE_API_KEY"),
    braveMonthlyLimit: z.coerce
      .number()
      .int()
      .min(0)
      .max(2_147_483_647)
      .parse(env.BRAVE_MONTHLY_LIMIT || "1000"),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const keys = parts(secret(env, "ENCRYPTION_KEYS")).map((value) => {
    const bytes = Buffer.from(value, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== value) {
      throw new Error("Each encryption key must be 32 bytes in base64");
    }
    return bytes;
  });
  if (!keys.length) throw new Error("ENCRYPTION_KEYS_FILE or ENCRYPTION_KEYS is required");
  const proxySecret = secret(env, "PROXY_SECRET");
  const requireProxySecret = flag.parse(env.REQUIRE_PROXY_SECRET || "false");
  if (
    (proxySecret || requireProxySecret) &&
    (!proxySecret ||
      !/^[!-~]{32,512}$/.test(proxySecret) ||
      keys.some((key) => key.toString("base64") === proxySecret))
  ) {
    throw new Error("Set PROXY_SECRET to a separate random value of at least 32 characters");
  }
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
  const azure = azureOptions(env);
  return {
    ...hosting(env),
    azure,
    azureCredit: creditOptions(env, azure),
    search: searchOptions(env),
    proxySecret,
    requireProxySecret,
    keys,
    trustedProxies,
    databaseUrl: databaseUrl(env),
    host: env.HOST || "0.0.0.0",
    port: positive(65535).parse(env.PORT ?? 3000),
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
