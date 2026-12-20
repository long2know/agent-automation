import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Automation,
  Execution,
  ExecutionEvent,
  Notification,
  Page,
  SchedulePreview,
} from "../../shared/index.js";
import { azure, runNext, setup } from "./harness.js";

const tally = {
  name: "Activity count",
  type: "workflow",
  steps: [{ id: "count", kind: "transform", value: { total: 3 } }],
  notification: { policy: "never" },
};

test("a preview cannot report a false recovery and a deleted dependency cannot prevent pause", async (t) => {
  const { alice, bob, app } = await setup(t);
  const provider = await alice.create<{ id: string }>("/connections", azure);
  const job = await alice.create<Automation>("/automations", {
    name: "Check access",
    type: "health",
    retryLimit: 0,
    trigger: { type: "cron", cron: "0 23 * * *" },
    steps: [{ id: "check", kind: "health", connectionId: provider.id }],
  });
  const path = `/automations/${job.id}`;
  await alice.expect(204, "DELETE", `/connections/${provider.id}`);
  const missing = await alice.run(job.id);
  await runNext(app);
  assert.equal((await alice.execution(missing.id)).status, "failed");
  const failed = await alice.get<Automation>(path);
  const preview = await alice.run(job.id, true);
  await runNext(app);
  assert.equal((await alice.execution(preview.id)).status, "succeeded");
  const latest = await alice.get<Automation>(path);
  assert.equal(latest.lastStatus, "failed");
  assert.equal(latest.lastRun, failed.lastRun);
  await bob.expect(404, "POST", `${path}/pause`);
  const paused = await alice.post<Automation>(`${path}/pause`);
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRun, null);
});

test("overlapping completion triggers drain only the requested missed occurrences", async (t) => {
  const { app, alice } = await setup(t);
  for (const [missed, count] of [
    ["skip", 0],
    ["once", 1],
    ["catchup", 2],
  ] as const) {
    const parent = await alice.create<Automation>("/automations", tally);
    const child = await alice.create<Automation>("/automations", {
      ...tally,
      name: `After ${missed}`,
      trigger: { type: "completion", afterId: parent.id, missed },
      steps: [{ kind: "approval", id: "hold", message: "Review" }],
    });
    const runs = () => alice.get<Page<Execution>>(`/executions?automationId=${child.id}`);
    const complete = async () => {
      const run = await alice.run(parent.id);
      await runNext(app);
      assert.equal((await alice.execution(run.id)).status, "succeeded");
      await app.scheduler.tick(app);
    };
    await complete();
    await runNext(app);
    const active = (await runs()).items[0];
    assert.equal(active.status, "approval");
    await complete();
    await complete();
    assert.equal((await runs()).total, 1);
    await app.scheduler.cancel(app, child.ownerId, active.id);
    for (let i = 0; i <= count; i++) {
      await app.scheduler.tick(app);
      const ordered = await runs();
      if (i < count) {
        assert.equal(ordered.items[0].status, "queued");
        await app.scheduler.cancel(app, child.ownerId, ordered.items[0].id);
      } else assert.equal(ordered.total, 1 + count);
    }
  }
});

test("cancellation after dispatch closes the step and flags an unconfirmed external write", async (t) => {
  const { app, alice } = await setup(t);
  const dispatched = Promise.withResolvers<void>();
  app.native.push({
    manifest: {
      id: "fixture",
      name: "Test service",
      version: "1.0.0",
      icon: "Cloud",
      description: "Synthetic operation",
      authentication: [],
      capabilities: ["create"],
      configurationSchema: {},
      rateLimit: "None",
      tools: [
        {
          name: "fixture.publish",
          description: "Start operation",
          effect: "create",
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
    },
    execute: async (ctx) => {
      dispatched.resolve();
      return new Promise<never>((_, reject) =>
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }),
      );
    },
  });
  const run = await alice.post<Execution>("/tools/run", { name: "fixture.publish", input: {} }, 202);
  const work = runNext(app);
  await Promise.race([dispatched.promise, work.then(() => assert.fail("Write was not dispatched"))]);
  await alice.expect(204, "POST", `/executions/${run.id}/cancel`);
  await work;
  const stopped = await alice.execution(run.id);
  assert.equal(stopped.status, "cancelled");
  assert.ok(stopped.steps.every((step) => step.status !== "running"));
  assert.equal(stopped.steps.find((step) => step.key.startsWith("tool:"))?.status, "needs_reconciliation");
});

test("manual runs keep the submitted workflow, typed references and private history without AI", async (t) => {
  const { alice, bob, app } = await setup(t);
  const job = await alice.create<Automation>("/automations", {
    ...tally,
    steps: [
      ...tally.steps,
      { id: "check", kind: "condition", condition: { path: "count.total", operator: "gt", value: 0 } },
      {
        id: "empty",
        kind: "notify",
        message: "No activities",
        when: { path: "count.total", operator: "eq", value: 0 },
      },
      { id: "summary", kind: "transform", value: { activities: "{{count.total}}" } },
      { id: "report", kind: "notify", message: "Processed {{summary.activities}} activities" },
    ],
  });
  const route = `/automations/${job.id}`;
  await bob.expect(404, "GET", route);
  await bob.expect(404, "POST", `${route}/run`, {});
  const run = await alice.run(job.id);
  assert.equal(run.source, "manual");
  assert.equal(run.ownerId, job.ownerId);
  await alice.expect(409, "POST", `${route}/run`, {});
  await alice.put(route, { ...tally, name: "Edited after enqueue" });
  const history = `/executions/${run.id}`;
  await bob.expect(404, "POST", `${history}/cancel`);
  assert.ok(await runNext(app));
  const done = await alice.execution(run.id);
  assert.equal(done.status, "succeeded", done.error ?? undefined);
  assert.equal(done.name, job.name);
  assert.deepEqual(done.steps.find((step) => step.key === "summary")?.output, { activities: 3 });
  assert.deepEqual(done.usage, []);
  const events = await alice.get<ExecutionEvent[]>(`${history}/events`);
  assert.ok(events.length > 1);
  assert.deepEqual(await alice.get(`${history}/events?after=${events[0].id}`), events.slice(1));
  for (const path of [history, `${history}/events`, `${history}/stream`]) await bob.expect(404, "GET", path);
  assert.equal((await bob.get<Page<Execution>>("/executions")).total, 0);

  const inbox = await alice.get<Page<Notification>>("/notifications");
  assert.equal(inbox.total, 1);
  const note = inbox.items[0];
  assert.equal(note.message, "Processed 3 activities");
  assert.equal(note.executionId, run.id);
  assert.equal((await bob.get<Page<Notification>>("/notifications")).total, 0);
  await bob.expect(404, "POST", `/notifications/${note.id}/read`);
  await alice.expect(204, "POST", `/notifications/${note.id}/read`);
  assert.equal((await alice.get<Page<Notification>>("/notifications")).items[0].read, true);
});

test("Pacific cron survives restart; competing schedulers and workers process one missed occurrence", async (t) => {
  const { alice, app, restart } = await setup(t);
  const trigger = { type: "cron", cron: "0 23 * * *", timezone: "America/Los_Angeles", missed: "once" };
  const preview = await alice.post<SchedulePreview>("/schedules/preview", trigger);
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: trigger.timezone,
    hour: "2-digit",
    minute: "2-digit",
  });
  assert.equal(preview.times.length, 5);
  assert.ok(preview.times.every((instant) => clock.format(new Date(instant)) === "23:00"));
  const job = await alice.create<Automation>("/automations", {
    ...tally,
    trigger,
    notification: { policy: "success" },
  });
  const skipped = await alice.create<Automation>("/automations", {
    ...tally,
    name: "Skip missed runs",
    trigger: { ...trigger, missed: "skip" },
  });
  await app.db.query("UPDATE automations SET next_run=$1 WHERE id IN ($2,$3)", [
    new Date(Date.now() - 3600000),
    job.id,
    skipped.id,
  ]);
  const fresh = await restart();
  const { scheduler } = fresh.app;
  await Promise.all([scheduler.tick(fresh.app), scheduler.tick(fresh.app)]);
  const queue = await fresh.alice.get<Page<Execution>>("/executions");
  assert.equal(queue.total, 1);
  const run = queue.items[0];
  assert.equal(run.automationId, job.id);
  assert.equal(run.ownerId, job.ownerId);
  assert.equal(run.source, "schedule");
  const claims = await Promise.all([runNext(fresh.app), runNext(fresh.app, "worker-b")]);
  assert.equal(claims.filter(Boolean).length, 1);
  const done = await fresh.alice.execution(run.id);
  assert.equal(done.status, "succeeded", done.error ?? undefined);
  const updated = await fresh.alice.get<Automation>(`/automations/${job.id}`);
  assert.equal(updated.lastStatus, "succeeded");
  assert.ok(updated.nextRun && Date.parse(updated.nextRun) > Date.parse(run.createdAt));
  const inbox = await fresh.alice.get<Page<Notification>>("/notifications");
  assert.equal(inbox.total, 1);
  assert.equal(inbox.items[0].executionId, run.id);
  await fresh.app.notifications.finished(fresh.app, done, job);
  assert.deepEqual(await fresh.alice.get("/notifications"), inbox);
});

test("a live lease blocks only its owner; an interrupted run is recovered without reviving cancelled work", async (t) => {
  const { app, alice, bob, admin, restart } = await setup(t);
  await admin.put("/admin/settings", { concurrency: 1 });
  const first = await alice.create<Automation>("/automations", tally);
  const second = await alice.create<Automation>("/automations", { ...tally, name: "Later", priority: 5 });
  const independent = await bob.create<Automation>("/automations", tally);
  const interrupted = await alice.run(first.id);
  // Simulate a worker that acquired a lease and stopped before its first step.
  await app.db.query(
    `UPDATE executions SET status='running',started_at=now(),attempt=1,worker_id='interrupted',
      lease_token=gen_random_uuid(),lease_until=$2 WHERE id=$1`,
    [interrupted.id, new Date(Date.now() + 60000)],
  );
  const blocked = await alice.run(second.id);
  const independentRun = await bob.run(independent.id);
  assert.ok(await runNext(app));
  assert.equal((await bob.execution(independentRun.id)).status, "succeeded");
  assert.equal((await alice.execution(blocked.id)).status, "queued");
  await alice.expect(204, "POST", `/executions/${blocked.id}/cancel`);
  await app.db.query("UPDATE executions SET lease_until=$2 WHERE id=$1", [
    interrupted.id,
    new Date(Date.now() - 60000),
  ]);

  const fresh = await restart();
  assert.ok(await runNext(fresh.app, "worker-b"));
  assert.equal((await fresh.alice.execution(interrupted.id)).status, "succeeded");
  assert.equal((await fresh.alice.execution(blocked.id)).status, "cancelled");
  assert.equal(await runNext(fresh.app), false);
});
