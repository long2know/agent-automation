import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { App } from "../core.js";
import { notFound } from "../errors.js";
import { notifications } from "./index.js";

const origin = "https://hook.example.test";
const token = "synthetic-notification-token";
const claim = {
  ownerId: "7d5f456c-5b2f-43fe-921d-a8dc2c7b25cb",
  id: "074bb718-1633-4452-9b5f-c613e7d2d0d1",
  executionId: "534613f8-bd75-462d-b0ee-fac6c510fd57",
  channelId: "ea27a4cb-c0f3-49c8-b2b8-eca442b19b1a",
  channelRevision: 7,
  enabled: true,
  settings: {},
  message: "Import completed",
  attempts: 1,
  lease: "2026-03-08 18:15:49.123456+00",
};

function fixture(t: TestContext, ...responses: (Response | (() => never))[]) {
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(url, init));
    const response = responses.shift();
    if (!response) throw new Error("Unexpected request");
    return typeof response === "function" ? response() : response;
  });
  const channel = {
    kind: "webhook",
    status: "connected",
    accessRevision: claim.channelRevision,
    revision: 12,
    config: { endpoint: `${origin}/notify` },
    credentials: { token, serviceUrl: `${origin}/notify` },
  };
  const checks: unknown[][] = [];
  const updates: unknown[][] = [];
  const logs: unknown[][] = [];
  const app = {
    config: { allowedOrigins: [origin], workerConcurrency: 1 },
    db: {
      async query(sql: string, args: unknown[]) {
        if (sql.includes("SKIP LOCKED")) return { rows: [next] };
        updates.push(args);
        return { rows: [] };
      },
    },
    connections: {
      async get(...args: unknown[]) {
        checks.push(args);
        return channel;
      },
    },
    log: { warn: (...args: unknown[]) => logs.push(args) },
  } as unknown as App;
  let next: Partial<typeof claim>;
  async function tick(changes: Partial<typeof claim> = {}, signal = new AbortController().signal) {
    next = { ...claim, ...changes };
    await notifications.deliver(app, signal);
  }
  return { tick, app, channel, checks, requests, updates, logs };
}

test("webhooks reauthorize the exact owner and target, keep credentials out of JSON and reuse one delivery key", async (t) => {
  const mock = fixture(
    t,
    new Response("private provider details", { status: 429, headers: { "Retry-After": "90" } }),
    new Response(null, { status: 204 }),
  );
  const start = Date.now();
  await mock.tick({
    message: `Status: ${token}; ${origin}/notify; Bearer other-private; password=sensitive`,
  });
  assert.deepEqual(mock.checks[0], [claim.ownerId, claim.channelId, "webhook"]);
  assert.deepEqual(mock.updates[0].slice(0, 4), [claim.ownerId, claim.id, 1, "pending"]);
  const scheduled = mock.updates[0][5];
  assert.ok(scheduled instanceof Date && scheduled.getTime() >= start + 90_000);
  const first = mock.requests[0];
  assert.equal(first.url, `${origin}/notify`);
  assert.equal(first.method, "POST");
  assert.equal(first.redirect, "manual");
  assert.equal(first.headers.get("authorization"), `Bearer ${token}`);
  assert.equal(first.headers.get("idempotency-key"), claim.id);
  assert.doesNotMatch(await first.text(), /synthetic|other-private|sensitive|hook\.example/);
  assert.doesNotMatch(JSON.stringify([mock.logs, mock.updates]), /synthetic|private|sensitive|hook\.example/);
  mock.channel.credentials.token = "";
  await mock.tick({ attempts: 2 });
  assert.equal(mock.checks.length, 2);
  assert.equal(mock.requests[1].headers.has("authorization"), false);
  assert.equal(mock.requests[1].headers.get("idempotency-key"), first.headers.get("idempotency-key"));
  assert.deepEqual(await mock.requests[1].json(), { message: claim.message });
  assert.equal(mock.updates[1][3], "sent");
});

test("a reconfigured destination permanently stops a queued retry even on the same origin", async (t) => {
  const mock = fixture(t, new Response(null, { status: 503 }));
  await mock.tick();
  assert.equal(mock.updates[0][3], "pending");
  mock.channel.config.endpoint = `${origin}/replacement`;
  mock.channel.accessRevision++;
  await mock.tick({ attempts: 2 });
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.updates[1][3], "failed");
  assert.equal(mock.updates[1][5], undefined);
  assert.doesNotMatch(JSON.stringify([mock.updates, mock.logs]), /replacement/);
});

test("disabled users, revoked grants and unapproved origins never reach the network", async (t) => {
  const mock = fixture(t);
  await mock.tick({ enabled: false });
  await mock.tick({ channelRevision: undefined });
  mock.channel.status = "disconnecting";
  await mock.tick();
  mock.channel.status = "connected";
  mock.channel.config.endpoint = "https://unapproved.example.test/";
  await mock.tick();
  mock.app.connections.get = async () => {
    throw notFound();
  };
  await mock.tick();
  assert.equal(mock.requests.length, 0);
  assert.deepEqual(
    mock.updates.map((update) => update[3]),
    ["failed", "failed", "failed", "failed", "failed"],
  );
});

test("the request deadline remains active after the headers without waiting for response data", async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  const mock = fixture(
    t,
    new Response(new ReadableStream({ cancel: () => Promise.withResolvers<void>().promise })),
  );
  await mock.tick();
  timeout.abort();
  assert.ok(mock.requests[0].signal.aborted);
  assert.equal(mock.updates[0][3], "sent");
});

test("redirects and permanent rejections stop immediately; transient retries cannot run indefinitely", async (t) => {
  const mock = fixture(
    t,
    new Response(null, { status: 307, headers: { Location: "https://other.example.test" } }),
    new Response("untrusted data", { status: 401 }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 503 }),
  );
  await mock.tick();
  await mock.tick();
  await mock.tick();
  await mock.tick({ attempts: 5 });
  await mock.tick({ attempts: 6 });
  assert.equal(mock.requests.length, 4);
  assert.deepEqual(
    mock.updates.map((update) => update[3]),
    ["failed", "failed", "pending", "failed", "failed"],
  );
  assert.doesNotMatch(JSON.stringify([mock.logs, mock.updates]), /untrusted|other\.example/);
});

test("interrupted delivery reschedules durably without exposing the abort reason", async (t) => {
  const controller = new AbortController();
  const mock = fixture(t, () => {
    controller.abort(new Error("private shutdown reason"));
    throw controller.signal.reason;
  });
  await mock.tick({}, controller.signal);
  await mock.tick({}, controller.signal);
  assert.equal(mock.updates.length, 1);
  assert.equal(mock.updates[0][3], "pending");
  assert.ok(mock.updates[0][5] instanceof Date);
  assert.doesNotMatch(JSON.stringify([mock.logs, mock.updates]), /private/);
});
