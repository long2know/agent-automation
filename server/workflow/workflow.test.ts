import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { automationSchema, type ExecutionStep } from "../../shared/index.js";
import type { App, ResolvedConnection, RunContext } from "../core.js";
import { pool } from "../db.js";
import { AppError, Suspension } from "../errors.js";
import { migrate } from "../migrate.js";
import { notifications } from "../notifications/index.js";
import { matches, resolveStep } from "./expressions.js";
import { approve, executeWorkflow } from "./index.js";
import { completedSteps, saveStep } from "./progress.js";

const target = randomUUID();

function workflow(steps: unknown[], previous?: unknown) {
  const spec = automationSchema.parse({ type: "workflow", name: "Synthetic workflow", steps });
  const execution = randomUUID();
  const owner = randomUUID();
  const lease = randomUUID();
  const records = new Map<string, Omit<ExecutionStep, "durationMs"> & { started_at: Date }>();
  const events: unknown[] = [];
  async function query(sql: string, args: unknown[] = []) {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return {};
    if (sql.includes("SELECT result FROM executions")) {
      assert.deepEqual(args, [owner, target, execution]);
      return { rows: previous ? [{ result: previous }] : [] };
    }
    if (args[0] !== execution || args[1] !== owner || args[2] !== lease) return { rows: [], rowCount: 0 };
    if (sql.includes("FROM execution_steps")) {
      return { rows: [...records.values()].filter((r) => ["succeeded", "skipped"].includes(r.status)) };
    }
    if (sql.includes("INSERT INTO execution_steps")) {
      const key = String(args[3]);
      const row = {
        key,
        status: String(args[4]),
        input: JSON.parse(String(args[5])),
        output: args[6] ? JSON.parse(String(args[6])) : null,
        error: args[7] ? String(args[7]) : null,
        started_at: records.get(key)?.started_at ?? new Date(Date.now()),
      };
      records.set(key, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes("FOR UPDATE")) return { rowCount: 1 };
    throw new Error("Unexpected workflow query");
  }
  const client = { query, release() {} };
  const app = {
    db: { query, connect: async () => client },
    tools: {},
    connections: {},
    notifications: {},
  } as unknown as App;
  const now = new Date().toISOString();
  const ctx: RunContext = {
    app,
    run: {
      ownerId: owner,
      id: execution,
      name: spec.name,
      spec,
      source: "manual",
      automationId: target,
      leaseToken: lease,
      status: "running",
      attempt: 1,
      ancestry: [],
      dryRun: false,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null,
      error: null,
      result: null,
      conversationId: null,
    },
    key: "root",
    signal: new AbortController().signal,
    async event(...args) {
      events.push(args);
    },
    async load() {},
    async save() {},
    async approve() {
      assert.fail("Unexpected approval");
    },
  };
  return { ctx, records, events, client };
}

test("hybrid retries reuse typed outputs and step keys without repeating completed operations", async () => {
  const { ctx, records, client } = workflow([
    { id: "load", kind: "tool", tool: "records.list", connectionId: target, approval: true },
    {
      id: "project",
      kind: "transform",
      value: { nested: ["{{load.items.0}}", "{{load.count}}"], active: "{{load.active}}" },
    },
    {
      id: "unused",
      kind: "agent",
      agentId: target,
      prompt: "Ignore",
      when: { path: "load.count", operator: "lt", value: 1 },
    },
    { id: "summary", kind: "agent", agentId: target, prompt: "{{skill:Summarize}} {{project}}" },
    { id: "send", kind: "notify", channelId: target, message: "Result: {{summary}}" },
    { id: "halt", kind: "stop" },
    { id: "never", kind: "tool", tool: "records.remove" },
  ]);
  const source = { items: [{ id: 2 }], count: 1, active: false };
  const calls: string[] = [];
  ctx.app.tools.invoke = async (step, call, grants) => {
    assert.equal(records.get(step.key)?.status, "running");
    assert.deepEqual(call, { name: "records.list", connectionId: target, input: {}, approval: true });
    assert.equal(grants, undefined);
    calls.push(step.key);
    return source;
  };
  ctx.app.runAgent = async (step, input) => {
    calls.push(step.key);
    assert.equal(input.prompt, '{{skill:Summarize}} {"nested":[{"id":2},1],"active":false}');
    if (calls.length === 2) throw new AppError(503, "busy", "Try later", 30);
    return "One record";
  };
  ctx.app.notifications.send = async (_, delivery, db) => {
    assert.equal(db, client);
    assert.equal(delivery.message, "Result: One record");
    assert.equal(delivery.channelId, target);
    calls.push(delivery.dedupKey);
  };
  await assert.rejects(executeWorkflow(ctx), { code: "busy", retryAfter: 30 });
  assert.equal(records.get("summary")?.status, "failed");
  assert.equal(records.get("unused")?.status, "skipped");
  const result = await executeWorkflow(ctx);
  assert.deepEqual(result, {
    load: source,
    project: { nested: [{ id: 2 }, 1], active: false },
    summary: "One record",
    send: { queued: true },
    halt: { stopped: true },
  });
  assert.deepEqual(await executeWorkflow(ctx), result);
  assert.deepEqual(calls, ["load", "summary", "summary", `workflow:${ctx.run.id}:send`]);
  assert.equal(ctx.key, "root");
});

test("a wait survives early wakes and a false condition ends the run, including on resume", async (t) => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const { ctx, records } = workflow(
    [
      { id: "delay", kind: "wait", seconds: 15 },
      { id: "state", kind: "transform", value: { count: 1 } },
      { id: "check", kind: "condition", condition: { path: "state.count", operator: "changed" } },
      { id: "unused", kind: "notify", message: "Should not send" },
    ],
    { state: { count: 1 } },
  );
  for (now of [10_000, 24_999]) {
    await assert.rejects(executeWorkflow(ctx), (error: unknown) => {
      assert.ok(error instanceof Suspension);
      assert.equal(error.reason, "waiting");
      assert.equal(error.until.getTime(), 25_000);
      return true;
    });
    assert.equal(records.get("delay")?.status, "waiting");
  }
  now = 25_000;
  const expected = { delay: { seconds: 15 }, state: { count: 1 }, check: false };
  assert.deepEqual(await executeWorkflow(ctx), expected);
  assert.deepEqual(await executeWorkflow(ctx), expected);
  assert.ok(!records.has("unused"));
});

test("references are single-pass JSON paths and conditions do not coerce unrelated types", () => {
  const outputs = { load: { old: null, item: "{{other}}", count: 4 } };
  const step = { kind: "transform", id: "x" } as const;
  for (const ref of [
    "load.constructor",
    "load.__proto__.x",
    "load.toString",
    "load.count+1",
    "load..x",
    "future",
    "load[0]",
  ]) {
    assert.throws(() => resolveStep({ ...step, value: { ref: `{{${ref}}}` } }, outputs), { code: "invalid" });
  }
  assert.deepEqual(resolveStep({ ...step, value: { ref: "{{load.item}}" } }, outputs), {
    ...step,
    value: { ref: "{{other}}" },
  });
  assert.throws(() =>
    resolveStep(
      { id: "a", kind: "agent", agentId: target, session: "fresh", prompt: "{{source}}" },
      { source: "{{skill:untrusted}}" },
    ),
  );
  const path = "load.count";
  assert.equal(matches({ path, operator: "gte", value: "2" }, outputs, null), false);
  assert.equal(matches({ path, operator: "changed" }, outputs, undefined), false);
  assert.equal(matches({ path, operator: "changed" }, outputs, { load: { count: 2 } }), true);
  assert.equal(matches({ path: "load.old", operator: "eq", value: null }, outputs, null), true);
  assert.equal(matches({ path: "load.missing", operator: "ne", value: 1 }, outputs, null), false);
});

test("dry runs use tool previews and avoid models, notifications, approvals, health writes and waits", async () => {
  const { ctx, records } = workflow([
    { id: "inspect", kind: "tool", tool: "records.update", approval: true },
    { id: "join", kind: "transform", value: { id: "{{inspect.generatedId}}" } },
    { id: "agent", kind: "agent", agentId: target, prompt: "Review" },
    { id: "followUp", kind: "tool", tool: "records.read", input: { id: "{{agent.record}}" } },
    { id: "message", kind: "notify", message: "{{agent}}" },
    { id: "review", kind: "approval", message: "Continue?" },
    { id: "health", kind: "health", connectionId: target },
    { id: "delay", kind: "wait", seconds: 10 },
  ]);
  ctx.run.dryRun = true;
  ctx.app.tools.invoke = async (step) => {
    assert.equal(step.run.dryRun, true);
    assert.equal(step.key, "inspect");
    return { dryRun: true };
  };
  assert.deepEqual(await executeWorkflow(ctx), { inspect: { dryRun: true } });
  assert.equal([...records.values()].filter((row) => row.status === "skipped").length, 7);
});

test("a standalone approval pauses before a later operation and resumes the same resolved proposal", async () => {
  const { ctx, records } = workflow([
    { id: "load", kind: "transform", value: { count: 5 } },
    { id: "decision", kind: "approval", message: "Publish {{load.count}} items?" },
    { id: "publish", kind: "tool", tool: "records.update" },
  ]);
  let accepted = false;
  ctx.approve = async (key, action, details) => {
    assert.deepEqual(
      [key, action, details],
      ["workflow:decision", "Publish 5 items?", { stepId: "decision" }],
    );
    if (!accepted) throw new Suspension(new Date(Date.now() + 60_000), "approval");
  };
  ctx.app.tools.invoke = async () => ({ published: true });
  await assert.rejects(executeWorkflow(ctx), { reason: "approval" });
  assert.equal(records.get("decision")?.status, "approval");
  assert.ok(!records.has("publish"));
  accepted = true;
  await executeWorkflow(ctx);
  assert.equal(records.get("decision")?.status, "succeeded");
  assert.deepEqual(records.get("publish")?.output, { published: true });
});

test("health checks keep credentials private and credential-bearing tool output never reaches a later step", async () => {
  const { ctx, records, events } = workflow([
    { id: "health", kind: "health", connectionId: target },
    { id: "unsafe", kind: "tool", tool: "records.read" },
    { id: "agent", kind: "agent", agentId: target, prompt: "{{unsafe}}" },
  ]);
  const connection: ResolvedConnection = {
    id: target,
    credentials: { token: "synthetic" },
    ownerId: ctx.run.ownerId,
    kind: "mcp",
    name: "Example",
    config: {},
    grants: [],
    revision: 1,
    accessRevision: 1,
    visibility: "private",
    status: "unverified",
    lastSuccess: null,
    createdAt: ctx.run.createdAt,
    updatedAt: ctx.run.updatedAt,
  };
  ctx.app.connections.get = async (owner, id) => {
    assert.equal(owner, ctx.run.ownerId);
    assert.equal(id, target);
    return connection;
  };
  ctx.app.tools.test = async (_, selected) => assert.equal(selected, connection);
  ctx.app.connections.status = async (_, status) => assert.equal(status, "connected");
  ctx.app.tools.invoke = async () => ({ data: { apiKey: "synthetic" } });
  await assert.rejects(executeWorkflow(ctx), { code: "invalid" });
  assert.equal(records.get("health")?.status, "succeeded");
  assert.equal(records.get("unsafe")?.status, "failed");
  assert.ok(!records.has("agent"));
  assert.doesNotMatch(JSON.stringify([[...records.values()], events]), /synthetic/);
});

test("an outdated execution lease cannot dispatch and cancellation stops at the step boundary", async () => {
  const { ctx, records } = workflow([{ id: "test", kind: "tool", tool: "records.update" }]);
  const lease = ctx.run.leaseToken;
  ctx.run.leaseToken = randomUUID();
  await assert.rejects(executeWorkflow(ctx), { code: "conflict" });
  ctx.signal = AbortSignal.abort();
  await assert.rejects(executeWorkflow(ctx), { name: "AbortError" });
  assert.equal(records.size, 0);
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.run.leaseToken = lease;
  ctx.app.tools.invoke = async () => {
    controller.abort();
    return { done: true };
  };
  await assert.rejects(executeWorkflow(ctx), { name: "AbortError" });
  assert.equal(records.get("test")?.output, null);
});

async function leasedWorkflow(t: TestContext) {
  const step = {
    kind: "tool",
    id: "publish",
    tool: "records.update",
    input: { count: 3, active: false },
    approval: true,
  } as const;
  const { ctx } = workflow([step]);
  const { run } = ctx;
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  assert.equal(db.dialect, "sqlite");
  await migrate(db);
  ctx.app.db = db;
  ctx.app.notifications = notifications;
  await db.query("INSERT INTO users (id,uid,name) VALUES ($1,'owner','Owner')", [run.ownerId]);
  await db.query(
    `INSERT INTO executions (id,owner_id,spec,source,status,lease_token,lease_until)
     VALUES ($1,$2,$3,'manual','running',$4,time_add(now(),60000))`,
    [run.id, run.ownerId, run.spec, run.leaseToken],
  );
  return { ctx, db, step };
}

test("SQLite checkpoint retries accept reordered input, preserve partial outputs and fence cancellation", async (t) => {
  const { ctx, db, step } = await leasedWorkflow(t);
  const started = await saveStep(ctx, step, "running");
  assert.ok(started.started_at instanceof Date);
  await assert.rejects(saveStep(ctx, { ...step, input: { count: 4, active: false } }, "running"), {
    code: "conflict",
  });
  await db.query(
    `INSERT INTO tool_invocations (execution_id,key,name,input,status)
     VALUES ($1,'publish:turn:1:call:0',$2,$3,'partial')`,
    [ctx.run.id, step.tool, step.input],
  );
  const output = { updated: [1, 2], complete: false };
  const retry = { ...step, input: { active: false, count: 3 } };
  const saved = await saveStep(ctx, retry, "succeeded", output);
  assert.equal(saved.status, "partial");
  assert.deepEqual(saved.started_at, started.started_at);
  assert.deepEqual((await completedSteps(ctx)).get(step.id), output);
  await assert.rejects(saveStep(ctx, step, "running"), { code: "conflict" });
  await db.query("UPDATE executions SET cancel_requested=true WHERE id=$1", [ctx.run.id]);
  await assert.rejects(saveStep(ctx, { ...step, id: "next" }, "running"), { code: "conflict" });
});

test("SQLite concurrent approval requests share one alert and bind to the exact proposal and lease", async (t) => {
  const { ctx, db, step } = await leasedWorkflow(t);
  const propose = (input: object) => approve(ctx, step.id, step.tool, { input });
  const pending = () =>
    assert.rejects(
      propose(step.input),
      (err: unknown) => err instanceof Suspension && err.until instanceof Date,
    );
  await Promise.all([pending(), pending()]);
  assert.equal((await db.query("SELECT id FROM notifications")).rowCount, 1);
  await db.query("UPDATE approvals SET status='approved' WHERE execution_id=$1", [ctx.run.id]);
  await propose({ active: false, count: 3 });
  await assert.rejects(propose({ active: false, count: "3" }), { code: "conflict" });
  await db.query("UPDATE executions SET lease_token=$1 WHERE id=$2", [randomUUID(), ctx.run.id]);
  await assert.rejects(propose(step.input), { code: "conflict" });
});
