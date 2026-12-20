import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { FastifyInstance, HTTPMethods } from "fastify";
import { createApplication } from "../../server/app.js";
import { loadConfig } from "../../server/config.js";
import type { App } from "../../server/core.js";
import { pool } from "../../server/db.js";
import { migrate } from "../../server/migrate.js";
import type { ApiError, ConnectionInput, Execution, ExecutionDetail } from "../../shared/index.js";

const origin = "https://automation.example.test";
const modelEndpoint = "https://models.example.test";
export const webhookOrigin = "https://notifications.example.test";
export const providerKey = "synthetic-model-key";
export const azure: ConnectionInput = {
  kind: "azure",
  name: "Test provider",
  config: {
    endpoint: modelEndpoint,
    auth: "key",
    deployments: [
      { id: "standard", tools: true, structured: true, reasoning: [] },
      { id: "compact", tools: true, structured: true, reasoning: [] },
    ],
  },
  visibility: "private",
  grants: [],
  credentials: { apiKey: providerKey },
};

export function headers(uid: string) {
  return {
    "x-authentik-uid": uid,
    "x-authentik-name": `Test ${uid}`,
    "x-authentik-groups": uid === "admin" ? "members|operators" : "members",
    origin,
    "x-agent-automation": "1",
  };
}

function client(api: FastifyInstance, uid: string) {
  const expect = async (
    status: number,
    method: HTTPMethods,
    path: string,
    payload?: object,
    version?: number,
  ) => {
    const response = await api.inject({
      method,
      url: `/api${path}`,
      headers: { ...headers(uid), ...(version !== undefined ? { "if-match": `"${version}"` } : {}) },
      remoteAddress: "127.0.0.1",
      payload,
    });
    const context = `${uid} ${method} ${path}: ${response.statusCode}`;
    assert.equal(response.statusCode, status, context);
    if (status >= 400) {
      const { error } = response.json<ApiError>();
      assert.ok(error.code && error.message && error.requestId, context);
      assert.equal(error.requestId, response.headers["x-request-id"]);
    }
    return response;
  };
  const get = async <T>(path: string) => (await expect(200, "GET", path)).json<T>();
  const post = async <T>(path: string, body?: object, status = 200) =>
    (await expect(status, "POST", path, body)).json<T>();
  const put = async <T>(path: string, body: object, version?: number) =>
    (await expect(200, "PUT", path, body, version)).json<T>();
  return {
    expect,
    get,
    post,
    put,
    create: <T>(path: string, body: object) => post<T>(path, body, 201),
    run: (id: string, dryRun = false) => post<Execution>(`/automations/${id}/run`, { dryRun }, 202),
    execution: (id: string) => get<ExecutionDetail>(`/executions/${id}`),
  };
}

const noNetwork: typeof fetch = async () => {
  throw new Error("Unexpected external HTTP request in an integration test");
};

export async function setup(t: TestContext, http: typeof fetch = noNetwork) {
  t.mock.method(globalThis, "fetch", http);
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl, "Set TEST_DATABASE_URL to a disposable PostgreSQL database");
  const url = new URL(databaseUrl);
  const schema = `integration_${randomUUID().replaceAll("-", "")}`;
  // Startup options apply to every pooled connection, including concurrent workers. No public fallback.
  url.searchParams.set("options", `-c timezone=UTC -c search_path=${schema}`);
  const config = loadConfig({
    DATABASE_URL: url.href,
    ENCRYPTION_KEYS: randomBytes(32).toString("base64"),
    PUBLIC_ORIGIN: origin,
    TRUSTED_PROXIES: "127.0.0.1",
    ADMIN_GROUP: "operators",
    ALLOWED_ORIGINS: `${modelEndpoint},${webhookOrigin}`,
    LOG_LEVEL: "silent",
  });
  let db = pool(config.databaseUrl);
  let api: FastifyInstance | undefined;
  let created = false;
  t.after(async () => {
    try {
      await api?.close();
    } finally {
      try {
        if (created) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await db.end();
      }
    }
  });
  await db.query(`CREATE SCHEMA "${schema}"`);
  created = true;

  async function open(keys = config.keys) {
    const { rows } = await db.query<{ search_path: string }>("SHOW search_path");
    assert.equal(rows[0].search_path, schema);
    await migrate(db);
    const server = await createApplication({ ...config, keys }, db);
    api = server.api;
    server.app.providers = {
      async models(_app, connection) {
        return connection.config.deployments ?? [];
      },
      async generate() {
        throw new Error("No model response configured for this test");
      },
      async disconnect() {},
    };
    return { ...server, alice: client(api, "alice"), bob: client(api, "bob"), admin: client(api, "admin") };
  }

  async function restart(keys?: Buffer[]) {
    await api?.close();
    await db.end();
    db = pool(config.databaseUrl);
    return open(keys);
  }

  return { ...(await open()), restart };
}

export function runNext(app: App, worker = "worker-a") {
  return app.scheduler.runNext(app, worker, AbortSignal.timeout(15_000));
}
