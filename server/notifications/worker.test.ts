import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { App } from "../core.js";
import { pool } from "../db.js";
import { notFound } from "../errors.js";
import { migrate } from "../migrate.js";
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

function fixture(t: TestContext, ...responses: (Response | (() => Promise<Response>))[]) {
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
      async query(sql: string) {
        assert.match(sql, /SKIP LOCKED/);
        return { rows: [next] };
      },
      async connect() {
        return {
          async query(sql: string, args: unknown[]) {
            if (!sql.includes("UPDATE notifications")) return { rows: [] };
            updates.push(args);
            return { rows: [{ id: next.id, executionId: next.executionId, status: args[3] }] };
          },
          release() {},
        };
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

test("SQLite deduplicates the outbox and fences a late response and its history by the exact lease", async (t) => {
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  assert.equal(db.dialect, "sqlite");
  await migrate(db);
  const { app, requests, channel } = fixture(
    t,
    async () => {
      // Invalidate just the lease while the first delivery is in flight.
      await db.query("UPDATE notifications SET available_at=now()");
      return new Response(null, { status: 204 });
    },
    new Response(null, { status: 204 }),
  );
  app.db = db;
  const { ownerId, executionId, channelId, channelRevision, message } = claim;
  await db.query("INSERT INTO users (id,uid,name) VALUES ($1,'owner','Owner')", [ownerId]);
  await db.query(`INSERT INTO executions (id,owner_id,spec,source) VALUES ($1,$2,$3,'manual')`, [
    executionId,
    ownerId,
    { name: "Send" },
  ]);
  await db.query(
    `INSERT INTO connections (id,owner_id,name,kind,status,config,access_revision)
     VALUES ($1,$2,'Channel','webhook','connected',$3,$4)`,
    [channelId, ownerId, channel.config, channelRevision],
  );
  const delivery = { ownerId, executionId, channelId, channelRevision, message, dedupKey: "report" };
  await assert.rejects(notifications.send(app, { ...delivery, channelRevision: 1 }), { code: "conflict" });
  await Promise.all([notifications.send(app, delivery), notifications.send(app, delivery)]);
  const deliver = () => notifications.deliver(app, new AbortController().signal);
  const history = async () => {
    const { rows } = await db.query<{ data: unknown }>(
      "SELECT data FROM execution_events WHERE type='notification' ORDER BY id",
    );
    return rows.map((row) => row.data);
  };
  await deliver();
  const { rows } = await db.query<{ id: string; status: string }>("SELECT id,status FROM notifications");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "pending");
  const notificationId = rows[0].id;
  const queued = { notificationId, status: "pending" };
  assert.deepEqual(await history(), [queued]);
  await Promise.all([deliver(), deliver()]);
  assert.equal(requests.length, 2);
  assert.deepEqual(await history(), [queued, { notificationId, status: "sent", attempts: 2 }]);
});
