import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import Fastify from "fastify";
import { settingsSchema } from "../../shared/index.js";
import type { App, Connections, ResolvedConnection } from "../core.js";
import { AppError, conflict } from "../errors.js";
import { sqlite } from "../sqlite.js";
import { githubToken } from "./github.js";
import { providers, registerProviderRoutes } from "./index.js";

const challenge = {
  verification_uri: "https://github.com/login/device",
  device_code: "f".repeat(40),
  user_code: "ABCD-1234",
  interval: 5,
  expires_in: 900,
};
const approved = {
  token_type: "bearer",
  access_token: "ghu_synthetic",
  expires_in: 28_800,
  refresh_token: "ghr_synthetic",
  refresh_token_expires_in: 15_897_600,
};

function fixture(t: TestContext, ...responses: Response[]) {
  let now = Date.UTC(2026, 11, 1);
  t.mock.method(Date, "now", () => now);
  const calls: Request[] = [];
  const expected = responses.length;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    const response = responses.shift();
    assert.ok(response);
    return response;
  });
  t.after(() => assert.equal(calls.length, expected));
  const state: ResolvedConnection = {
    id: "aa0c2267-106d-4cd9-b122-1f3097003ab8",
    ownerId: "owner",
    kind: "copilot",
    visibility: "private",
    status: "authorization",
    config: { auth: "device" },
    credentials: {},
    name: "Test",
    grants: [],
    createdAt: "",
    updatedAt: "",
    lastSuccess: null,
    revision: 1,
    accessRevision: 1,
  };
  const connections: Connections = {
    async get(_ownerId, id, kind) {
      assert.equal(id, state.id);
      assert.equal(kind, "copilot");
      return { ...state };
    },
    async update(connection, credentials) {
      if (state.revision !== connection.revision) throw conflict("Stale grant");
      Object.assign(connection, { credentials, revision: state.revision + 1 });
      Object.assign(state, connection);
    },
    async status(connection, status) {
      if (state.revision !== connection.revision) throw conflict("Stale grant");
      state.status = connection.status = status;
    },
    async list() {
      throw new Error("unexpected list");
    },
  };
  const db = sqlite(":memory:");
  t.after(() => db.end());
  t.mock.method(db, "query", async (_sql: string, values: unknown[]) => {
    assert.deepEqual(values, ["owner", "copilot.authorized", state.id, {}]);
    return { rows: [], rowCount: 1 };
  });
  const app = {
    config: { githubClientId: "Iv1.test", githubClientSecret: "test-secret" },
    providers,
    connections,
    db,
  } as App;
  const api = Fastify();
  t.after(() => api.close());
  api.addHook("onRequest", async (request) => {
    request.user = {
      id: "owner",
      name: "Owner",
      enabled: true,
      admin: false,
      settings: settingsSchema.parse({}),
    };
  });
  api.setErrorHandler((error, _req, reply) => {
    if (error instanceof AppError)
      return reply.code(error.status).send({ code: error.code, message: error.message });
    return reply.code(500).send({ code: "unexpected" });
  });
  registerProviderRoutes(api, app);
  const post = (action: "device" | "poll") =>
    api.inject({ method: "POST", url: `/api/connections/${state.id}/${action}` });
  return {
    app,
    state,
    calls,
    post,
    advance: (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

test("device routes require ownership even if a grant resolver returns another owner's connection", async (t) => {
  const { state, post } = fixture(t);
  state.ownerId = "other";
  assert.equal((await post("device")).statusCode, 403);
  assert.equal((await post("poll")).statusCode, 403);
  assert.equal(state.revision, 1);
});

test("GitHub App device flow respects polling leases and slow_down, rotates expiring grants and revokes one token", async (t) => {
  const { app, state, post, calls, advance } = fixture(
    t,
    Response.json(challenge),
    Response.json({ error: "slow_down", interval: 12 }),
    Response.json({ error: "authorization_pending" }, { status: 400 }),
    Response.json(approved),
    Response.json({ login: "private" }),
    Response.json({ ...approved, access_token: "ghu_new", refresh_token: "ghr_new" }),
    new Response(null, { status: 204 }),
  );
  const device = await post("device");
  assert.deepEqual(device.json(), {
    verificationUri: challenge.verification_uri,
    userCode: challenge.user_code,
    interval: 5,
    expiresAt: "2026-12-01T00:15:00.000Z",
  });
  assert.equal(calls[0].url, "https://github.com/login/device/code");
  assert.equal(await calls[0].text(), "client_id=Iv1.test&scope=offline_access");
  assert.equal(state.credentials.deviceCode, challenge.device_code);
  assert.equal((await post("poll")).json().interval, 5);
  assert.equal(calls.length, 1);
  advance(5);
  assert.deepEqual((await post("poll")).json(), { status: "pending", interval: 12 });
  assert.equal(calls[1].url, "https://github.com/login/oauth/access_token");
  assert.equal(new URLSearchParams(await calls[1].text()).get("device_code"), challenge.device_code);
  advance(11);
  assert.equal((await post("poll")).json().interval, 1);
  assert.equal(calls.length, 2);
  advance(1);
  assert.deepEqual((await post("poll")).json(), { status: "pending", interval: 12 });
  advance(12);
  assert.deepEqual((await post("poll")).json(), { status: "authorized" });
  assert.equal(state.status, "connected");
  assert.equal(state.credentials.deviceCode, undefined);
  assert.equal(calls[4].url, "https://api.github.com/user");
  assert.equal(calls[4].headers.get("authorization"), "Bearer ghu_synthetic");

  advance(28_760);
  const stale = { ...state };
  const signal = new AbortController().signal;
  assert.equal(await githubToken(app, { ...state }, signal), "ghu_new");
  assert.equal(state.credentials.refreshToken, "ghr_new");
  assert.equal(
    await calls[5].text(),
    "client_id=Iv1.test&grant_type=refresh_token&refresh_token=ghr_synthetic",
  );
  assert.equal(await githubToken(app, stale, signal), "ghu_new");
  assert.equal(stale.revision, state.revision);
  assert.equal(stale.credentials.refreshToken, "ghr_new");
  await providers.disconnect(app, state);
  assert.equal(calls[6].method, "DELETE");
  assert.equal(calls[6].url, "https://api.github.com/applications/Iv1.test/token");
  assert.deepEqual(await calls[6].json(), { access_token: "ghu_new" });
  assert.match(calls[6].headers.get("authorization") ?? "", /^Basic /);
});

test("concurrent refresh returns a transient lease delay but never adopts a replaced grant", async (t) => {
  const { state, app } = fixture(t);
  state.status = "connected";
  state.credentials = {
    clientId: "Iv1.test",
    accessToken: "ghu_old",
    refreshToken: "ghr_old",
    expiresAt: "0",
    refreshExpiresAt: String(Date.now() + 100_000),
  };
  const stale = { ...state };
  const signal = new AbortController().signal;
  await app.connections.update(state, { ...state.credentials, refreshAfter: String(Date.now() + 7_000) });
  await assert.rejects(githubToken(app, { ...stale }, signal), {
    status: 503,
    code: "refresh_pending",
    retryable: true,
    retryAfter: 7,
  });
  state.accessRevision++;
  await app.connections.update(state, {
    ...state.credentials,
    accessToken: "ghu_reauthorized",
    expiresAt: String(Date.now() + 300_000),
  });
  await assert.rejects(githubToken(app, stale, signal), { code: "conflict", retryable: false });
  assert.equal(stale.credentials.accessToken, "ghu_old");
});

test("invalid verification URLs, expired challenges, and non-GitHub-App tokens never connect", async (t) => {
  const { state, post, advance } = fixture(
    t,
    Response.json({ ...challenge, verification_uri: "https://elsewhere.example" }),
    Response.json(challenge),
    Response.json(challenge),
    Response.json({ ...approved, access_token: "gho_not_an_app_user_token" }),
  );
  assert.equal((await post("device")).statusCode, 502);
  assert.deepEqual(state.credentials, {});
  await post("device");
  advance(901);
  assert.equal((await post("poll")).json().code, "authorization_required");
  assert.deepEqual(state.credentials, {});
  await post("device");
  advance(5);
  const rejected = await post("poll");
  assert.equal(rejected.statusCode, 403);
  assert.doesNotMatch(rejected.body, /gho_|ghr_|test-secret/);
  assert.equal(state.status, "authorization");
  assert.equal(state.credentials.accessToken, undefined);
});

test("revoked refresh grants require a fresh authorization instead of looping", async (t) => {
  const { state, app } = fixture(t, Response.json({ error: "bad_refresh_token" }));
  state.status = "connected";
  state.credentials = {
    clientId: "Iv1.test",
    accessToken: "ghu_old",
    refreshToken: "ghr_old",
    expiresAt: "0",
    refreshExpiresAt: String(Date.now() + 10_000),
  };
  const signal = new AbortController().signal;
  await assert.rejects(githubToken(app, { ...state }, signal), { code: "authorization_required" });
  assert.equal(state.status, "authorization");
  assert.deepEqual(state.credentials, {});
  await assert.rejects(githubToken(app, { ...state }, signal), { code: "authorization_required" });
});

test("a slow token endpoint keeps its Retry-After reservation across poll requests", async (t) => {
  const { post, advance } = fixture(
    t,
    Response.json(challenge),
    new Response(null, { status: 403, headers: { "retry-after": "60" } }),
  );
  await post("device");
  advance(5);
  assert.equal((await post("poll")).statusCode, 429);
  advance(30);
  assert.deepEqual((await post("poll")).json(), { status: "pending", interval: 30 });
});
