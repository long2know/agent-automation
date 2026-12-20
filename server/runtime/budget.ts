import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import {
  type Fields,
  fields,
  type ModelRef,
  modelRef,
  settingsSchema,
  type ToolDefinition,
  type Usage,
} from "../../shared/index.js";
import type { ModelMessage, RunContext } from "../core.js";
import { AppError, forbidden, invalid } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";
import type { Profile } from "./profile.js";

const ledgerKey = "runtime:usage";
const receiptRetryMs = [20, 80];
const count = z.int().nonnegative();
const metric = count.max(2_147_483_647);
export const usageSchema = modelRef.extend({
  inputTokens: metric.optional(),
  outputTokens: metric.optional(),
  cachedTokens: metric.optional(),
  cost: z.number().nonnegative().optional(),
  limits: fields.optional(),
  toolCalls: metric,
  durationMs: metric,
});
const charges = z.record(
  z.string(),
  z.strictObject({
    tokens: count,
    tools: count,
    receipt: usageSchema.optional(),
    search: z.enum(["reserved", "charged"]).optional(),
  }),
);
interface Scope {
  key: string;
  tokens: number;
  turns: number;
  tools: number;
}
export interface Budget {
  ledger: z.infer<typeof charges>;
  executionLimit: number;
  scopes: Scope[];
}

export function exhausted(limit: string) {
  return new AppError(422, "budget_exhausted", `Agent ${limit} limit reached`);
}

export function metering(raw: Usage, model: ModelRef, secrets: string[] = []) {
  const usage = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));
  assertSafeData(usage, secrets);
  const parsed = usageSchema.safeParse(usage);
  if (!parsed.success || usage.providerId !== model.providerId || usage.model !== model.model) {
    throw invalid("The model returned an invalid response");
  }
  return parsed.data;
}

async function scopedBudget(
  ctx: RunContext,
  userLimit: number,
  limits: Omit<Scope, "key">,
  parent?: Budget,
): Promise<Budget> {
  const prior = parent?.ledger ?? (await ctx.load(ledgerKey)) ?? {};
  assertSafeData(prior);
  const ledger = parent?.ledger ?? charges.parse(prior);
  const budget = {
    ledger,
    executionLimit: Math.min(ctx.run.spec.maxTokens, userLimit, parent?.executionLimit ?? Infinity),
    scopes: [...(parent?.scopes ?? []), { key: `${ctx.key}:`, ...limits }],
  };
  if (!parent) {
    for (const [key, entry] of Object.entries(ledger)) {
      if (entry.receipt) await recordUsage(ctx, budget, key, entry.receipt, entry.tokens);
    }
  }
  return budget;
}

export function budgetFor(ctx: RunContext, profile: Profile, parent?: Budget): Promise<Budget> {
  const { maxTokens, maxTurns, maxToolCalls } = profile.agent;
  return scopedBudget(
    ctx,
    profile.userLimit,
    { tokens: maxTokens, turns: maxTurns, tools: maxToolCalls },
    parent,
  );
}

export async function directSearchBudget(
  ctx: RunContext,
  model: ModelRef,
): Promise<NonNullable<RunContext["modelBudget"]>> {
  const { rows } = await ctx.app.db.query<{ settings: unknown }>(
    "SELECT settings FROM users WHERE id=$1 AND enabled",
    [ctx.run.ownerId],
  );
  if (!rows[0]) throw forbidden();
  const { tokenLimit } = settingsSchema.parse(rows[0].settings);
  // Each direct step gets its own search slot, never a new execution token allowance.
  const budget = await scopedBudget(ctx, tokenLimit, { tokens: tokenLimit, turns: 0, tools: 0 });
  if (Object.hasOwn(budget.ledger, `${ctx.key}:search`)) throw exhausted("web search");
  return searchBudget(ctx, budget, model);
}

// Every delegate spends from its ancestors' budgets and every workflow step from the same run budget.
export function remaining(budget: Budget) {
  let tokens = budget.executionLimit;
  let searchKey: string | undefined;
  const scopes = budget.scopes.map((scope) => ({ ...scope }));
  for (const [key, cost] of Object.entries(budget.ledger)) {
    tokens -= cost.tokens;
    if (cost.search && key.startsWith(scopes[0].key)) searchKey = key;
    for (const scope of scopes) {
      if (!key.startsWith(scope.key)) continue;
      scope.tokens -= cost.tokens;
      if (!cost.search) scope.turns--;
      scope.tools -= cost.tools;
    }
  }
  return {
    tokens: Math.min(tokens, ...scopes.map((scope) => scope.tokens)),
    tools: Math.min(...scopes.map((scope) => scope.tools)),
    turns: Math.min(...scopes.map((scope) => scope.turns)),
    searchKey,
  };
}

// Estimates are only for local limits. Unreported provider metrics stay NULL in usage_records.
export function estimate(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3);
}

// A billed request must not be repeated. Retry only idempotent local writes, under the same key.
async function persist(ctx: RunContext, write: () => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    try {
      await write();
      return;
    } catch (error) {
      const delay = receiptRetryMs[attempt];
      if (delay === undefined || ctx.signal.aborted || (error instanceof AppError && !error.retryable)) {
        throw error;
      }
      await wait(delay, undefined, { signal: ctx.signal });
    }
  }
}

function saveLedger(ctx: RunContext, budget: Budget) {
  return persist(ctx, () => ctx.save(ledgerKey, budget.ledger));
}

export async function insertUsage(ctx: RunContext, key: string, usage: Usage) {
  await ctx.app.db.query(
    `INSERT INTO usage_records (owner_id,execution_id,key,provider_id,model,input_tokens,output_tokens,
      cached_tokens,cost,limits,tool_calls,duration_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (execution_id,key) DO NOTHING`,
    [
      ctx.run.ownerId,
      ctx.run.id,
      key,
      usage.providerId,
      usage.model,
      usage.inputTokens ?? null,
      usage.outputTokens ?? null,
      usage.cachedTokens ?? null,
      usage.cost ?? null,
      usage.limits ?? null,
      usage.toolCalls,
      usage.durationMs,
    ],
  );
}

export async function recordUsage(
  ctx: RunContext,
  budget: Budget,
  key: string,
  usage: Usage,
  estimatedTokens: number,
) {
  const prior = budget.ledger[key];
  if (Object.hasOwn(budget.ledger, key) && !prior.receipt) return;
  await persist(ctx, () => insertUsage(ctx, key, usage));
  budget.ledger[key] = {
    tokens: estimatedTokens,
    tools: usage.toolCalls,
    ...(prior?.search && { search: prior.search }),
  };
  await saveLedger(ctx, budget);
}

// The whole prompt, including delegates, shares one slot. A retry may resume only that exact call.
export async function searchBudget(ctx: RunContext, budget: Budget, model: ModelRef) {
  const { tokens, searchKey } = remaining(budget);
  const key = `${ctx.key}:search`;
  if (tokens < 1) throw exhausted("token");
  if (searchKey && searchKey !== key) throw exhausted("web search");
  if (!searchKey) {
    budget.ledger[key] = { tokens: 0, tools: 0, search: "reserved" };
    await saveLedger(ctx, budget);
  }
  return {
    tokens,
    async charge(raw: Usage) {
      const prior = budget.ledger[key];
      if (prior.search === "charged") {
        if (prior.receipt) await recordUsage(ctx, budget, key, prior.receipt, prior.tokens);
        return;
      }
      const usage = metering(raw, model);
      // Hosted search adds tokens, not another agent call or turn.
      usage.toolCalls = 0;
      const spent =
        usage.inputTokens === undefined || usage.outputTokens === undefined
          ? Math.max(tokens, usage.inputTokens ?? 0, usage.outputTokens ?? 0)
          : usage.inputTokens + usage.outputTokens;
      budget.ledger[key] = { tokens: spent, tools: 0, search: "charged", receipt: usage };
      await saveLedger(ctx, budget);
      await recordUsage(ctx, budget, key, usage, spent);
      if (spent > tokens) throw exhausted("token");
    },
  };
}

// Unlike a successful proposal, failed output must never be checkpointed. Stage only its
// usage so a replacement worker can finish the idempotent insert before another request.
export async function recordFailure(
  ctx: RunContext,
  budget: Budget,
  usage: Usage,
  input: { estimate: number; maxTokens: number },
) {
  // A failed request has no reliable completion to estimate; reserve its unreported allowance.
  const tokens = (usage.inputTokens ?? input.estimate) + (usage.outputTokens ?? input.maxTokens);
  let ordinal = 1;
  const prefix = `${ctx.key}:failed:`;
  while (Object.hasOwn(budget.ledger, `${prefix}${ordinal}`)) ordinal++;
  const key = `${prefix}${ordinal}`;
  budget.ledger[key] = { tokens, tools: usage.toolCalls, receipt: usage };
  await saveLedger(ctx, budget);
  await recordUsage(ctx, budget, key, usage, tokens);
}

const toolTextLimit = 32_000;
const contextLimit = 64_000;

function shorten(content: string, limit: number) {
  if (content.length <= limit) return content;
  const preview = content.slice(0, limit).toWellFormed();
  return JSON.stringify({ truncated: true, preview });
}

export function toolText(value: unknown) {
  assertSafeData(value);
  return shorten(JSON.stringify(value), toolTextLimit);
}

export function compact(
  messages: ModelMessage[],
  tools: ToolDefinition[],
  outputSchema: Fields | undefined,
  tokens: number,
) {
  const promptIndex = messages.findLastIndex((message) => message.role === "user");
  if (messages[0]?.role !== "system" || promptIndex <= 0) throw invalid("Missing agent context");
  const overhead = estimate({ tools, outputSchema });
  const limit = Math.min(contextLimit, tokens);
  const target = limit - Math.min(1024, Math.floor(limit / 4));
  const context = [...messages];
  let size = overhead + estimate(context);
  let prompt = promptIndex;
  // Drop complete history exchanges, then older tool batches. Never orphan a tool response.
  while (size > target && prompt > 1) {
    const length = prompt > 2 && context[2].role === "assistant" ? 2 : 1;
    context.splice(1, length);
    prompt -= length;
    size = overhead + estimate(context);
  }
  while (size > target) {
    const next = context.findIndex((message, index) => index > prompt + 1 && message.role === "assistant");
    if (next === -1) break;
    context.splice(prompt + 1, next - prompt - 1);
    size = overhead + estimate(context);
  }
  const originals = context.slice();
  for (let chars = toolTextLimit / 2; size > target && chars >= 128; chars = Math.floor(chars / 2)) {
    let changed = false;
    for (let i = prompt + 1; i < context.length; i++) {
      const message = originals[i];
      if (message.role !== "tool" || message.content.length <= chars) continue;
      context[i] = { ...message, content: shorten(message.content, chars) };
      changed = true;
    }
    if (changed) size = overhead + estimate(context);
  }
  if (size >= limit) throw exhausted("token");
  return { messages: context, estimate: size, maxTokens: limit - size };
}
