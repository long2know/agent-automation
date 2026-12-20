import { z } from "zod";
import type { Credentials, DeviceCode, DeviceStatus } from "../../shared/index.js";
import type { App, ResolvedConnection } from "../core.js";
import { audit } from "../db.js";
import { AppError, authorization, conflict, forbidden, invalid } from "../errors.js";
import { request } from "../network.js";
import { badResponse, checkStatus, providerError, readJson } from "./common.js";

const DEVICE_URL = "https://github.com/login/device";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const TIMEOUT_MS = 12_000;
const LEASE_MS = TIMEOUT_MS + 5_000;
const REFRESH_MARGIN_MS = 60_000;
const apiHeaders = {
  accept: "application/vnd.github+json",
  "user-agent": "Agent-Automation",
  "x-github-api-version": "2026-03-10",
};
const challenge = z.object({
  error: z.never().optional(),
  verification_uri: z.literal(DEVICE_URL),
  user_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  device_code: z.string().regex(/^[A-Za-z0-9]{40}$/),
  interval: z.int().positive().max(900).default(5),
  expires_in: z.int().positive().max(900),
});
const token = z
  .string()
  .max(4096)
  .regex(/^ghu_[\w.~+/-]+=*$/);
const refresh = z
  .string()
  .max(4096)
  .regex(/^ghr_[\w.~+/-]+=*$/);
const grant = z.object({
  error: z.never().optional(),
  token_type: z.string().regex(/^bearer$/i),
  access_token: token,
  refresh_token: refresh,
  expires_in: z.int().positive().max(86_400),
  refresh_token_expires_in: z.int().positive().max(31_536_000),
});
const rejection = z.object({
  error: z.string(),
  interval: z.int().positive().max(1800).optional(),
});
const reconnect = () => authorization("Connect GitHub Copilot again using device authorization");

function client(app: App, connection: ResolvedConnection): string {
  if (connection.kind !== "copilot" || connection.visibility !== "private") throw forbidden();
  const id = app.config.githubClientId;
  if (!id || !/^[\w.-]+$/.test(id)) throw invalid("GitHub App device authorization is not configured");
  return id;
}

async function exchange(url: string, fields: Record<string, string>, signal: AbortSignal) {
  const response = await request(url, {
    signal,
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams(fields),
  });
  // The OAuth endpoint can return a protocol error with HTTP 200 or 400.
  if (![400, 401].includes(response.status)) await checkStatus(response);
  const data = await readJson(response, signal);
  const failure = rejection.safeParse(data);
  if (!response.ok && !failure.success) throw providerError(response.status);
  if (
    failure.success &&
    ["incorrect_client_credentials", "device_flow_disabled", "unsupported_grant_type"].includes(
      failure.data.error,
    )
  )
    throw invalid("Check the GitHub App client ID and enable Device Flow");
  return { data, failure: failure.data };
}

async function reservedExchange(
  app: App,
  connection: ResolvedConnection,
  field: "pollAfter" | "refreshAfter",
  fields: Record<string, string>,
  signal: AbortSignal,
) {
  // Claim single-use codes across workers without holding a transaction open during I/O.
  const state = connection.credentials;
  const intervalMs = field === "pollAfter" ? Number(state.interval) * 1000 : 0;
  const until = Date.now() + LEASE_MS + intervalMs;
  await app.connections.update(connection, { ...state, [field]: String(until) });
  try {
    return await exchange(TOKEN_URL, fields, deviceSignal(signal));
  } catch (error) {
    if (error instanceof AppError && error.retryAfter) {
      const retryAt = Date.now() + error.retryAfter * 1000;
      if (retryAt > until) await app.connections.update(connection, { ...state, [field]: String(retryAt) });
    }
    throw error;
  }
}

export async function startDevice(
  app: App,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<DeviceCode> {
  const clientId = client(app, connection);
  const previous = connection.credentials;
  if (
    previous.clientId === clientId &&
    previous.accessToken &&
    Number(previous.refreshExpiresAt) > Date.now() &&
    connection.status !== "authorization"
  )
    throw conflict("Disconnect the current GitHub account before starting device authorization");
  const started = Date.now();
  const { data, failure } = await exchange(
    `${DEVICE_URL}/code`,
    { client_id: clientId, scope: "offline_access" },
    signal,
  );
  const parsed = challenge.safeParse(data);
  if (failure || !parsed.success) throw badResponse();
  const { device_code, user_code, interval, expires_in } = parsed.data;
  const expiresAt = started + expires_in * 1000;
  if (expiresAt <= Date.now()) throw reconnect();
  // The connection store encrypts this entire record and authenticates its owner and connection ID.
  await app.connections.update(connection, {
    clientId,
    deviceCode: device_code,
    expiresAt: String(expiresAt),
    interval: String(interval),
    pollAfter: String(Date.now() + interval * 1000),
  });
  await app.connections.status(connection, "authorization");
  return {
    verificationUri: DEVICE_URL,
    userCode: user_code,
    interval,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

function credentials(clientId: string, data: unknown, started: number): Credentials {
  const parsed = grant.safeParse(data);
  if (!parsed.success) throw authorization("Use a GitHub App with expiring user access tokens enabled");
  const { access_token, refresh_token, expires_in, refresh_token_expires_in } = parsed.data;
  if (started + expires_in * 1000 <= Date.now()) throw reconnect();
  return {
    clientId,
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresAt: String(started + expires_in * 1000),
    refreshExpiresAt: String(started + refresh_token_expires_in * 1000),
  };
}

async function expire(app: App, connection: ResolvedConnection): Promise<never> {
  await app.connections.update(connection, {});
  await app.connections.status(connection, "authorization");
  throw reconnect();
}

export async function pollDevice(
  app: App,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<DeviceStatus> {
  const clientId = client(app, connection);
  const state = connection.credentials;
  if (state.clientId !== clientId || !state.deviceCode) throw reconnect();
  const started = Date.now();
  const expiresAt = Number(state.expiresAt);
  if (!(expiresAt > started)) return expire(app, connection);
  if (Number(state.pollAfter) > started)
    return { status: "pending", interval: Math.ceil((Number(state.pollAfter) - started) / 1000) };
  let interval = Number(state.interval);
  const { data, failure } = await reservedExchange(
    app,
    connection,
    "pollAfter",
    {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: clientId,
      device_code: state.deviceCode,
    },
    signal,
  );
  if (Date.now() >= expiresAt) return expire(app, connection);
  if (failure) {
    if (["expired_token", "token_expired", "access_denied", "incorrect_device_code"].includes(failure.error))
      return expire(app, connection);
    if (failure.error === "slow_down") interval = Math.max(interval + 5, failure.interval ?? 0);
    else if (failure.error !== "authorization_pending") throw badResponse();
    await app.connections.update(connection, {
      ...state,
      interval: String(interval),
      pollAfter: String(Date.now() + interval * 1000),
    });
    return { status: "pending", interval };
  }
  const approved = credentials(clientId, data, started);
  const account = await request("https://api.github.com/user", {
    signal,
    headers: { ...apiHeaders, authorization: `Bearer ${approved.accessToken}` },
  });
  await checkStatus(account);
  await account.body?.cancel();
  if (account.status !== 200) throw badResponse();
  if (Date.now() >= expiresAt) return expire(app, connection);
  await app.connections.update(connection, approved);
  await app.connections.status(connection, "connected");
  await audit(app.db, connection.ownerId, "copilot.authorized", connection.id);
  return { status: "authorized" };
}

export function assertSameGrant(expected: ResolvedConnection, current: ResolvedConnection) {
  if (
    !Number.isSafeInteger(expected.accessRevision) ||
    current.accessRevision !== expected.accessRevision ||
    current.id !== expected.id ||
    current.ownerId !== expected.ownerId ||
    current.kind !== "copilot" ||
    current.visibility !== "private" ||
    current.credentials.clientId !== expected.credentials.clientId ||
    ["authorization", "disconnecting", "disconnected"].includes(current.status) ||
    !token.safeParse(current.credentials.accessToken).success
  )
    throw conflict("Copilot authorization changed; reload before continuing");
}

export function refreshPending(state: Credentials): AppError {
  const delay = Math.ceil((Number(state.refreshAfter) - Date.now()) / 1000);
  return new AppError(
    503,
    "refresh_pending",
    "GitHub authorization is refreshing",
    Number.isSafeInteger(delay) && delay > 0 ? delay : 5,
  );
}

async function refreshToken(
  app: App,
  connection: ResolvedConnection,
  clientId: string,
  signal: AbortSignal,
): Promise<string> {
  const state = connection.credentials;
  const now = Date.now();
  if (!(Number(state.refreshExpiresAt) > now) || !refresh.safeParse(state.refreshToken).success)
    return expire(app, connection);
  if (Number(state.refreshAfter) > now) throw refreshPending(state);
  const { data, failure } = await reservedExchange(
    app,
    connection,
    "refreshAfter",
    {
      client_id: clientId,
      grant_type: "refresh_token",
      refresh_token: state.refreshToken,
    },
    signal,
  );
  if (failure) {
    if (["bad_refresh_token", "invalid_grant", "expired_token", "access_denied"].includes(failure.error))
      return expire(app, connection);
    throw badResponse();
  }
  const rotated = credentials(clientId, data, now);
  await app.connections.update(connection, rotated);
  return rotated.accessToken;
}

export async function githubToken(
  app: App,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const clientId = client(app, connection);
  const state = connection.credentials;
  if (state.clientId !== clientId || !token.safeParse(state.accessToken).success) throw reconnect();
  if (Number(state.expiresAt) > Date.now() + REFRESH_MARGIN_MS) return state.accessToken;
  try {
    return await refreshToken(app, connection, clientId, signal);
  } catch (error) {
    if (!(error instanceof AppError && error.code === "conflict")) throw error;
    signal.throwIfAborted();
    // A concurrent refresh advances revision only. Never adopt a grant replaced by a user or retry its exchange.
    const current = await app.connections.get(connection.ownerId, connection.id, "copilot");
    signal.throwIfAborted();
    assertSameGrant(connection, current);
    connection.revision = current.revision;
    connection.credentials = current.credentials;
    if (Number(current.credentials.expiresAt) > Date.now() + REFRESH_MARGIN_MS)
      return current.credentials.accessToken;
    throw refreshPending(current.credentials);
  }
}

export async function revokeGitHub(app: App, connection: ResolvedConnection): Promise<void> {
  const { githubClientId: clientId, githubClientSecret: secret } = app.config;
  const state = connection.credentials;
  // Without an app secret only local disconnect (owned by the connection service) is possible.
  if (!secret || !clientId || state.clientId !== clientId || !state.accessToken) return;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  if (Number(state.expiresAt) <= Date.now() && Number(state.refreshExpiresAt) <= Date.now()) return;
  const accessToken = await githubToken(app, connection, signal);
  const response = await request(
    `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
    {
      method: "DELETE",
      signal,
      headers: {
        ...apiHeaders,
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      },
      body: JSON.stringify({ access_token: accessToken }),
    },
  );
  if (response.status !== 404) await checkStatus(response);
  await response.body?.cancel();
}

export function deviceSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
}
