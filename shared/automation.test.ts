import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { agentSchema, automationSchema, connectionSchema } from "./index.js";

test("workflow references cannot be ambiguous or hold executable step kinds", () => {
  const job = { name: "Review", type: "workflow" };
  const first = { id: "first", kind: "stop" };
  assert.ok(!automationSchema.safeParse({ ...job, steps: [first, first] }).success);
  assert.ok(!automationSchema.safeParse({ ...job, steps: [{ ...first, kind: "script" }] }).success);
  assert.ok(
    !automationSchema.safeParse({
      ...job,
      steps: [{ ...first, when: { path: "run()", operator: "exists" } }],
    }).success,
  );
  const definition = automationSchema.parse({
    ...job,
    steps: [{ id: "task", kind: "agent", agentId: randomUUID(), prompt: "Review" }],
  });
  assert.equal(definition.steps[0].kind === "agent" && definition.steps[0].session, "fresh");
});

test("imported declarative configurations cannot set protected attributes", () => {
  const agent = { name: "Summary", instructions: "Summarize" };
  assert.ok(!agentSchema.safeParse({ ...agent, ownerId: randomUUID() }).success);
  assert.ok(!agentSchema.safeParse({ ...agent, tools: [{ name: "records.get" }] }).success);
  assert.ok(
    !connectionSchema.safeParse({ name: "AI", kind: "azure", config: { apiKey: "example" } }).success,
  );
});
