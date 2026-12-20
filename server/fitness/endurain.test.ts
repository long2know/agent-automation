import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import timers from "node:timers/promises";
import type { Activity, ConnectionConfig } from "../../shared/index.js";
import type { App, ResolvedConnection } from "../core.js";
import { AppError } from "../errors.js";
import type { ActivityFile } from "./contracts.js";
import { endurain } from "./endurain.js";

const origin = "https://fitness.example.test";
const defaultOrigin = "https://fitness.long2know.com";
const jobId = "8bfb3ec7-88e7-44f1-aa56-ba93ed76e240";
const activityId = "b88d6f6b-53ea-4165-af93-d0f84f4fd247";
const route = `/api/v1/jobs/${jobId}`;
const job = { id: jobId, route, retryAfter: 0 };
const queued = { id: jobId, kind: "activity_upload", status: "queued", activity_ids: [] };
const succeeded = { ...queued, status: "succeeded", activity_ids: [activityId] };
const key = "strava-123-550e8400-e29b-41d4-a716-446655440000";
const file: ActivityFile = {
  filename: "original.fit",
  format: "original",
  bytes: Buffer.from([0, 14, 129, 255]),
};
const source: Activity = {
  stravaId: "123",
  title: "Afternoon walk",
  type: "Walk",
  start: "2026-01-01T15:00:00Z",
  trainer: false,
  description: "",
};
const original = {
  id: activityId,
  name: "Workout",
  activity_type: "walk",
  private_notes: "Remember this",
  description: "Original description",
  visibility: "private",
};
const updated = {
  ...original,
  name: source.title,
  private_notes: "Remember this\n\nSource: [Strava activity 123](https://www.strava.com/activities/123)",
};

function client(config: ConnectionConfig = { endpoint: origin }, signal = new AbortController().signal) {
  const app = { config: { allowedOrigins: [origin, defaultOrigin], uploadBytes: 1024 } } as App;
  const connection: ResolvedConnection = {
    id: "16fdef25-5067-42d1-83dd-44140b64ea5a",
    ownerId: "57e71526-e962-49cc-ace9-a514211f53f3",
    createdAt: source.start,
    updatedAt: source.start,
    kind: "endurain",
    name: "Synthetic",
    config,
    credentials: { token: "synthetic" },
    revision: 1,
    accessRevision: 1,
    visibility: "private",
    grants: [],
    status: "connected",
    lastSuccess: null,
  };
  return endurain(app, connection, signal);
}

function transport(t: TestContext, ...responses: (Response | Error)[]): Request[] {
  const calls: Request[] = [];
  const expected = responses.length;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error("Unexpected Endurain call");
    return next;
  });
  t.after(() => assert.equal(calls.length, expected));
  return calls;
}

const accepted = (data: unknown, headers?: HeadersInit) => Response.json(data, { status: 202, headers });
const tagged = (data: unknown, etag: string) => Response.json(data, { headers: { etag } });

test("sends multipart bytes and the same quoted key; polls the accepted UUID, honoring each Retry-After", async (t) => {
  const waits = t.mock.method(timers, "setTimeout", async () => {});
  const calls = transport(
    t,
    new Response(null, { status: 503, headers: { "Retry-After": "10" } }),
    accepted(queued, { "Content-Location": origin + route, "Retry-After": "3" }),
    Response.json({ ...queued, status: "running" }, { headers: { "Retry-After": "5" } }),
    Response.json(succeeded),
  );
  const api = client();
  await assert.rejects(api.upload(file, key), { code: "unavailable", retryAfter: 10, retryable: true });
  const saved = await api.upload(file, key);
  assert.deepEqual(saved, { id: jobId, route, retryAfter: 3 });
  assert.equal(calls.length, 2);
  for (const req of calls) {
    assert.equal(req.method, "POST");
    assert.equal(req.url, `${origin}/api/v1/activities/upload`);
    assert.equal(req.headers.get("authorization"), "Bearer synthetic");
    assert.equal(req.headers.get("idempotency-key"), `"${key}"`);
    assert.match(req.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=/);
    assert.equal(req.redirect, "manual");
    const form = await req.formData();
    assert.deepEqual([...form.keys()], ["file"]);
    const upload = form.get("file");
    assert.ok(upload instanceof File);
    assert.equal(upload.name, file.filename);
    assert.deepEqual(Buffer.from(await upload.arrayBuffer()), file.bytes);
  }
  assert.equal(await api.wait(saved), activityId);
  assert.deepEqual(
    waits.mock.calls.map(({ arguments: args }) => args[0]),
    [3000, 5000],
  );
  for (const poll of calls.slice(2)) {
    assert.equal(poll.url, origin + route);
    assert.equal(poll.method, "GET");
  }
});

test("paginated reads use the approved default origin and retain full native Strava IDs", async (t) => {
  const native = `{"id":"${activityId}","strava_activity_id":9007199254740993}`;
  const calls = transport(
    t,
    Response.json({ items: [] }),
    new Response(`{"items":[${native}]}`),
    new Response(native),
    new Response(native),
  );
  const api = client({});
  await api.test();
  const [entry] = await api.list(2, 20);
  assert.equal(entry.strava_activity_id, "9007199254740993");
  assert.equal((await api.get(activityId)).id, activityId);
  assert.ok(await api.matches(activityId, "9007199254740993"));
  assert.equal(calls[0].url, `${defaultOrigin}/api/v1/activities?page_number=1&num_records=1`);
  assert.equal(calls[1].url, `${defaultOrigin}/api/v1/activities?page_number=2&num_records=20`);
  assert.equal(calls[2].url, `${defaultOrigin}/api/v1/activities/${activityId}`);
});

test("an idempotent replay is still a job; missing optional headers fall back to the documented route", async (t) => {
  const now = Date.parse("2026-01-01T10:00:00Z");
  t.mock.method(Date, "now", () => now);
  t.mock.method(timers, "setTimeout", async () => {});
  const calls = transport(
    t,
    accepted(succeeded),
    Response.json(succeeded),
    new Response(null, { status: 429, headers: { "Retry-After": new Date(now + 9000).toUTCString() } }),
  );
  const api = client({ endpoint: `${origin}/api/v1/`, auth: "key" });
  const saved = await api.upload(file, key);
  assert.deepEqual(saved, { ...job, retryAfter: 2 });
  assert.equal(calls[0].headers.get("X-API-Key"), "synthetic");
  assert.equal(calls[0].headers.has("authorization"), false);
  assert.equal(await api.wait(saved), activityId);
  assert.equal(calls[1].url, origin + route);
  await assert.rejects(api.get(activityId), { code: "rate_limited", retryAfter: 9 });
});

test("unapproved origins, invalid IDs, job routes and bad files are refused before dispatch", async (t) => {
  transport(t);
  assert.throws(() => client({ endpoint: "https://unapproved.example.test" }), {
    code: "origin_not_allowed",
  });
  const api = client();
  await assert.rejects(api.get("42"), { code: "needs_reconciliation" });
  await assert.rejects(api.upload(file, "\n"), { code: "invalid" });
  await assert.rejects(api.upload({ ...file, filename: "../bad.fit" }, key), { code: "upload_rejected" });
  await assert.rejects(api.upload({ ...file, bytes: Buffer.alloc(1025) }, key), { code: "upload_rejected" });
  for (const path of [
    `${defaultOrigin}${route}`,
    `${route}?other=1`,
    `/api/v1/jobs/${activityId}`,
    "/profile",
  ]) {
    await assert.rejects(api.wait({ ...job, route: path }), { code: "needs_reconciliation" });
  }
});

test("ambiguous acceptance, unexpected locations and mismatched payloads require reconciliation", async (t) => {
  const responses = [
    new Error("private network details"),
    new Response(null, { status: 500 }),
    Response.json(queued),
    accepted({ ...queued, id: "1" }),
    accepted({ ...queued, kind: "activity_refresh" }),
    accepted(queued, { "Content-Location": `/api/v1/jobs/${activityId}` }),
    accepted(queued, { "Content-Location": `https://other.example.test${route}` }),
    new Response("private text", { status: 202 }),
    Response.json({ type: "urn:endurain:error:idempotency-key-reused" }, { status: 422 }),
  ];
  transport(t, ...responses);
  const api = client();
  for (const _ of responses) {
    await assert.rejects(api.upload(file, key), { code: "needs_reconciliation", retryable: false });
  }
});

test("rate limiting, expired credentials and definitive rejection use safe, actionable errors", async (t) => {
  const refusals = [
    [401, "authorization_required", false],
    [403, "authorization_required", false],
    [415, "upload_rejected", false],
    [429, "rate_limited", true],
  ] as const;
  transport(
    t,
    ...refusals.map(
      ([status]) => new Response("private detail", { status, headers: { "Retry-After": "17" } }),
    ),
  );
  const api = client();
  for (const [, code, retryable] of refusals) {
    await assert.rejects(api.upload(file, key), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, code);
      assert.equal(error.retryable, retryable);
      if (retryable) assert.equal(error.retryAfter, 17);
      assert.doesNotMatch(error.message, /private|synthetic/);
      return true;
    });
  }
});

test("only the saved upload job and exactly one valid activity UUID confirm ingestion", async (t) => {
  const ambiguous = [
    { ...succeeded, id: activityId },
    { ...succeeded, kind: "activity_bulk_import" },
    { ...succeeded, status: "completed" },
    { ...succeeded, error_code: "processing_failed" },
    { ...succeeded, activity_ids: [] },
    { ...succeeded, activity_ids: [activityId, jobId] },
    { ...succeeded, activity_ids: [45] },
    { ...succeeded, activity_ids: ["45"] },
  ];
  transport(
    t,
    ...ambiguous.map((data) => Response.json(data)),
    new Response(null, { status: 404 }),
    Response.json({ ...queued, status: "failed", error_code: "invalid_file" }),
  );
  const api = client();
  for (const _ of ambiguous) await assert.rejects(api.wait(job), { code: "needs_reconciliation" });
  await assert.rejects(api.wait(job), { code: "needs_reconciliation" });
  await assert.rejects(api.wait(job), { code: "import_failed", retryable: false });
});

test("bounded polling never shortens a requested wait and is cancellable", async (t) => {
  transport(t);
  const controller = new AbortController();
  const api = client({ endpoint: origin }, controller.signal);
  await assert.rejects(api.wait({ ...job, retryAfter: 7200 }), {
    code: "import_pending",
    retryAfter: 7200,
    retryable: true,
  });
  const waiting = api.wait({ ...job, retryAfter: 2 });
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

test("conditional metadata writes remerge concurrent changes, verify a subsequent GET and skip completed edits", async (t) => {
  const calls = transport(
    t,
    tagged({ ...original, private_notes: null }, '"1"'),
    new Response(null, { status: 412 }),
    tagged(original, '"2"'),
    tagged(updated, '"3"'),
    tagged(updated, '"3"'),
    tagged(updated, '"3"'),
  );
  const api = client();
  await api.metadata(activityId, source, {});
  await api.metadata(activityId, source, {});
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["GET", "PATCH", "GET", "PATCH", "GET", "GET"],
  );
  assert.equal(calls[1].headers.get("If-Match"), '"1"');
  assert.equal(calls[3].headers.get("If-Match"), '"2"');
  assert.deepEqual(await calls[3].json(), { name: source.title, private_notes: updated.private_notes });
});

test("metadata updates reject a foreign UUID, missing or weak tags and unpersisted writes", async (t) => {
  transport(
    t,
    tagged({ ...original, id: jobId }, '"1"'),
    Response.json(original),
    tagged(original, 'W/"2"'),
    tagged(original, '"2"'),
    tagged(updated, '"3"'),
    tagged(original, '"3"'),
  );
  const save = () => client().metadata(activityId, source, {});
  await assert.rejects(save(), { code: "needs_reconciliation" });
  await assert.rejects(save(), { code: "metadata_conflict" });
  await assert.rejects(save(), { code: "metadata_conflict" });
  await assert.rejects(save(), { code: "metadata_unverified" });
});
