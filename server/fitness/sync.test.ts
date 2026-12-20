import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { Pool } from "pg";
import { activitySchema, automationSchema, syncSchema } from "../../shared/index.js";
import type { App, Database, ResolvedConnection, RunContext } from "../core.js";
import { pool } from "../db.js";
import { AppError, ToolFailure } from "../errors.js";
import { advanceCursor, incrementalRange, listActivities, listSchema, readSource } from "./discovery.js";
import { accounts } from "./identifiers.js";
import { fitnessConnectors } from "./index.js";
import { executionPlan, outcomeKey, type PriorImport, planSync, preview } from "./plan.js";
import { failureStatus, syncActivities } from "./sync.js";

const ownerId = randomUUID();
const executionId = randomUUID();
const source: ResolvedConnection = {
  id: randomUUID(),
  ownerId,
  kind: "strava",
  name: "Synthetic",
  config: { auth: "export", accountId: "123" },
  credentials: {},
  revision: 1,
  accessRevision: 1,
  status: "connected",
  visibility: "private",
  grants: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  lastSuccess: null,
};
const target: ResolvedConnection = {
  ...source,
  id: randomUUID(),
  kind: "endurain",
  credentials: { token: "synthetic-fixture" },
  config: { auth: "key", endpoint: "https://fixture.example.test/api/v1", accountId: "member-1" },
};
const scope = accounts(ownerId, source, target);
const options = syncSchema.parse({ destinationId: target.id });
const record: PriorImport = {
  source_id: source.id,
  execution_id: randomUUID(),
  status: "uploading",
  running: false,
  activity_id: null,
  job_id: null,
};
const item = { stravaId: "123456789123456789", title: "Fixture", hasFile: true };

test("preview distinguishes concurrent work, uncertain dispatch, pending jobs and metadata-only repair", () => {
  const plan = (previous: PriorImport) => preview({ ...item, previous }, scope, options, executionId);
  assert.equal(plan({ ...record, running: true }), "in_progress");
  assert.equal(plan(record), "needs_reconciliation");
  assert.equal(plan({ ...record, status: "needs_reconciliation" }), "needs_reconciliation");
  assert.equal(plan({ ...record, status: "awaiting_import", job_id: randomUUID() }), "awaiting_import");
  const imported = { ...record, job_id: randomUUID(), activity_id: randomUUID() };
  assert.equal(plan({ ...imported, status: "failed" }), "pending_metadata");
  assert.equal(plan({ ...imported, status: "completed" }), "skipped");
  assert.equal(plan({ ...record, status: "migrated" }), "skipped");
  assert.equal(preview({ ...item, hasFile: false }, scope, options, executionId), "needs_file");
});

test("unconfirmed post failures are never replayable while explicit refusals can retain the key", () => {
  for (const error of [
    new Error(),
    new DOMException("Abort", "AbortError"),
    new AppError(504, "timeout", "Timeout"),
    new AppError(502, "bad_response", "Unknown"),
  ]) {
    assert.equal(failureStatus("uploading", error), "needs_reconciliation");
  }
  assert.equal(failureStatus("uploading", new AppError(429, "rate_limited", "Wait")), "failed");
  assert.equal(failureStatus("awaiting_import", new AppError(504, "timeout", "Wait")), "awaiting_import");
  assert.equal(failureStatus("updating_metadata", new AppError(412, "metadata_conflict", "Retry")), "failed");
});

test("incremental overlap refreshes never crowd out the oldest outage gaps", async (t) => {
  const makeActivity = (day: number) =>
    activitySchema.parse({
      stravaId: String(day),
      title: `Synthetic ${day}`,
      type: "Walk",
      start: `2026-01-0${day}T12:00:00Z`,
    });
  const db: Database = new Pool();
  t.after(() => db.end());
  const replies = [
    [{ watermark: new Date(makeActivity(1).start) }],
    [4, 3, 2, 1].map((day) => ({ activity: makeActivity(day) })),
    [
      {
        ...record,
        status: "completed",
        activity_id: randomUUID(),
        strava_id: "1",
        activity: makeActivity(1),
      },
    ],
    [{ strava_id: "2" }, { strava_id: "3" }, { strava_id: "4" }],
  ];
  t.mock.method(db, "query", async () => ({ rows: replies.shift() }));
  const ctx = {
    app: { db } as App,
    run: { ownerId, id: executionId },
    signal: new AbortController().signal,
  } as RunContext;
  const plan = await planSync(ctx, source, scope, {
    ...options,
    count: 2,
    incremental: true,
    updateExisting: true,
  });
  assert.deepEqual(
    plan.map(({ stravaId }) => stravaId),
    ["2", "3"],
  );
});

const oauthSource: ResolvedConnection = {
  ...source,
  config: { auth: "oauth", accountId: "123" },
  credentials: {
    refreshToken: "synthetic",
    accessToken: "synthetic-access",
    expiresAt: String(Math.ceil(Date.now() / 1000) + 3600),
  },
};
for (const connection of [oauthSource, target]) {
  const name = `${connection.kind}.listActivities`;
  test(`${name} blocks agents and direct Azure model searches before fetching private data`, async (t) => {
    const strava = connection.kind === "strava";
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(strava ? [] : { items: [] }));
    const connector = fitnessConnectors.find((c) => c.manifest.id === connection.kind);
    assert.ok(connector);
    const app = {
      config: {
        allowStravaApi: true,
        stravaClientId: "fixture",
        stravaClientSecret: "fixture",
        allowedOrigins: ["https://fixture.example.test"],
      },
    } as App;
    const read = (...steps: unknown[]) => {
      const spec = automationSchema.parse({
        type: "workflow",
        name: "Synthetic",
        steps: [{ id: "activities", kind: "tool", tool: name, connectionId: connection.id }, ...steps],
      });
      const ctx = { app, run: { ownerId, spec }, signal: new AbortController().signal } as RunContext;
      return connector.execute(ctx, { name, input: {} }, connection);
    };
    await assert.rejects(
      read({ id: "agent", kind: "agent", agentId: randomUUID(), prompt: "{{activities}}" }),
      { code: "unsupported" },
    );
    await assert.rejects(
      read({
        id: "search",
        kind: "tool",
        tool: "search.azure",
        connectionId: randomUUID(),
        input: { query: strava ? "{{activities.0.title}}" : "{{activities.0.name}}" },
      }),
      { code: "unsupported" },
    );
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(await read(), []);
  });
}

test("incremental cursors isolate automations, accounts and normalized filters", async (t) => {
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  await db.query(`CREATE TABLE sync_cursors (
    owner_id TEXT, automation_id TEXT, scope TEXT, watermark TIMESTAMPTZ, updated_at TIMESTAMPTZ
  )`);
  await db.query(
    "CREATE UNIQUE INDEX cursor_scope ON sync_cursors(owner_id,coalesce(automation_id,''),scope)",
  );
  const ctx = { app: { db } as App, run: { ownerId, automationId: randomUUID() } } as RunContext;
  const input = { ...options, incremental: true, include: ["Ride", "Swim"] };
  const start = "2026-01-15T00:00:00Z";
  await advanceCursor(db, ctx, scope, input, start);
  const same = await incrementalRange(ctx, scope, { ...input, include: ["Swimming", "ride"] });
  assert.equal(same.bounds.after, Date.parse("2026-01-13T00:00:00Z"));
  const other = { ...ctx, run: { ...ctx.run, automationId: randomUUID() } };
  assert.equal((await incrementalRange(other, scope, input)).incremental, false);
  assert.equal((await incrementalRange(ctx, { ...scope, sourceAccount: "789" }, input)).incremental, false);
  assert.equal((await incrementalRange(ctx, scope, { ...input, exclude: ["Ride"] })).incremental, false);
  const manual = { ...ctx, run: { ...ctx.run, automationId: null } };
  assert.equal((await incrementalRange(manual, scope, input)).incremental, false);
  await advanceCursor(db, manual, scope, input, start);
  await advanceCursor(db, manual, scope, input, "2026-01-15T22:30:00-03:00");
  await advanceCursor(db, manual, scope, input, "2026-01-16T01:00:00Z");
  const latest = await incrementalRange(manual, scope, input);
  assert.equal(latest.bounds.after, Date.parse("2026-01-14T01:30:00Z"));
  assert.equal(
    (await incrementalRange(manual, { ...scope, ownerId: randomUUID() }, input)).incremental,
    false,
  );
});

const corrected = activitySchema.parse({
  stravaId: item.stravaId,
  title: "Corrected",
  type: "Walk",
  start: "2026-01-01T12:00:00Z",
  description: "Private source description",
});
const first = { stravaId: "6", title: "First", status: "completed", activityId: randomUUID() };

test("SQLite export discovery ranks staged files before saved metadata and compares ISO offsets", async (t) => {
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  const app = { db } as App;
  const signal = new AbortController().signal;
  await db.query(`CREATE TABLE activity_files (
    owner_id TEXT, source_id TEXT, strava_id TEXT, activity JSON_TEXT, created_at TIMESTAMPTZ, expires_at TIMESTAMPTZ
  )`);
  await db.query(`CREATE TABLE sync_records (
    owner_id TEXT, source_id TEXT, strava_id TEXT, activity JSON_TEXT, updated_at TIMESTAMPTZ
  )`);
  const staged = { ...corrected, start: "2026-01-01T11:00:00-02:00" };
  const saved = { ...corrected, stravaId: "2", title: "Saved", start: "2026-01-01T15:00:00+03:00" };
  await db.query(
    `INSERT INTO activity_files VALUES
     ($1,$2,$3,$4,now(),time_add(now(),60000)),
     ($1,$2,'2',$5,now(),time_add(now(),-1)),
     ($6,$2,'3',$7,now(),time_add(now(),60000))`,
    [
      ownerId,
      source.id,
      staged.stravaId,
      staged,
      { ...saved, title: "Expired" },
      randomUUID(),
      { ...saved, stravaId: "3" },
    ],
  );
  await db.query(
    `INSERT INTO sync_records VALUES
     ($1,$2,$3,$4,now()),($1,$2,'2',$5,now()),($1,$2,'2',$6,time_add(now(),-1000))`,
    [
      ownerId,
      source.id,
      staged.stravaId,
      corrected,
      { ...saved, _sync: { version: "1" } },
      { ...saved, title: "Older" },
    ],
  );
  const filters = listSchema.parse({ after: "2026-01-01T12:00:00Z", before: "2026-01-01T14:00:00Z" });
  assert.deepEqual(await listActivities(app, source, filters, signal), [staged, saved]);
  assert.deepEqual(await readSource(app, source, saved.stravaId, signal), saved);
});

test("recovery freezes the ordered count-limited batch and reuses receipts only for its own step", async (t) => {
  const db: Database = new Pool();
  t.after(() => db.end());
  const stored = new Map<string, unknown>();
  const ctx = {
    app: { db } as App,
    run: { ownerId, id: executionId },
    key: "nightly",
    signal: new AbortController().signal,
    async load(key: string) {
      return stored.get(key);
    },
    async save(key: string, value: unknown) {
      stored.set(key, value);
    },
  } as RunContext;
  let newest = "11";
  let reads = 0;
  t.mock.method(db, "query", async (sql: string) => {
    if (sql.includes("FROM checkpoints")) return { rows: [{ key: outcomeKey(ctx, "6"), value: first }] };
    if (sql.includes("FROM sync_records r WHERE"))
      return {
        rows: [
          {
            ...record,
            status: "imported",
            strava_id: "6",
            activity_id: first.activityId,
            title: first.title,
          },
        ],
      };
    if (sql.startsWith("SELECT activity FROM")) {
      reads++;
      return { rows: [newest, "9"].map((stravaId) => ({ activity: { ...corrected, stravaId } })) };
    }
    return { rows: [] };
  });
  const batch = { ...options, count: 2 };
  const planned = await executionPlan(ctx, source, scope, batch);
  assert.deepEqual(
    planned.items.map((row) => row.stravaId),
    ["6", "11"],
  );
  assert.doesNotMatch(JSON.stringify([...stored.values()]), /Private source/);
  newest = "12";
  const resumed = await executionPlan(ctx, source, scope, batch);
  assert.equal(reads, 1);
  assert.deepEqual(
    resumed.items.map((row) => row.stravaId),
    ["6", "11"],
  );
  assert.equal(resumed.completed.get("6")?.activityId, first.activityId);
  const next = await executionPlan({ ...ctx, key: "other" }, source, scope, batch);
  assert.deepEqual(
    next.items.map((row) => row.stravaId),
    ["6", "12"],
  );
  assert.equal(next.completed.size, 0);
});

const gpx = Buffer.from(`<gpx version="1.1" creator="test"><trk><trkseg>
  <trkpt lat="0" lon="0"><time>${corrected.start}</time></trkpt></trkseg></trk></gpx>`);

// Resume at the second item with an existing durable receipt and a synthetic remote adapter.
function resume(
  t: TestContext,
  state: string,
  overrides: { collision?: string; version?: string; hash?: string } = {},
) {
  const db: Database = new Pool();
  t.after(() => db.end());
  const jobId = randomUUID();
  const activityId = randomUUID();
  const key = `strava-${item.stravaId}-${randomUUID()}`;
  const statuses: string[] = [];
  const receipts: unknown[] = [];
  let storedKey = key;
  const connections: Pick<App["connections"], "get"> = {
    async get() {
      return target;
    },
  };
  const ctx: RunContext = {
    key: "batch",
    signal: new AbortController().signal,
    run: { ownerId, id: executionId, leaseToken: randomUUID() } as RunContext["run"],
    app: {
      db,
      config: { allowedOrigins: ["https://fixture.example.test"], uploadBytes: 2048 },
      connections,
    } as App,
    async event() {},
    async approve() {
      assert.fail("No approval should be needed for replaying a checkpoint");
    },
    async load() {
      return { sourceId: source.id, destinationId: target.id, items: [{ ...first, hasFile: false }, item] };
    },
    async save(_key: string, value: unknown) {
      receipts.push(value);
    },
  };
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT c.id FROM connections")) return { rowCount: 2, rows: [] };
    if (sql.includes("FROM checkpoints"))
      return { rows: [{ key: outcomeKey(ctx, first.stravaId), value: first }] };
    if (sql.includes("FROM sync_records r WHERE"))
      return {
        rows: [
          {
            ...record,
            id: randomUUID(),
            strava_id: item.stravaId,
            status: state,
            title: item.title,
            attempts: 1,
            activity: { ...corrected, title: "Stale metadata" },
            activity_id: state === "failed" ? activityId : null,
            job_id: state === "awaiting_import" ? jobId : null,
            job_route: `/api/v1/jobs/${jobId}`,
            idempotency_key: key,
            file_hash: overrides.hash ?? "old-file-hash",
            checkpoint: { version: "old", mappings: { Walk: "old_mapping" }, archiveDays: 0 },
          },
        ],
      };
    if (sql.startsWith("SELECT filename"))
      return {
        rows: [
          { filename: "test.gpx", bytes: gpx, version: overrides.version ?? "new", activity: corrected },
        ],
      };
    if (sql.startsWith("SELECT activity FROM")) return { rows: [{ activity: corrected }] };
    if (sql.startsWith("UPDATE sync_records SET status=$5")) {
      const status = String(params[4]);
      if (overrides.collision === status) {
        const constraint = status === "imported" ? "sync_activity_claim" : "sync_job_claim";
        throw Object.assign(new Error("Unique conflict"), { code: "23505", constraint });
      }
      storedKey = String(params[13]);
      statuses.push(status);
    }
    if (sql.startsWith("INSERT INTO checkpoints")) receipts.push(params[2]);
    return { rowCount: 1, rows: [] };
  };
  t.mock.method(db, "query", query);
  t.mock.method(db, "connect", async () => ({ query, release() {} }));
  return { ctx, jobId, activityId, statuses, receipts, key, storedKey: () => storedKey };
}

test("a corrected replacement after definitive rejection persists a new key, then quarantines a job collision", async (t) => {
  const env = resume(t, "upload_rejected", { collision: "awaiting_import" });
  const requests: string[] = [];
  let sentKey: string | null = null;
  let storedAtDispatch: string | undefined;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push(url.pathname);
    storedAtDispatch = env.storedKey();
    sentKey = new Headers(init.headers).get("Idempotency-Key");
    return Response.json(
      { id: env.jobId, kind: "activity_upload", status: "queued", activity_ids: [] },
      { status: 202, headers: { "Retry-After": "0" } },
    );
  });
  const result = await syncActivities(env.ctx, source, options);
  assert.deepEqual(requests, ["/api/v1/activities/upload"]);
  assert.notEqual(storedAtDispatch, env.key);
  assert.equal(sentKey, JSON.stringify(storedAtDispatch));
  assert.equal(env.statuses.at(-1), "needs_reconciliation");
  assert.equal(result.errorCount, 1);
});

test("a restage cannot replay an ambiguous upload or rotate a key for identical bytes", async (t) => {
  const http = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const hash = createHash("sha256").update(gpx).digest("hex");
  for (const [status, override] of [
    ["needs_reconciliation", {}],
    ["upload_rejected", { hash }],
    ["upload_rejected", { version: "old" }],
  ] as const) {
    const env = resume(t, status, override);
    const result = await syncActivities(env.ctx, source, options);
    assert.equal(result.errorCount, 1);
    assert.equal(env.storedKey(), env.key);
  }
  assert.equal(http.mock.callCount(), 0);
});

test("a claimed activity UUID never reaches metadata editing", async (t) => {
  const env = resume(t, "awaiting_import", { collision: "imported" });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    requests.push(url.pathname);
    return Response.json({
      id: env.jobId,
      kind: "activity_upload",
      status: "succeeded",
      activity_ids: [env.activityId],
    });
  });
  const result = await syncActivities(env.ctx, source, options);
  assert.deepEqual(requests, [`/api/v1/jobs/${env.jobId}`]);
  assert.equal(result.activities[1].status, "needs_reconciliation");
  assert.equal(env.statuses.at(-1), "needs_reconciliation");
});

test("explicit metadata repair reloads the staged title and mappings without another upload", async (t) => {
  const env = resume(t, "failed");
  const remote = {
    id: env.activityId,
    name: "Old",
    private_notes: "",
    description: "",
    activity_type: "walk",
  };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push(`${init.method ?? "GET"} ${url.pathname}`);
    if (init.method === "PATCH") Object.assign(remote, JSON.parse(String(init.body)));
    return Response.json(remote, { headers: { ETag: '"v1"' } });
  });
  const result = await syncActivities(env.ctx, source, {
    ...options,
    updateExisting: true,
    mappings: { Walk: "hike" },
  });
  assert.equal(remote.name, corrected.title);
  assert.equal(remote.activity_type, "hike");
  assert.deepEqual(
    requests,
    ["GET", "PATCH", "GET"].map((method) => `${method} /api/v1/activities/${env.activityId}`),
  );
  assert.equal(result.syncedCount, 2);
  assert.deepEqual(env.receipts, [result.activities[1]]);
});

for (const status of [401, 429]) {
  test(`an HTTP ${status} after a completed item carries its receipt through the tool failure`, async (t) => {
    const env = resume(t, "failed");
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status, headers: { "Retry-After": "7" } }),
    );
    await assert.rejects(syncActivities(env.ctx, source, options), (error: unknown) => {
      assert.ok(error instanceof ToolFailure);
      assert.equal(error.retryable, status === 429);
      if (status === 429) assert.equal(error.retryAfter, 7);
      assert.deepEqual(error.output, {
        syncedCount: 1,
        errorCount: 1,
        skippedCount: 0,
        activities: [
          first,
          {
            stravaId: item.stravaId,
            title: item.title,
            status: status === 401 ? "needs_authorization" : "failed",
          },
        ],
      });
      return true;
    });
    assert.deepEqual(env.receipts, []);
  });
}
