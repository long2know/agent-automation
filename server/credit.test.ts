import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ClientSecretCredential } from "@azure/identity";
import Fastify from "fastify";
import { settingsSchema } from "../shared/index.js";
import type { App } from "./core.js";
import { canViewCredit, registerCreditRoutes } from "./credit.js";
import { AppError } from "./errors.js";

const modelKey = "synthetic-model-key";
const minute = 60_000;

function costs(names: string[], rows: unknown[][], nextLink?: string | null) {
  return Response.json({ properties: { columns: names.map((name) => ({ name })), rows, nextLink } });
}

function fixture(t: TestContext, ...responses: Response[]) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T20:30:00Z") });
  const credit = {
    viewer: "authentik:viewer",
    monthlyUsd: 150,
    subscriptionId: "51a53f2b-7e30-45f7-a320-28bf0cd90d69",
    tenantId: "144ba3d7-7e49-4c42-810a-2a983e68c0fe",
    clientId: "363a5cf5-67d3-4a27-8646-a343419142b8",
    clientSecret: "synthetic-billing-secret",
  };
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, uid TEXT UNIQUE, enabled INTEGER);
           INSERT INTO users VALUES ('owner','viewer',1), ('viewer','other',1)`);
  const app = {
    config: { azureCredit: credit, azure: { apiKey: modelKey } },
    db: {
      async query(sql: string, [id]: string[]) {
        const rows = db.prepare(sql).all({ $1: id });
        return { rows, rowCount: rows.length };
      },
    },
  } as App;
  const grant = t.mock.method(ClientSecretCredential.prototype, "getToken", async () => ({
    token: "synthetic-arm-token",
    expiresOnTimestamp: Date.now() + 60 * minute,
  }));
  const calls: Request[] = [];
  const expected = responses.length;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    await setImmediate();
    const response = responses.shift();
    assert.ok(response);
    return response;
  });

  const api = Fastify();
  t.after(async () => {
    await api.close();
    db.close();
    assert.equal(calls.length, expected);
  });
  api.addHook("onRequest", async (request) => {
    request.user = {
      id: String(request.headers["test-owner"]),
      name: "viewer",
      admin: true,
      enabled: true,
      settings: settingsSchema.parse({}),
    };
  });
  api.setErrorHandler((error, _, reply) => {
    if (!(error instanceof AppError)) throw error;
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
  });
  registerCreditRoutes(api, app);
  const get = (id = "owner") => api.inject({ url: "/api/azure/credit", headers: { "test-owner": id } });
  return { get, app, db, grant, calls, credit };
}

test("session and cached credit require the enabled account's exact Authentik UID, even for admins", async (t) => {
  const { get, app, db, grant } = fixture(t, costs(["Cost", "Currency"], [[12, "USD"]]));
  assert.equal(await canViewCredit(app, "owner"), true);
  assert.equal(await canViewCredit(app, "viewer"), false);
  assert.equal((await get("viewer")).statusCode, 404);
  assert.equal(grant.mock.callCount(), 0);
  assert.equal((await get()).statusCode, 200);
  for (const id of ["viewer", "missing"]) assert.equal((await get(id)).statusCode, 404);
  db.exec("UPDATE users SET enabled=0 WHERE id='owner'");
  assert.equal(await canViewCredit(app, "owner"), false);
  assert.equal((await get()).statusCode, 404);
  db.exec("UPDATE users SET enabled=1 WHERE id='owner'");
  app.config.azureCredit = undefined;
  assert.equal(await canViewCredit(app, "owner"), false);
  assert.equal((await get()).statusCode, 404);
});

test("one subscription-wide billing-month query serves concurrent tabs and refreshes after one hour", async (t) => {
  const { get, grant, calls, credit } = fixture(
    t,
    costs(["Currency", "PreTaxCost"], [["USD", 37.25]], null),
    costs(["Cost", "Currency"], [[154.63, "USD"]]),
  );
  const [first, peer] = await Promise.all([get(), get()]);
  const expected = {
    monthlyUsd: 150,
    usedUsd: 37.25,
    remainingUsd: 112.75,
    checkedAt: new Date().toISOString(),
  };
  assert.deepEqual(first.json(), expected);
  assert.deepEqual(peer.json(), expected);
  t.mock.timers.tick(59 * minute);
  assert.deepEqual((await get()).json(), expected);
  assert.equal(grant.mock.callCount(), 1);
  assert.equal(grant.mock.calls[0].arguments[0], "https://management.azure.com/.default");
  assert.equal(calls.length, 1);
  const [query] = calls;
  assert.equal(query.method, "POST");
  assert.equal(query.redirect, "manual");
  assert.equal(
    query.url,
    `https://management.azure.com/subscriptions/${credit.subscriptionId}/providers/Microsoft.CostManagement/query?api-version=2026-06-01`,
  );
  assert.equal(query.headers.get("authorization"), "Bearer synthetic-arm-token");
  assert.equal(query.headers.has("api-key"), false);
  assert.deepEqual(await query.json(), {
    type: "ActualCost",
    timeframe: "BillingMonthToDate",
    dataset: { granularity: "None", aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } } },
  });
  t.mock.timers.tick(minute);
  assert.deepEqual((await get()).json(), {
    monthlyUsd: 150,
    usedUsd: 154.63,
    remainingUsd: 0,
    checkedAt: new Date().toISOString(),
  });
});

test("missing, ambiguous, paginated and non-USD costs never imply unused credit", async (t) => {
  const columns = ["Currency", "PreTaxCost"];
  const responses = [
    new Response(null, { status: 204 }),
    new Response("private malformed response"),
    costs([], []),
    costs(columns, [["EUR", 40]]),
    costs(columns, [["USD", null]]),
    costs(columns, [["USD", -1]]),
    costs(columns, [["USD", "40"]]),
    costs(columns, [
      ["USD", 40],
      ["USD", 2],
    ]),
    costs(columns, [["USD", 40]], "https://example.invalid/more"),
    costs(["Cost"], [[40]]),
    costs(["Currency", "Cost", "totalCost"], [["USD", 40, 20]]),
  ];
  const { get } = fixture(t, ...responses);
  for (const _ of responses) {
    const response = await get();
    assert.equal(response.statusCode, 502);
    assert.doesNotMatch(response.body, /private|remainingUsd|usedUsd|synthetic/);
    t.mock.timers.tick(5 * minute);
  }
});

test("billing requires separate credentials and briefly caches redacted upstream failures", async (t) => {
  const { get, grant, credit } = fixture(
    t,
    new Response("private subscription details", { status: 403 }),
    costs(["totalCost", "Currency"], [[0, "USD"]]),
  );
  const valid = { ...credit };
  for (const invalid of [{ clientSecret: modelKey }, { monthlyUsd: 0.001 }, { subscriptionId: "../other" }]) {
    Object.assign(credit, valid, invalid);
    assert.equal((await get()).statusCode, 503);
    t.mock.timers.tick(5 * minute);
  }
  assert.equal(grant.mock.callCount(), 0);
  Object.assign(credit, valid);
  grant.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error(credit.clientSecret), { statusCode: 401 });
  });
  const auth = await get();
  assert.equal(auth.statusCode, 502);
  assert.match(auth.body, /401/);
  assert.doesNotMatch(auth.body, /synthetic/);
  t.mock.timers.tick(5 * minute);
  const denied = await get();
  assert.equal(denied.statusCode, 502);
  assert.match(denied.body, /403/);
  assert.doesNotMatch(denied.body, /private|synthetic/);
  t.mock.timers.tick(4 * minute);
  assert.equal((await get()).body, denied.body);
  assert.equal(grant.mock.callCount(), 2);
  t.mock.timers.tick(minute);
  assert.equal((await get()).json().remainingUsd, 150);
});

test("the shared deadline bounds token acquisition and never sends a late token", async (t) => {
  const { get, grant } = fixture(t);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  grant.mock.mockImplementationOnce(async () => {
    deadline.abort();
    await setImmediate();
    return { token: "late-token", expiresOnTimestamp: Date.now() + minute };
  });
  const response = await get();
  assert.equal(response.statusCode, 504);
  await setImmediate();
  assert.equal(grant.mock.callCount(), 1);
});

test("a Cost Management Retry-After longer than the usual failure cache is respected", async (t) => {
  const { get, grant } = fixture(
    t,
    new Response("private rejection", { status: 429, headers: { "retry-after": "600" } }),
    costs(["Cost", "Currency"], [[15, "USD"]]),
  );
  const response = await get();
  assert.equal(response.statusCode, 429);
  assert.doesNotMatch(response.body, /private/);
  t.mock.timers.tick(5 * minute);
  assert.equal((await get()).statusCode, 429);
  assert.equal(grant.mock.callCount(), 1);
  t.mock.timers.tick(5 * minute);
  assert.equal((await get()).statusCode, 200);
});
