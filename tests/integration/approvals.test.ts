import assert from "node:assert/strict";
import { test } from "node:test";
import type { Approval, Automation, Connection, Notification, Page } from "../../shared/index.js";
import { runNext, setup, webhookOrigin } from "./harness.js";

const channelInput = {
  name: "Team inbox",
  kind: "webhook",
  config: { endpoint: `${webhookOrigin}/inbox`, auth: "bearer" },
  credentials: { token: "synthetic-webhook-token" },
};

async function gatedDelivery({ alice, app }: Awaited<ReturnType<typeof setup>>) {
  const channel = await alice.create<Connection>("/connections", channelInput);
  const job = await alice.create<Automation>("/automations", {
    name: "Send report",
    type: "workflow",
    steps: [
      { id: "batch", kind: "transform", value: { count: 3 } },
      {
        id: "publish",
        kind: "tool",
        tool: "notifications.sendWebhook",
        connectionId: channel.id,
        input: { message: "Activities: {{batch.count}}" },
        approval: true,
      },
    ],
    notification: { policy: "never" },
  });
  async function propose() {
    const run = await alice.run(job.id);
    assert.ok(await runNext(app));
    const paused = await alice.execution(run.id);
    assert.equal(paused.status, "approval", paused.error ?? undefined);
    const pending = await alice.get<Page<Approval>>(`/approvals?status=pending&executionId=${run.id}`);
    assert.equal(pending.total, 1);
    assert.equal(pending.items[0].executionId, run.id);
    return pending.items[0];
  }
  return { channel, job, propose };
}

test("only the owner can approve the exact tool call; restart and webhook retry keep one delivery", async (t) => {
  const calls: object[] = [];
  const suite = await setup(t, async (target, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(target),
      authorized: headers.get("authorization") === `Bearer ${channelInput.credentials.token}`,
      key: headers.get("idempotency-key"),
      body: init?.body,
    });
    return calls.length === 1
      ? new Response(null, { status: 429, headers: { "Retry-After": "120" } })
      : new Response(null, { status: 204 });
  });
  const { alice, bob } = suite;
  const { channel, propose } = await gatedDelivery(suite);
  const pending = await propose();
  assert.equal(pending.action, "notifications.sendWebhook");
  assert.equal(pending.details.connectionId, channel.id);
  assert.deepEqual(pending.details.input, { message: "Activities: 3" });
  assert.equal(JSON.stringify(pending).includes(channelInput.credentials.token), false);
  const alerts = await alice.get<Page<Notification>>("/notifications");
  assert.equal(alerts.total, 1);
  assert.equal(alerts.items[0].channelId, null);
  assert.equal(alerts.items[0].executionId, pending.executionId);
  const path = `/approvals/${pending.id}`;
  assert.equal((await bob.get<Page<Approval>>("/approvals")).total, 0);
  await bob.expect(404, "POST", path, { approve: true });
  await alice.expect(400, "POST", path, { approve: true, input: { message: "Other report" } });
  const decision = await alice.post<Approval>(path, { approve: true });
  assert.equal(decision.status, "approved");
  await alice.expect(409, "POST", path, { approve: false });

  const fresh = await suite.restart();
  assert.ok(await runNext(fresh.app, "worker-b"));
  const done = await fresh.alice.execution(pending.executionId);
  assert.equal(done.status, "succeeded", done.error ?? undefined);
  const inbox = await fresh.alice.get<Page<Notification>>("/notifications");
  assert.equal(inbox.total, 2);
  const note = inbox.items.find((entry) => entry.channelId === channel.id);
  assert.ok(note && note.status === "pending");
  assert.equal(calls.length, 0);
  const deliver = () => fresh.app.notifications.deliver(fresh.app, AbortSignal.timeout(5_000));
  await deliver();
  const deferred = await fresh.app.db.query(
    `SELECT 1 FROM notifications WHERE id=$1 AND status='pending' AND available_at>$2`,
    [note.id, new Date(Date.now() + 60000)],
  );
  assert.equal(deferred.rowCount, 1);
  await fresh.app.db.query("UPDATE notifications SET available_at=now() WHERE id=$1", [note.id]);
  await Promise.all([deliver(), deliver()]);
  const request = {
    url: channelInput.config.endpoint,
    authorized: true,
    key: note.id,
    body: JSON.stringify({ message: "Activities: 3" }),
  };
  assert.deepEqual(calls, [request, request]);
  const sent = await fresh.alice.get<Page<Notification>>("/notifications");
  assert.equal(sent.items.find((entry) => entry.id === note.id)?.status, "sent");
});

test("a queued approved message cannot be redirected by reconnecting the same webhook", async (t) => {
  const calls: string[] = [];
  const env = await setup(t, async (url) => {
    calls.push(String(url));
    return new Response(null, { status: 204 });
  });
  const { channel, propose } = await gatedDelivery(env);
  const approval = await propose();
  await env.alice.post(`/approvals/${approval.id}`, { approve: true });
  await runNext(env.app);
  const path = `/connections/${channel.id}`;
  await env.alice.post(`${path}/disconnect`);
  await env.alice.put(path, {
    ...channelInput,
    config: { ...channelInput.config, endpoint: `${webhookOrigin}/another-room` },
  });
  await env.app.notifications.deliver(env.app, AbortSignal.timeout(5000));
  assert.deepEqual(calls, []);
  const inbox = await env.alice.get<Page<Notification>>("/notifications");
  assert.equal(inbox.items.find((note) => note.channelId === channel.id)?.status, "failed");
});

test("dry runs, rejected or expired decisions and changes to an approved connection never dispatch", async (t) => {
  const suite = await setup(t);
  const { app, alice } = suite;
  const { channel, job, propose } = await gatedDelivery(suite);
  const dry = await alice.run(job.id, true);
  assert.ok(await runNext(app));
  assert.equal((await alice.execution(dry.id)).status, "succeeded");
  assert.equal((await alice.get<Page<Approval>>("/approvals")).total, 0);
  assert.equal((await alice.get<Page<Notification>>("/notifications")).total, 0);
  for (const scenario of ["rejected", "expired", "reconfigured"]) {
    const pending = await propose();
    const path = `/approvals/${pending.id}`;
    if (scenario === "expired") {
      await app.db.query("UPDATE approvals SET expires_at=$2 WHERE id=$1", [
        pending.id,
        new Date(Date.now() - 1000),
      ]);
      await alice.expect(409, "POST", path, { approve: true });
    } else {
      await alice.post(path, { approve: scenario === "reconfigured" });
      if (scenario === "reconfigured") {
        await alice.put(`/connections/${channel.id}`, {
          ...channelInput,
          credentials: { token: "new-token" },
        });
      }
    }
    assert.ok(await runNext(app));
    assert.equal((await alice.execution(pending.executionId)).status, "failed", scenario);
  }
  const inbox = await alice.get<Page<Notification>>("/notifications");
  assert.ok(inbox.items.every((item) => item.channelId === null));
});
