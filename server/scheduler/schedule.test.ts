import assert from "node:assert/strict";
import { test } from "node:test";
import { automationSchema, triggerSchema } from "../../shared/index.js";
import { AppError } from "../errors.js";
import { parseAutomation } from "./references.js";
import { advanceSchedule, completionAction, initialRun, previewSchedule } from "./schedule.js";

const now = new Date("2026-03-07T07:00:00Z");
const input = {
  type: "workflow",
  name: "Nightly report",
  steps: [{ id: "data", kind: "transform", value: { total: 5 } }],
};

test("stored automation validation blocks nested credentials without consuming skill references", () => {
  assert.throws(
    () =>
      parseAutomation({
        ...input,
        steps: [
          { id: "send", kind: "tool", tool: "notify", input: { headers: { authorization: "synthetic" } } },
        ],
      }),
    AppError,
  );
  const prompt = "Run {{skill:Daily report}}";
  const step = { kind: "agent", id: "report", agentId: "56b93181-e870-49b9-adfc-ba8ea7f7a155", prompt };
  const [saved] = parseAutomation({ ...input, steps: [step] }).steps;
  assert.equal(saved.kind, "agent");
  assert.equal(saved.prompt, prompt);
});

test("Pacific previews keep wall-clock time through DST and do not repeat a folded hour", () => {
  const nightly = triggerSchema.parse({ type: "cron", cron: "0 23 * * *" });
  const preview = previewSchedule(nightly, now);
  assert.match(preview.description, /11:00 PM.*America\/Los_Angeles/);
  assert.equal(preview.times.length, 5);
  assert.deepEqual(preview.times.slice(0, 2), ["2026-03-08T07:00:00.000Z", "2026-03-09T06:00:00.000Z"]);
  const folded = triggerSchema.parse({ type: "heartbeat", cron: "30 1 * * *" });
  const fall = previewSchedule(folded, new Date("2026-11-01T07:00:00Z"));
  assert.deepEqual(fall.times.slice(0, 2), ["2026-11-01T08:30:00.000Z", "2026-11-02T09:30:00.000Z"]);
  const due = new Date(fall.times[0]);
  assert.equal(advanceSchedule(folded, due, due).next?.toISOString(), fall.times[1]);
});

test("missed policies distinguish normal polling delay, coalescing and serial catch-up", () => {
  const trigger = triggerSchema.parse({ type: "condition", cron: "*/5 * * * *" });
  const due = new Date("2026-03-07T06:30:00Z");
  const skip = { ...trigger, missed: "skip" as const };
  const next = new Date("2026-03-07T07:05:00Z");
  assert.deepEqual(advanceSchedule(skip, due, now), { enqueue: false, next });
  assert.equal(advanceSchedule(skip, now, new Date(now.getTime() + 2500)).enqueue, true);
  assert.deepEqual(advanceSchedule(trigger, due, now), { enqueue: true, next });
  assert.deepEqual(advanceSchedule({ ...trigger, missed: "catchup" }, due, now), {
    enqueue: true,
    next: new Date("2026-03-07T06:35:00Z"),
  });
});

test("a busy dependent coalesces once, retains catch-up events in order, and drops skipped events", () => {
  for (const policy of ["skip", "once", "catchup"] as const) {
    assert.equal(completionAction(policy, false, false), "queue");
  }
  assert.equal(completionAction("skip", true, false), "skip");
  assert.equal(completionAction("once", true, false), "defer");
  assert.equal(completionAction("once", true, true), "skip");
  // A new event after the active run finishes must not overtake the undrained backlog.
  assert.equal(completionAction("once", false, true), "skip");
  assert.equal(completionAction("catchup", true, true), "defer");
  assert.equal(completionAction("catchup", false, true), "defer");
});

test("one-time jobs retain their instant across edits but cannot be rearmed accidentally", () => {
  const trigger = { type: "once", at: "2026-03-08T23:00:00-07:00" };
  const spec = automationSchema.parse({ ...input, trigger });
  const due = new Date("2026-03-09T06:00:00Z");
  assert.deepEqual(initialRun(spec, now), due);
  assert.deepEqual(advanceSchedule(spec.trigger, due, due), { enqueue: true, next: null });
  const edited = automationSchema.parse({
    ...spec,
    name: "Updated",
    trigger: { ...trigger, at: due.toISOString() },
  });
  assert.equal(initialRun(edited, due, { spec, next_run: null }), null);
});

test("invalid and incomplete triggers cannot silently default to a running schedule", () => {
  for (const trigger of [
    { type: "cron", cron: "61 * * * *" },
    { type: "cron", cron: "*/2 *" },
    { type: "cron", cron: "H * * * *" },
    { type: "heartbeat" },
    { type: "once" },
    { type: "completion" },
    { type: "condition", cron: "* * * * *" },
  ]) {
    assert.throws(() => initialRun(automationSchema.parse({ ...input, trigger }), now), AppError);
  }
  assert.deepEqual(previewSchedule(triggerSchema.parse({ type: "webhook" }), now).times, []);
});
