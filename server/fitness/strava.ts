import { randomBytes } from "node:crypto";
import { z } from "zod";
import { type Activity, activitySchema, id, name } from "../../shared/index.js";
import type { App, ResolvedConnection } from "../core.js";
import { audit } from "../db.js";
import { AppError, authorization, forbidden, invalid, notFound, unsupported } from "../errors.js";
import { request } from "../network.js";
import { numericId, parseJson, stravaId } from "./identifiers.js";

const origin = "https://www.strava.com";
export const callbackPath = "/api/fitness/strava/callback";
const reauthorize = () => authorization("Reauthorize your Strava connection");
const badResponse = () => new AppError(502, "strava_response", "Strava returned an invalid response");
const athleteSchema = z.object({ id: numericId });
const tokenSchema = z.object({
  access_token: z.string().min(1).max(16384),
  refresh_token: z.string().min(1).max(16384),
  expires_at: z.int().positive(),
  athlete: athleteSchema.optional(),
});
const apiActivity = z.object({
  id: numericId,
  athlete: athleteSchema.optional(),
  name: activitySchema.shape.title,
  type: name.optional(),
  sport_type: name.optional(),
  start_date: activitySchema.shape.start,
  trainer: z.boolean().optional(),
  description: z.string().nullish(),
  distance: z.number().nullish(),
  moving_time: z.number().nullish(),
  elapsed_time: z.number().nullish(),
  total_elevation_gain: z.number().nullish(),
});

function oauth(app: App, connection: ResolvedConnection) {
  const { allowStravaApi, stravaClientId, stravaClientSecret } = app.config;
  if (connection.kind !== "strava" || connection.config.auth !== "oauth") {
    throw invalid("Select a Strava OAuth connection");
  }
  if (!allowStravaApi || !stravaClientId || !stravaClientSecret) {
    throw unsupported("Strava API access is disabled; use your own exported files");
  }
  return { client_id: stravaClientId, client_secret: stravaClientSecret };
}

export function checkSource(app: App, connection: ResolvedConnection) {
  if (connection.kind !== "strava") throw invalid("Select a Strava connection");
  if (connection.config.auth === "export") {
    if (!connection.config.accountId) throw invalid("Provide a stable source account identifier");
    return;
  }
  oauth(app, connection);
  if (
    connection.status === "authorization" ||
    !connection.config.accountId ||
    !connection.credentials.refreshToken
  ) {
    throw reauthorize();
  }
}

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    const { status } = response;
    if (status === 401 || status === 403) throw reauthorize();
    if (status === 404) throw notFound();
    const retry = response.headers.get("retry-after");
    const delay = retry && !/^\d+$/.test(retry) ? (Date.parse(retry) - Date.now()) / 1000 : Number(retry);
    const wait = Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : undefined;
    if (status === 429) {
      // Strava's short read quota resets on quarter-hour boundaries.
      const reset = 900 - (Math.floor(Date.now() / 1000) % 900);
      throw new AppError(429, "rate_limited", "Strava's request limit was reached", wait ?? reset);
    }
    if (status >= 500 || status === 408) {
      throw new AppError(503, "unavailable", "Strava is temporarily unavailable", wait);
    }
    throw unsupported("Strava rejected the request");
  }
  if (!response.body) throw badResponse();
  try {
    let bytes = 0;
    const bounded = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > 8 * 1024 * 1024) throw badResponse();
          controller.enqueue(chunk);
        },
      }),
    );
    return parseJson(await new Response(bounded).text());
  } catch {
    signal.throwIfAborted();
    throw badResponse();
  }
}

async function exchange(
  app: App,
  connection: ResolvedConnection,
  grant: Record<string, string>,
  signal: AbortSignal,
) {
  const response = await request(`${origin}/oauth/token`, {
    method: "POST",
    signal,
    body: new URLSearchParams({ ...oauth(app, connection), ...grant }),
  });
  if (response.status === 400) {
    await response.body?.cancel();
    throw reauthorize();
  }
  const token = tokenSchema.safeParse(await readResponse(response, signal));
  if (!token.success || token.data.expires_at * 1000 <= Date.now()) throw badResponse();
  return token.data;
}

export async function authorize(app: App, ownerId: string, connectionId: string, publicOrigin: string) {
  const connection = await app.connections.get(ownerId, connectionId, "strava");
  if (connection.ownerId !== ownerId) throw forbidden();
  const { client_id } = oauth(app, connection);
  const state = `${connection.id}.${randomBytes(32).toString("base64url")}`;
  await app.connections.update(connection, {
    ...connection.credentials,
    oauthState: state,
    oauthExpiresAt: String(Date.now() + 10 * 60_000),
  });
  const url = new URL("/oauth/authorize", origin);
  url.search = new URLSearchParams({
    client_id,
    response_type: "code",
    scope: "read,activity:read_all",
    state,
    redirect_uri: `${publicOrigin}${app.config.basePath ?? ""}${callbackPath}`,
  }).toString();
  return { url: url.href };
}

export async function callback(app: App, ownerId: string, query: unknown, signal: AbortSignal) {
  const { state, code, scope, error } = z
    .object({
      state: z.string().regex(/^[\da-f-]{36}\.[\w-]{43}$/i),
      code: z.string().min(1).max(2048).optional(),
      scope: z.string().max(1024).optional(),
      error: z.string().max(1024).optional(),
    })
    .parse(query);
  const connection = await app.connections.get(ownerId, id.parse(state.split(".")[0]), "strava");
  oauth(app, connection);
  const { oauthState, oauthExpiresAt, ...credentials } = connection.credentials;
  if (connection.ownerId !== ownerId || state !== oauthState || !(Number(oauthExpiresAt) > Date.now())) {
    throw forbidden();
  }
  // Consume the owner-bound state by compare-and-swap before exchanging this one-use code.
  await app.connections.update(connection, credentials);
  if (!code || error || !scope?.split(",").includes("activity:read_all")) throw reauthorize();
  const token = await exchange(app, connection, { grant_type: "authorization_code", code }, signal);
  if (!token.athlete) throw badResponse();
  if (connection.config.accountId && connection.config.accountId !== token.athlete.id) {
    throw invalid("Use a new connection to authorize a different Strava athlete");
  }
  await app.connections.update(
    connection,
    {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: String(token.expires_at),
    },
    { ...connection.config, accountId: token.athlete.id },
  );
  await app.connections.status(connection, "connected");
  await audit(app.db, ownerId, "strava.authorized", connection.id);
}

async function accessToken(app: App, source: ResolvedConnection, signal: AbortSignal) {
  oauth(app, source);
  const { refreshUntil, ...credentials } = source.credentials;
  if (credentials.accessToken && Number(credentials.expiresAt) * 1000 > Date.now() + 60_000) {
    return credentials.accessToken;
  }
  if (!credentials.refreshToken) throw reauthorize();
  if (Number(refreshUntil) > Date.now()) {
    throw new AppError(503, "refresh_pending", "Strava authorization is being refreshed", 5);
  }
  // A refreshed grant can invalidate the previous refresh token. Claim the revision first.
  await app.connections.update(source, { ...credentials, refreshUntil: String(Date.now() + 35_000) });
  let token: z.infer<typeof tokenSchema>;
  try {
    token = await exchange(
      app,
      source,
      {
        grant_type: "refresh_token",
        refresh_token: credentials.refreshToken,
      },
      signal,
    );
    if (token.athlete && token.athlete.id !== source.config.accountId) throw reauthorize();
  } catch (error) {
    await app.connections.update(source, credentials);
    throw error;
  }
  await app.connections.update(source, {
    ...credentials,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: String(token.expires_at),
  });
  return token.access_token;
}

async function apiGet(app: App, source: ResolvedConnection, path: string, signal: AbortSignal) {
  try {
    checkSource(app, source);
    const token = await accessToken(app, source, signal);
    const response = await request(`${origin}/api/v3${path}`, {
      signal,
      headers: { Authorization: `Bearer ${token}` },
    });
    return await readResponse(response, signal);
  } catch (error) {
    if (error instanceof AppError && error.code === "authorization_required") {
      await app.connections.status(source, "authorization");
    }
    throw error;
  }
}

export async function testStrava(app: App, source: ResolvedConnection, signal: AbortSignal) {
  checkSource(app, source);
  if (source.config.auth === "export") return;
  const athlete = athleteSchema.safeParse(await apiGet(app, source, "/athlete", signal));
  if (!athlete.success) throw badResponse();
  if (athlete.data.id !== source.config.accountId) throw reauthorize();
}

export async function disconnectStrava(app: App, source: ResolvedConnection) {
  if (source.config.auth !== "oauth" || !source.credentials.refreshToken || !app.config.allowStravaApi)
    return;
  const signal = AbortSignal.timeout(30_000);
  try {
    const token = await accessToken(app, source, signal);
    const response = await request(`${origin}/oauth/deauthorize`, {
      method: "POST",
      signal,
      body: new URLSearchParams({ access_token: token }),
    });
    if (!response.ok) await readResponse(response, signal);
    else await response.body?.cancel();
  } catch (error) {
    if (!(error instanceof AppError && error.code === "authorization_required")) throw error;
    // An already revoked grant still needs local removal.
    await app.connections.status(source, "authorization");
  }
}

function asActivity(value: unknown, account?: string, expected?: string): Activity {
  const result = apiActivity.safeParse(value);
  if (!result.success) throw badResponse();
  const item = result.data;
  if (
    (expected && (item.id !== expected || !item.athlete)) ||
    (item.athlete && item.athlete.id !== account)
  ) {
    throw badResponse();
  }
  const activity = activitySchema.safeParse({
    stravaId: item.id,
    title: item.name,
    type: item.sport_type ?? item.type,
    start: item.start_date,
    trainer: item.trainer,
    description: item.description ?? "",
    duration: item.moving_time ?? item.elapsed_time ?? undefined,
    distance: item.distance ?? undefined,
    elevation: item.total_elevation_gain ?? undefined,
  });
  if (!activity.success) throw badResponse();
  return activity.data;
}

export async function getStrava(app: App, source: ResolvedConnection, activity: string, signal: AbortSignal) {
  const value = await apiGet(
    app,
    source,
    `/activities/${stravaId.parse(activity)}?include_all_efforts=false`,
    signal,
  );
  return asActivity(value, source.config.accountId, activity);
}

export async function listStrava(
  app: App,
  source: ResolvedConnection,
  page: number,
  limit: number,
  bounds: { after?: number; before?: number },
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ page: String(page), per_page: String(limit) });
  if (bounds.after !== undefined) query.set("after", String(Math.floor(bounds.after / 1000) - 1));
  if (bounds.before !== undefined) query.set("before", String(Math.ceil(bounds.before / 1000)));
  const value = await apiGet(app, source, `/athlete/activities?${query}`, signal);
  if (!Array.isArray(value) || value.length > limit) throw badResponse();
  return value.map((item) => asActivity(item, source.config.accountId));
}
