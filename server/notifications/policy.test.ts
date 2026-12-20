import assert from "node:assert/strict";
import { test } from "node:test";
import {
  automationSchema,
  type Execution,
  type NotificationPolicy,
  settingsSchema,
} from "../../shared/index.js";
import type { App, DbClient } from "../core.js";
import { pool } from "../db.js";
import { migrate } from "../migrate.js";
import { notifications } from "./index.js";
import { quietUntil } from "./outbox.js";
import { completion } from "./policy.js";

const origin = "https://automation.example.test";
const channelId = "4faa58ac-d489-4ce3-ad7d-e4bdc42a13d5";
const spec = automationSchema.parse({
  name: "Evening run",
  type: "sync",
  steps: [{ id: "sync", kind: "tool", tool: "fitness.syncActivities" }],
});
const timestamp = "2026-03-01T19:45:00Z";
const run: Execution = {
  id: "307095f8-3371-4689-a053-27e83f7b1248",
  ownerId: "222feaab-536b-4a6e-830a-fc04b273864b",
  automationId: "80a6d840-235e-4470-a8fd-ebb81dc822f5",
  conversationId: null,
  source: "schedule",
  name: spec.name,
  status: "succeeded",
  dryRun: false,
  attempt: 1,
  startedAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
  finishedAt: timestamp,
  result: { sync: { syncedCount: 0, skippedCount: 12, errorCount: 0, activities: [] } },
  error: null,
};

function client(...responses: unknown[][]) {
  const calls: { sql: string; args: unknown[] }[] = [];
  const db = {
    async query(sql: string, args: unknown[]) {
      calls.push({ sql, args });
      const rows = responses.shift() ?? [];
      return { rows, rowCount: rows.length };
    },
    release() {
      assert.fail("The caller owns the transaction");
    },
  } as unknown as DbClient;
  return { db, calls };
}

test("only selected terminal outcomes produce notifications, never previews", async () => {
  const decide = (policy: NotificationPolicy["policy"], changes: Partial<Execution> = {}) =>
    completion(client().db, { ...run, ...changes }, { ...spec, notification: { policy } }, origin);
  assert.equal(await decide("always", { dryRun: true }), undefined);
  assert.equal(await decide("always", { status: "approval" }), undefined);
  assert.ok(await decide("always", { status: "cancelled" }));
  assert.equal(await decide("never", { status: "failed" }), undefined);
  assert.ok(await decide("success"));
  assert.equal(await decide("success", { status: "failed" }), undefined);
  assert.equal(await decide("failure"), undefined);
  assert.ok(await decide("failure", { status: "failed" }));
  assert.equal(await decide("actionable"), undefined);
  assert.equal(await decide("changed", { result: { sync: { errorCount: 1 } } }), undefined);
  assert.ok(await decide("changed", { result: { sync: { changedCount: 1 } } }));
});

test("fitness defaults combine verified activities and errors without repeating an explicit send", async () => {
  const first = { title: "Morning run", stravaId: "9007199254740993", status: "completed" };
  const result = {
    sync: {
      syncedCount: 2,
      skippedCount: 1,
      errorCount: 1,
      activities: [
        first,
        { title: "Walk", stravaId: "23", status: "completed" },
        { title: "Old ride", stravaId: "6", status: "skipped" },
        { title: "Partial import", stravaId: "12", status: "needs_reconciliation" },
      ],
    },
  };
  const delivery = await completion(client([{ output: result.sync }]).db, { ...run, result }, spec, origin);
  assert.ok(delivery);
  assert.match(delivery.message, /Morning run.*9007199254740993.*Walk.*23/);
  assert.match(delivery.message, /1 sync error/);
  assert.doesNotMatch(delivery.message, /Old ride|Partial import/);
  assert.ok(delivery.message.includes(`${origin}/history/${run.id}`));
  result.sync.errorCount = 0;
  const explicit = client([{ output: result.sync }], [{}]);
  assert.equal(await completion(explicit.db, { ...run, result }, spec, origin), undefined);
});

test("a deterministic sync counts each invocation once and ignores copied and fabricated transform data", async () => {
  const sync = {
    syncedCount: 1,
    errorCount: 0,
    skippedCount: 3,
    activities: [{ title: "Run", stravaId: "24", status: "completed" }],
  };
  const spoof = {
    syncedCount: 99,
    errorCount: 4,
    skippedCount: 123,
    changedCount: 99,
    status: "failed",
    activities: [{ title: "Fabricated", stravaId: "25", status: "completed" }],
  };
  const job = automationSchema.parse({
    ...spec,
    steps: [
      ...spec.steps,
      { kind: "transform", id: "copy", value: {} },
      { kind: "transform", id: "fake", value: spoof },
    ],
    notification: {
      policy: "changed",
      template: "{{syncedCount}}/{{errorCount}}/{{skippedCount}}: {{activities}}",
    },
  });
  const execution = { ...run, result: { sync, copy: sync, fake: spoof } };
  const item = await completion(client([{ output: sync }]).db, execution, job, origin);
  assert.equal(item?.message, "1/0/3: Run (Strava 24)");
  assert.equal(await completion(client().db, execution, job, origin), undefined);
  assert.equal(
    await completion(client().db, execution, { ...job, notification: spec.notification }, origin),
    undefined,
  );
});

test("failed partial runs count verified direct and agent sync calls, not retained workflow copies", async () => {
  const job = automationSchema.parse({
    ...spec,
    steps: [
      ...spec.steps,
      { id: "review", kind: "agent", prompt: "Continue syncing", agentId: run.automationId },
    ],
  });
  const sync = {
    syncedCount: 1,
    activities: [{ title: "Ride", stravaId: "101", status: "completed" }],
  };
  const { db, calls } = client([
    { output: sync },
    {
      output: {
        syncedCount: 1,
        errorCount: 1,
        activities: [{ title: "Walk", stravaId: "102", status: "completed" }],
      },
    },
  ]);
  const item = await completion(
    db,
    { ...run, status: "failed", result: { sync, review: { syncedCount: 100 } }, error: "Partial sync" },
    job,
    origin,
  );
  assert.match(calls[0].sql, /t\.status IN \('succeeded','partial','failed'\) AND t\.output IS NOT NULL/);
  assert.deepEqual(calls[0].args, [run.ownerId, run.id]);
  assert.match(item?.message ?? "", /Synchronized 2.*Ride.*101.*Walk.*102.*1 sync error.*Partial sync/);
});

test("a failed tool's saved outcome survives a missing workflow result under the failure policy", async () => {
  const { db } = client([
    {
      output: {
        syncedCount: 1,
        errorCount: 1,
        skippedCount: 0,
        activities: [{ title: "Hike", stravaId: "88", status: "completed" }],
      },
    },
  ]);
  const item = await completion(
    db,
    { ...run, status: "failed", result: null, error: "Import stopped" },
    { ...spec, notification: { policy: "failure" } },
    origin,
  );
  assert.match(item?.message ?? "", /Synchronized 1.*Hike.*88.*1 sync error.*Import stopped/);
});

test("state changes require a baseline, and repeated authorization alerts rearm on recovery", async () => {
  const failed = { ...run, status: "failed" as const, error: "Reauthorize your Strava connection" };
  const state = { ...spec, notification: { policy: "state" as const } };
  assert.equal(await completion(client().db, run, state, origin), undefined);
  assert.equal(await completion(client([], [run]).db, run, state, origin), undefined);
  assert.ok(await completion(client([], [failed]).db, run, state, origin));
  assert.equal(await completion(client([], [failed]).db, failed, spec, origin), undefined);
  const { db, calls } = client([], [run]);
  const alert = await completion(db, failed, spec, origin);
  assert.ok(alert?.message.includes("Reauthorize your Strava connection"));
  assert.deepEqual(calls[1].args, [run.ownerId, run.automationId, run.id]);
  assert.match(calls[1].sql, /v\.execution_id=prior\.id/);
  const denied = { ...failed, error: "Permission denied" };
  assert.equal(
    await completion(client([], [{ ...denied, authorization: true }]).db, denied, spec, origin),
    undefined,
  );
  assert.ok(await completion(client([], [{ ...denied, authorization: false }]).db, denied, spec, origin));
});

test("SQLite suppresses repeated failures only for authorization evidence in the prior run", async (t) => {
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  assert.equal(db.dialect, "sqlite");
  await migrate(db);
  const failed = { ...run, status: "failed" as const, error: "Permission denied" };
  await db.query("INSERT INTO users (id,uid,name) VALUES ($1,'owner','Owner')", [run.ownerId]);
  await db.query("INSERT INTO automations (id,owner_id,spec) VALUES ($1,$2,$3)", [
    run.automationId,
    run.ownerId,
    spec,
  ]);
  const prior = await db.query<{ id: string }>(
    `INSERT INTO executions (owner_id,automation_id,spec,source,status,error)
     VALUES ($1,$2,$3,'manual','failed',$4) RETURNING id`,
    [run.ownerId, run.automationId, spec, failed.error],
  );
  const id = prior.rows[0].id;
  await db.query(
    `INSERT INTO tool_invocations (execution_id,key,name,input,status,output)
     VALUES ($1,'sync','fitness.syncActivities','{}','partial',$2)`,
    [id, { activities: [null, "other", { status: "needs_authorization", stravaId: "17" }] }],
  );
  assert.equal(await completion(db, failed, spec, origin), undefined);
  await db.query("UPDATE tool_invocations SET output=$2 WHERE execution_id=$1", [
    id,
    { activities: ["needs_authorization", { status: "failed" }] },
  ]);
  assert.ok(await completion(db, failed, spec, origin));
  await db.query(
    "INSERT INTO execution_events (execution_id,type,message,data) VALUES ($1,'failed','Denied',$2)",
    [id, { code: "authorization_required" }],
  );
  assert.equal(await completion(db, failed, spec, origin), undefined);
});

test("summary templates expose selected fields, never agent-selected destinations or raw results", async () => {
  const job = automationSchema.parse({
    name: run.name,
    type: "agent",
    steps: [{ kind: "agent", id: "review", prompt: "Summarize", agentId: run.automationId }],
    notification: { policy: "summary", channelId, template: "{{name}} {{ status }}: {{summary}} ({{url}})" },
  });
  for (const review of ["Weekly report", { summary: "Weekly report", channelId: run.id, token: "private" }]) {
    const item = await completion(client().db, { ...run, result: { review } }, job, origin);
    assert.equal(item?.message, `Evening run succeeded: Weekly report (${origin}/history/${run.id})`);
    assert.equal(item.channelId, channelId);
  }
  assert.equal(await completion(client().db, run, job, origin), undefined);
});

test("quiet windows use local wall clocks including midnight, spring gaps and the repeated hour", () => {
  const until = (start: string, end: string, now: string) =>
    quietUntil(
      settingsSchema.parse({ timezone: "America/Los_Angeles", quietHours: { start, end } }),
      new Date(now),
    )?.toISOString();
  assert.equal(until("22:00", "07:00", "2026-03-08T06:00:00Z"), "2026-03-08T14:00:00.000Z");
  assert.equal(until("22:00", "07:00", "2026-03-08T14:00:00Z"), undefined);
  assert.equal(until("01:00", "02:30", "2026-03-08T09:15:00Z"), "2026-03-08T10:00:00.000Z");
  assert.equal(until("00:00", "01:30", "2026-11-01T09:15:00Z"), "2026-11-01T09:30:00.000Z");
});

test("approval messages bypass quiet hours and use the caller's deduplicated outbox", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(timestamp) });
  const recipient = {
    channelId: null,
    settings: { timezone: "UTC", quietHours: { start: "18:00", end: "20:00" } },
  };
  const { db, calls } = client([recipient], [], [recipient]);
  const app = { config: { publicOrigin: origin } } as App;
  const delivery = {
    ownerId: run.ownerId,
    executionId: run.id,
    message: "Approval required",
    dedupKey: `approval:${run.id}`,
  };
  await notifications.send(app, { ...delivery, urgent: true }, db);
  await notifications.send(app, { ...delivery, dedupKey: "ordinary" }, db);
  assert.deepEqual(calls[1].args.slice(0, 7), [
    run.ownerId,
    run.id,
    null,
    delivery.message,
    delivery.dedupKey,
    null,
    "sent",
  ]);
  assert.match(calls[1].sql, /ON CONFLICT \(owner_id,dedup_key\) DO NOTHING/);
  assert.deepEqual(calls[3].args.slice(5, 7), [new Date("2026-03-01T20:00:00Z"), "pending"]);
});

test("a removed grant blocks explicit sends without rolling back terminal execution history", async () => {
  const recipient = { settings: {}, channelId: null, channelRevision: null };
  const { db, calls } = client([recipient], [], [recipient]);
  const app = { config: { publicOrigin: origin } } as App;
  await assert.rejects(
    notifications.send(app, { ownerId: run.ownerId, channelId, message: "Hi", dedupKey: "explicit" }, db),
    { code: "not_found" },
  );
  await notifications.finished(app, run, { ...spec, notification: { policy: "success", channelId } }, db);
  assert.equal(calls[3].args[2], null);
  assert.equal(calls[3].args[6], "failed");
  assert.match(String(calls[3].args[8]), /Webhook unavailable/);
});

test("terminal delivery pins the current channel revision using only its public origin", async () => {
  const { db, calls } = client([], [{ settings: {}, channelId, endpoint: origin, channelRevision: 6 }]);
  const app = { config: { publicOrigin: origin, allowedOrigins: [origin] } } as App;
  await notifications.finished(app, run, { ...spec, notification: { policy: "success", channelId } }, db);
  assert.equal(calls[2].args[2], channelId);
  assert.equal(calls[2].args[6], "pending");
  assert.equal(calls[2].args[9], 6);
  assert.equal(JSON.stringify(calls[2].args).includes(origin), false);
});

test("a tool cannot enqueue a webhook using an approval for a previous access revision", async () => {
  const recipient = { settings: {}, channelId, endpoint: origin, channelRevision: 7 };
  const { db, calls } = client([recipient], [recipient]);
  const app = { config: { allowedOrigins: [origin] } } as App;
  const delivery = { ownerId: run.ownerId, channelId, message: "Approved report", dedupKey: "report" };
  await assert.rejects(notifications.send(app, { ...delivery, channelRevision: 6 }, db), {
    code: "conflict",
  });
  assert.equal(calls.length, 1);
  await notifications.send(app, { ...delivery, channelRevision: 7 }, db);
  assert.equal(calls[1].args[2], channelId);
  assert.equal(calls[2].args[6], "pending");
  assert.equal(calls[2].args[9], 7);
});
