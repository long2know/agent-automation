import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { FastifyInstance } from "fastify";
import type {
  Automation,
  Connection,
  Execution,
  MigrationResult,
  Notification,
  Page,
  SyncRecord,
} from "../../shared/index.js";
import { headers, runNext, setup } from "../integration/harness.js";

const activity = {
  stravaId: "123456789123456789",
  title: "Indoor walk",
  start: "2026-01-01T20:00:00Z",
  type: "Walk",
  description: "Only publish official results: https://race.example.test/results?id=1&year=2026",
};
const tcx = `<TrainingCenterDatabase><Activities><Activity Sport="Other">
  <Lap StartTime="${activity.start}"><TotalTimeSeconds>60</TotalTimeSeconds><DistanceMeters>100</DistanceMeters>
  <Track><Trackpoint><Time>${activity.start}</Time><HeartRateBpm><Value>92</Value></HeartRateBpm></Trackpoint>
  <Trackpoint><Time>2026-01-01T20:01:00Z</Time><DistanceMeters>100</DistanceMeters>
  <HeartRateBpm><Value>100</Value></HeartRateBpm></Trackpoint></Track></Lap></Activity></Activities></TrainingCenterDatabase>`;

async function form<T>(
  api: FastifyInstance,
  path: string,
  fields: Record<string, string>,
  filename: string,
  contents: string,
) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  body.set("file", new Blob([contents]), filename);
  const encoded = new Response(body);
  const response = await api.inject({
    url: `/api/fitness/${path}`,
    method: "POST",
    remoteAddress: "127.0.0.1",
    headers: { ...headers("alice"), "content-type": encoded.headers.get("content-type") ?? "" },
    payload: Buffer.from(await encoded.arrayBuffer()),
  });
  assert.ok(
    response.statusCode >= 200 && response.statusCode < 300,
    `${path} returned ${response.statusCode}: ${response.body}`,
  );
  return response.json<T>();
}

async function accounts({ alice }: Awaited<ReturnType<typeof setup>>) {
  const source = await alice.create<Connection>("/connections", {
    kind: "strava",
    name: "Exports",
    config: { auth: "export", accountId: "athlete-1" },
  });
  const destination = await alice.create<Connection>("/connections", {
    kind: "endurain",
    name: "Destination",
    config: { auth: "bearer", endpoint: "https://models.example.test", accountId: "member-1" },
    credentials: { token: "synthetic-fitness-token" },
  });
  return { sourceId: source.id, destinationId: destination.id };
}

test("state migration previews, skips duplicates and retains ambiguous imports without account material", async (t) => {
  const env = await setup(t);
  const ids = await accounts(env);
  const state = JSON.stringify({
    processedStravaIds: [activity.stravaId, "123", "123"],
    history: [{ stravaId: "123", title: "Training", credentials: "never-import" }],
    pendingImports: { "456": { jobId: randomUUID() }, "789": { title: "Unknown outcome" } },
    lastRun: "2026-01-02T00:00:00Z",
  });
  const migrate = (dryRun: boolean) =>
    form<MigrationResult>(env.api, "migrate", { ...ids, dryRun: String(dryRun) }, "state.json", state);
  assert.deepEqual(await migrate(true), {
    dryRun: true,
    processed: 2,
    pending: 1,
    ambiguous: 1,
    duplicates: 1,
  });
  assert.equal((await env.alice.get<Page<SyncRecord>>("/fitness/records")).total, 0);
  assert.equal((await migrate(false)).processed, 2);
  assert.equal((await migrate(false)).duplicates, 5);
  const records = await env.alice.get<Page<SyncRecord>>("/fitness/records");
  assert.equal(records.total, 4);
  assert.ok(records.items.some((r) => r.stravaId === activity.stravaId));
  assert.equal(
    JSON.stringify((await env.app.db.query("SELECT * FROM sync_records")).rows).includes("never-import"),
    false,
  );
  assert.equal((await env.bob.get<Page<SyncRecord>>("/fitness/records")).total, 0);
});

test("processed history supersedes local discoveries and cross-file ingestion conflicts stay quarantined", async (t) => {
  const env = await setup(t);
  const ids = await accounts(env);
  const source = await env.alice.get<Connection>(`/connections/${ids.sourceId}`);
  const destination = await env.alice.get<Connection>(`/connections/${ids.destinationId}`);
  const { rows } = await env.app.db.query(
    `INSERT INTO sync_records
    (owner_id,source_id,destination_id,source_account,destination_account,strava_id,title,idempotency_key,status)
    VALUES ($1,$2,$3,$4,$5,'123','Unstaged',$6,'needs_file') RETURNING id`,
    [
      source.ownerId,
      source.id,
      destination.id,
      source.config.accountId,
      JSON.stringify([destination.config.endpoint, destination.config.accountId]),
      randomUUID(),
    ],
  );
  const jobId = randomUUID();
  const load = (pendingId: string, dryRun: boolean) =>
    form<MigrationResult>(
      env.api,
      "migrate",
      { ...ids, dryRun: String(dryRun) },
      "state.json",
      JSON.stringify({ processedStravaIds: ["123"], pendingImports: { [pendingId]: { jobId } } }),
    );
  const status = async () =>
    (await env.app.db.query("SELECT status FROM sync_records WHERE id=$1", [rows[0].id])).rows[0]?.status;
  assert.equal((await load("124", true)).processed, 1);
  assert.equal(await status(), "needs_file");
  assert.equal((await load("124", false)).pending, 1);
  assert.equal(await status(), "migrated");
  assert.equal((await load("125", true)).ambiguous, 2);
  assert.equal((await load("125", false)).ambiguous, 2);
  const records = await env.alice.get<Page<SyncRecord>>("/fitness/records");
  assert.equal(records.items.filter((record) => record.status === "needs_reconciliation").length, 2);
  assert.ok(records.items.every((record) => record.status !== "awaiting_import"));
});

test("accepted upload survives a metadata conflict and another job without a second import", async (t) => {
  const env = await setup(t);
  const { sourceId, destinationId } = await accounts(env);
  await form(env.api, "files", { sourceId, activity: JSON.stringify(activity) }, "walk.tcx", tcx);
  const job = randomUUID();
  const remoteId = randomUUID();
  const remote = {
    id: remoteId,
    name: "Original",
    private_notes: "Keep this",
    description: "Existing",
    activity_type: "other",
  };
  let refuse = true;
  let uploads = 0;
  const requests: string[] = [];
  let persistedKey: string | undefined;
  t.mock.method(globalThis, "fetch", async (target: URL | string, init?: RequestInit) => {
    const url = new URL(target);
    const path = url.pathname;
    requests.push(`${init?.method ?? "GET"} ${path}`);
    const headers = new Headers(init?.headers);
    if (
      url.origin !== "https://models.example.test" ||
      headers.get("authorization") !== "Bearer synthetic-fitness-token"
    ) {
      return new Response(null, { status: 403 });
    }
    if (path === "/api/v1/activities/upload" && init?.method === "POST") {
      uploads++;
      const { rows } = await env.app.db.query("SELECT idempotency_key FROM sync_records WHERE strava_id=$1", [
        activity.stravaId,
      ]);
      if (rows[0] && JSON.stringify(rows[0].idempotency_key) === headers.get("idempotency-key"))
        persistedKey = rows[0].idempotency_key;
      return Response.json(
        { id: job, kind: "activity_upload", status: "queued", activity_ids: [] },
        { status: 202, headers: { "Content-Location": `/api/v1/jobs/${job}`, "Retry-After": "0" } },
      );
    }
    if (path === `/api/v1/jobs/${job}`)
      return Response.json({
        id: job,
        kind: "activity_upload",
        status: "succeeded",
        activity_ids: [remoteId],
      });
    if (path === `/api/v1/activities/${remoteId}`) {
      if (init?.method === "PATCH") {
        if (refuse || headers.get("if-match") !== '"version-1"') return new Response(null, { status: 412 });
        Object.assign(remote, JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return Response.json(remote, { headers: { ETag: '"version-1"' } });
    }
    return new Response(null, { status: 404 });
  });

  async function sync(tool: string) {
    const automation = await env.alice.create<Automation>("/automations", {
      name: "Test sync",
      type: "sync",
      retryLimit: 0,
      steps: [{ id: "sync", kind: "tool", tool, connectionId: sourceId, input: { destinationId } }],
    });
    const run = await env.alice.run(automation.id);
    await runNext(env.app);
    return env.alice.execution(run.id);
  }
  const preview = await sync("fitness.previewSync");
  assert.equal(preview.status, "succeeded", preview.error ?? "preview");
  assert.deepEqual(requests, []);
  const incomplete = await sync("fitness.syncActivities");
  assert.equal(incomplete.status, "failed");
  assert.equal(incomplete.steps.find((step) => step.key === "sync")?.status, "partial");
  assert.equal(incomplete.steps.find((step) => step.key.startsWith("tool:"))?.status, "partial");
  assert.equal(uploads, 1, incomplete.error ?? "check import");
  assert.ok(persistedKey?.startsWith(`strava-${activity.stravaId}-`));
  const saved = async () => (await env.alice.get<Page<SyncRecord>>("/fitness/records")).items[0];
  assert.equal((await saved()).activityId, remoteId);
  assert.notEqual((await saved()).status, "completed");
  await env.alice.expect(409, "DELETE", `/connections/${sourceId}`);
  await env.alice.expect(409, "DELETE", `/connections/${destinationId}`);
  refuse = false;
  const manual = await env.alice.post<Execution>(
    "/tools/run",
    {
      name: "fitness.syncActivities",
      connectionId: sourceId,
      input: { destinationId },
    },
    202,
  );
  await runNext(env.app);
  const resumed = await env.alice.execution(manual.id);
  assert.equal(resumed.status, "succeeded", resumed.error ?? "resume");
  const alerts = await env.alice.get<Page<Notification>>("/notifications");
  const note = alerts.items.find((item) => item.executionId === manual.id);
  assert.ok(note?.message.includes(activity.title) && note.message.includes(activity.stravaId));
  assert.equal((await saved()).status, "completed");
  assert.equal(remote.name, activity.title);
  assert.ok(remote.private_notes.startsWith("Keep this"));
  assert.ok(remote.private_notes.includes(`https://www.strava.com/activities/${activity.stravaId}`));
  assert.ok(remote.description.includes("https://race.example.test/results?id=1&year=2026"));
  assert.ok(!remote.description.includes("Only publish"));
  assert.equal((await sync("fitness.syncActivities")).status, "succeeded");
  assert.equal(uploads, 1);
});

test("a lost upload response cannot be retried as a new import, even after restart", async (t) => {
  const activityId = randomUUID();
  let uploads = 0;
  let linked = false;
  const env = await setup(t, async (target, init) => {
    if (init?.method === "POST") {
      uploads++;
      throw new Error("Connection closed before an acknowledgement");
    }
    if (String(target).endsWith(`/activities/${activityId}`)) {
      return Response.json({
        id: activityId,
        name: activity.title,
        start: activity.start,
        strava_activity_id: linked ? activity.stravaId : null,
      });
    }
    return new Response(null, { status: 404 });
  });
  const { sourceId, destinationId } = await accounts(env);
  await form(env.api, "files", { sourceId, activity: JSON.stringify(activity) }, "walk.tcx", tcx);
  const job = await env.alice.create<Automation>("/automations", {
    name: "Recover",
    type: "sync",
    steps: [
      {
        kind: "tool",
        id: "transfer",
        tool: "fitness.syncActivities",
        connectionId: sourceId,
        input: { destinationId },
      },
    ],
  });
  const initial = await env.alice.run(job.id);
  await runNext(env.app);
  assert.equal((await env.alice.execution(initial.id)).status, "failed");
  const record = (await env.alice.get<Page<SyncRecord>>("/fitness/records")).items[0];
  assert.equal(record.status, "needs_reconciliation");
  const fresh = await env.restart();
  const next = await fresh.alice.run(job.id);
  await runNext(fresh.app);
  assert.equal((await fresh.alice.execution(next.id)).status, "failed");
  assert.equal(uploads, 1);
  const route = `/fitness/records/${record.id}/reconcile`;
  await fresh.bob.expect(404, "POST", route, { activityId });
  await fresh.alice.expect(409, "POST", route, { activityId });
  linked = true;
  const reconciled = await fresh.alice.post<SyncRecord>(route, { activityId });
  assert.equal(reconciled.activityId, activityId);
  assert.equal(reconciled.status, "imported");
});
