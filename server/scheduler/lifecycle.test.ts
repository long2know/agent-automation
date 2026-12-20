import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError, authorization, Suspension } from "../errors.js";
import { failure } from "./lifecycle.js";

const now = new Date("2026-03-07T07:00:00Z");

test("rate limits establish a retry floor, and only transient failures use the bounded retry budget", () => {
  const limited = new AppError(429, "rate_limited", "Please wait", 120);
  const first = failure(limited, 1, 1, now);
  assert.equal(first.status, "queued");
  assert.equal(first.until.getTime() - now.getTime(), 120_000);
  assert.equal(failure(limited, 2, 1, now).status, "failed");
  assert.equal(failure(authorization("Sign in again"), 1, 10, now).status, "failed");
  const transient = failure(new AppError(503, "unavailable", "Offline"), 3, 3, now);
  assert.equal(transient.status, "queued");
  const delay = transient.until.getTime() - now.getTime();
  assert.ok(delay >= 4000 && delay <= 8000);
});

test("a suspension preserves its wake time without retries; unexpected errors stay private", () => {
  for (const reason of ["approval", "waiting"] as const) {
    assert.deepEqual(failure(new Suspension(now, reason), 1, 0, now), { status: reason, until: now });
  }
  const failureResult = failure(new Error("private response body"), 1, 2, now);
  assert.equal(failureResult.status, "failed");
  assert.doesNotMatch(failureResult.error.message, /private response body/);
});
