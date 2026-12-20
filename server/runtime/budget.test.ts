import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { agentSchema, type Usage } from "../../shared/index.js";
import type { RunContext } from "../core.js";
import { migrate } from "../migrate.js";
import { sqlite } from "../sqlite.js";
import { budgetFor, directSearchBudget, recordUsage, remaining, searchBudget } from "./budget.js";
import type { Profile } from "./profile.js";

const model = { providerId: randomUUID(), model: "research" };
const usage = (tokens: number): Usage => ({
  ...model,
  inputTokens: tokens - 10,
  outputTokens: 10,
  durationMs: 5,
  toolCalls: 0,
});

async function fixture(t: TestContext, maxTokens = 1000, userLimit = 1000) {
  const db = sqlite(":memory:");
  t.after(() => db.end());
  await migrate(db);
  const ownerId = randomUUID();
  const id = randomUUID();
  await db.query("INSERT INTO users (id,uid,name,settings) VALUES ($1,'user','Owner',$2)", [
    ownerId,
    { tokenLimit: userLimit },
  ]);
  await db.query("INSERT INTO executions (id,owner_id,spec,source) VALUES ($1,$2,$3,'manual')", [
    id,
    ownerId,
    { name: "Research", maxTokens },
  ]);
  const checkpoints = new Map<string, unknown>();
  const ctx = {
    app: { db },
    key: "agent",
    run: { id, ownerId, spec: { maxTokens } },
    signal: AbortSignal.timeout(5000),
    async load(key: string) {
      return structuredClone(checkpoints.get(key));
    },
    async save(key: string, value: unknown) {
      checkpoints.set(key, structuredClone(value));
    },
  } as RunContext;
  const profile: Profile = {
    id: randomUUID(),
    version: 1,
    agent: agentSchema.parse({ name: "Researcher", instructions: "Report findings" }),
    prompt: "Find public news",
    skills: [],
    userLimit,
    systemDefault: false,
    model,
  };
  return { ctx, db, profile };
}

test("agents and independent direct searches share the lower of owner and execution token limits", async (t) => {
  for (const [maxTokens, userLimit] of [
    [600, 1000],
    [1000, 600],
  ]) {
    const { ctx, profile } = await fixture(t, maxTokens, userLimit);
    const agent = await budgetFor(ctx, profile);
    await recordUsage(ctx, agent, "agent:turn:1", usage(120), 120);
    const hosted = await searchBudget({ ...ctx, key: "agent:turn:1:call:0" }, agent, model);
    await hosted.charge(usage(80));
    const first = await directSearchBudget({ ...ctx, key: "first" }, model);
    assert.equal(first.tokens, 400);
    await first.charge(usage(150));
    const next = await directSearchBudget({ ...ctx, key: "second" }, model);
    assert.equal(next.tokens, 250);
    await next.charge(usage(250));
    await assert.rejects(directSearchBudget({ ...ctx, key: "last" }, model), { code: "budget_exhausted" });
    const later = await budgetFor({ ...ctx, key: "summarize" }, profile);
    assert.equal(remaining(later).tokens, 0);
  }
});

test("agent and direct searches retry only the usage write, including a lost commit acknowledgement", async (t) => {
  for (const direct of [false, true]) {
    const { ctx, db, profile } = await fixture(t);
    const original = db.query.bind(db);
    let attempts = 0;
    t.mock.method(db, "query", async (sql: string, args?: unknown[]) => {
      if (sql.includes("INSERT INTO usage_records") && ++attempts === 1) {
        if (direct) await original(sql, args);
        throw new Error("Transient database interruption");
      }
      return original(sql, args);
    });
    const budget = direct
      ? await directSearchBudget(ctx, model)
      : await searchBudget({ ...ctx, key: "agent:turn:1:call:0" }, await budgetFor(ctx, profile), model);
    await budget.charge(usage(125));
    assert.equal((await db.query("SELECT key FROM usage_records")).rowCount, 1);
    const next = await directSearchBudget({ ...ctx, key: "next" }, model);
    assert.equal(next.tokens, 875);
    assert.equal(attempts, 2);
  }
});

test("an unresolved direct receipt is reconciled before another call, without replaying the step", async (t) => {
  const { ctx, db } = await fixture(t);
  const original = db.query.bind(db);
  let unavailable = true;
  t.mock.method(db, "query", async (sql: string, args?: unknown[]) => {
    if (unavailable && sql.includes("INSERT INTO usage_records")) throw new Error("Database unavailable");
    return original(sql, args);
  });
  const budget = await directSearchBudget(ctx, model);
  await assert.rejects(budget.charge(usage(380)), /Database unavailable/);
  unavailable = false;
  await assert.rejects(directSearchBudget(ctx, model), { code: "budget_exhausted" });
  assert.equal((await db.query("SELECT key FROM usage_records")).rowCount, 1);
  const next = await directSearchBudget({ ...ctx, key: "next" }, model);
  assert.equal(next.tokens, 620);
});
