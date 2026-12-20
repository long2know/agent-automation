import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { Pool } from "pg";
import type { App, Connections, Database, ResolvedConnection } from "../core.js";
import { listActivities, listSchema, summarySchema, trainingSummary } from "./discovery.js";
import { authorize, callback, callbackPath, getStrava, testStrava } from "./strava.js";

const origin = "https://portal.example.test";
const athlete = "900719925474099312";
const start = "2026-01-10T08:00:00Z";
const signal = new AbortController().signal;
const future = () => Math.ceil(Date.now() / 1000) + 3600;

function fixture(t: TestContext, ...responses: Response[]) {
  const calls: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
    calls.push(new Request(url, init));
    const response = responses.shift();
    if (!response) throw new Error("Unexpected outbound request");
    return response;
  });
  const source: ResolvedConnection = {
    id: randomUUID(),
    ownerId: randomUUID(),
    kind: "strava",
    name: "Fixture",
    config: { auth: "oauth", accountId: athlete },
    credentials: {
      accessToken: "synthetic-access",
      refreshToken: "synthetic-refresh",
      expiresAt: String(future()),
    },
    revision: 1,
    accessRevision: 1,
    visibility: "private",
    grants: [],
    status: "connected",
    lastSuccess: null,
    createdAt: start,
    updatedAt: start,
  };
  const connections: Connections = {
    async get() {
      return source;
    },
    async list() {
      return [source];
    },
    async status(connection, status) {
      connection.status = status;
    },
    async update(connection, credentials, config = connection.config) {
      Object.assign(connection, { credentials, config, revision: connection.revision + 1 });
    },
  };
  const db: Database = new Pool();
  t.mock.method(db, "query", async () => ({ rows: [] }));
  t.after(() => db.end());
  const app = {
    connections,
    db,
    config: {
      publicOrigin: origin,
      allowStravaApi: true,
      stravaClientId: "42",
      stravaClientSecret: "synthetic-client",
    },
  } as App;
  return { app, source, calls };
}

test("OAuth requires the initiating owner and single-use state, and saves the exact athlete ID", async (t) => {
  const { app, source, calls } = fixture(
    t,
    new Response(`{
    "access_token":"new-access","refresh_token":"new-refresh","expires_at":${future()},
    "athlete":{"id":${athlete}}
  }`),
  );
  source.config = { auth: "oauth" };
  source.credentials = {};
  source.status = "authorization";
  const { url } = await authorize(app, source.ownerId, source.id, origin);
  const query = new URL(url).searchParams;
  assert.equal(query.get("redirect_uri"), `${origin}${callbackPath}`);
  assert.equal(query.get("client_secret"), null);
  const returned = { state: query.get("state"), code: "test-code", scope: "read,activity:read_all" };
  await assert.rejects(callback(app, randomUUID(), returned, signal), { code: "forbidden" });
  assert.equal(calls.length, 0);
  await callback(app, source.ownerId, returned, signal);
  await assert.rejects(callback(app, source.ownerId, returned, signal), { code: "forbidden" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://www.strava.com/oauth/token");
  assert.equal(source.config.accountId, athlete);
  assert.equal(source.credentials.refreshToken, "new-refresh");
  assert.equal(source.credentials.oauthState, undefined);
  assert.equal(source.status, "connected");
});

test("insufficient scopes and disabled API access never dispatch; exports work offline", async (t) => {
  const { app, source, calls } = fixture(t);
  app.config.basePath = "/jobs";
  const { url } = await authorize(app, source.ownerId, source.id, origin);
  assert.equal(new URL(url).searchParams.get("redirect_uri"), `${origin}/jobs${callbackPath}`);
  const query = { state: new URL(url).searchParams.get("state"), code: "code", scope: "read" };
  await assert.rejects(callback(app, source.ownerId, query, signal), { code: "authorization_required" });
  app.config.allowStravaApi = false;
  await assert.rejects(testStrava(app, source, signal), { code: "unsupported" });
  source.config.auth = "export";
  await testStrava(app, source, signal);
  assert.equal(calls.length, 0);
});

const summary = (id: string, sport: string, time = start) =>
  `{"id":${id},"name":"Synthetic","sport_type":"${sport}","start_date":"${time}","athlete":{"id":${athlete}}}`;

test("filtered pages traverse short, overlapping API pages and preserve wider-than-safe integer IDs", async (t) => {
  const { app, source, calls } = fixture(
    t,
    new Response(`[${summary("1", "Run")},${summary("2", "Swim")}]`),
    new Response(`[${summary("2", "Swim")},${summary("123456789123456789", "Swim")}]`),
  );
  const items = await listActivities(
    app,
    source,
    listSchema.parse({
      page: 2,
      limit: 1,
      include: ["Swimming", "Run"],
      exclude: ["run"],
      after: "2026-01-01T00:00:00Z",
      before: "2026-02-01T00:00:00Z",
    }),
    signal,
  );
  assert.deepEqual(
    items.map((item) => item.stravaId),
    ["123456789123456789"],
  );
  assert.deepEqual(
    calls.map((req) => new URL(req.url).searchParams.get("page")),
    ["1", "2"],
  );
  for (const req of calls) {
    const url = new URL(req.url);
    assert.equal(url.pathname, "/api/v3/athlete/activities");
    assert.ok(url.searchParams.has("after") && url.searchParams.has("before"));
    assert.equal(req.headers.get("authorization"), "Bearer synthetic-access");
    assert.equal(req.redirect, "manual");
  }
});

test("expired access rotates refresh tokens, limits propagate, and foreign detail responses are rejected", async (t) => {
  const { app, source, calls } = fixture(
    t,
    Response.json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_at: future() }),
    new Response(null, { status: 429, headers: { "Retry-After": "45" } }),
    new Response(summary("9", "Run").replace(athlete, "123")),
    new Response(null, { status: 401 }),
  );
  source.credentials.expiresAt = "1";
  await assert.rejects(listActivities(app, source, listSchema.parse({}), signal), {
    code: "rate_limited",
    retryAfter: 45,
  });
  assert.equal(source.credentials.refreshToken, "rotated-refresh");
  assert.equal(calls[1].headers.get("authorization"), "Bearer rotated");
  assert.equal(new URL(calls[1].url).searchParams.get("per_page"), "20");
  await assert.rejects(getStrava(app, source, "9", signal), { code: "strava_response" });
  await assert.rejects(getStrava(app, source, "9", signal), { code: "authorization_required" });
  assert.equal(source.status, "authorization");
  assert.ok(calls.every((req) => !req.url.includes("rotated")));
});

test("weekly summaries split adjacent periods once, without fabricating missing measurements", async (t) => {
  const { app, source } = fixture(
    t,
    Response.json([
      {
        id: 1,
        name: "Example",
        type: "Run",
        start_date: "2026-01-08T00:00:00Z",
        distance: 2000,
        moving_time: 600,
      },
      { id: 2, name: "Example", type: "Run", start_date: "2026-01-07T23:59:59Z", distance: 1000 },
    ]),
    Response.json([]),
  );
  const result = await trainingSummary(
    app,
    source,
    summarySchema.parse({ before: "2026-01-15T00:00:00Z" }),
    signal,
  );
  assert.equal(result.current.count, 1);
  assert.equal(result.current.byType[0].distanceMeters, 2000);
  assert.equal(result.current.durationSeconds, 600);
  assert.equal(result.previous.distanceMeters, 1000);
  assert.equal(result.previous.durationSeconds, null);
});
