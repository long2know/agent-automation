import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseState } from "./migration.js";

test("history cannot reset processed IDs, reclassify duplicates or import unrelated account material", () => {
  const remoteId = randomUUID();
  const state = parseState(
    Buffer.from(`{
    "processedStravaIds":[9007199254740993,"9007199254740993"],
    "history":[{"stravaId":9007199254740993,"title":"Fixture","activityId":"${remoteId}","token":"unwanted"}],
    "pendingImports":{"9007199254740993":{"jobId":"${randomUUID()}"}},
    "credentials":{"password":"unwanted"}
  }`),
  );
  const processed = state.records.get("9007199254740993");
  assert.equal(state.duplicates, 2);
  assert.equal(state.records.size, 1);
  assert.equal(processed?.status, "migrated");
  assert.equal(processed?.activity_id, remoteId);
  assert.doesNotMatch(JSON.stringify(processed), /unwanted/);
});

test("pending migration preserves keys and jobs but quarantines unknown outcomes and unsafe routes", () => {
  const job = randomUUID();
  const key = `strava-12-${randomUUID()}`;
  const { records } = parseState(
    Buffer.from(
      JSON.stringify({
        pendingImports: {
          "12": { jobId: job, idempotencyKey: `"${key}"` },
          "13": { jobId: randomUUID(), jobRoute: "https://different.example.test/other" },
          "14": { idempotencyKey: `strava-14-${randomUUID()}` },
          "15": { activityId: randomUUID(), title: "Native ID must still match" },
          "16": { stravaId: "17", jobId: randomUUID() },
        },
      }),
    ),
  );
  assert.equal(records.get("12")?.idempotency_key, key);
  assert.equal(records.get("12")?.job_route, `/api/v1/jobs/${job}`);
  assert.equal(records.get("12")?.status, "awaiting_import");
  assert.equal(records.get("13")?.job_route, null);
  for (const id of ["13", "14", "16"]) assert.equal(records.get(id)?.status, "needs_reconciliation");
  assert.equal(records.get("15")?.status, "verify_activity");
});

test("conflicting historical claims cannot select the first source as the owner of a job or activity", () => {
  const job = randomUUID();
  const activity = randomUUID();
  const { records } = parseState(
    Buffer.from(
      JSON.stringify({
        pendingImports: {
          "1": { jobId: job },
          "2": { jobId: job.toUpperCase() },
          "3": { activityId: activity },
          "4": { activityId: activity },
        },
      }),
    ),
  );
  assert.equal(records.size, 4);
  for (const row of records.values()) assert.equal(row.status, "needs_reconciliation");
});

test("invalid state, nonnumeric Strava IDs and malformed UTF-8 fail validation before writes", () => {
  for (const bytes of [
    Buffer.from("{}"),
    Buffer.from('{"processedStravaIds":[-1]}'),
    Buffer.from('{"pendingImports":{"1/2":{}}}'),
    Buffer.from([0xc3, 0x28]),
  ])
    assert.throws(() => parseState(bytes), { code: "invalid" });
});
