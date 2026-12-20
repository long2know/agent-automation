import { z } from "zod";
import { type Fields, fields, modelRef, type ToolDefinition, type Usage } from "../../shared/index.js";
import type { ModelMessage, RunContext } from "../core.js";
import { AppError, invalid } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";
import type { Profile } from "./profile.js";

const ledgerKey = "runtime:usage";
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
  z.strictObject({ tokens: count, tools: count, receipt: usageSchema.optional() }),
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

export async function budgetFor(ctx: RunContext, profile: Profile, parent?: Budget): Promise<Budget> {
  const { maxTokens, maxTurns, maxToolCalls } = profile.agent;
  const scope = { key: `${ctx.key}:`, tokens: maxTokens, turns: maxTurns, tools: maxToolCalls };
  const prior = parent?.ledger ?? (await ctx.load(ledgerKey)) ?? {};
  assertSafeData(prior);
  const ledger = parent?.ledger ?? charges.parse(prior);
  const budget = {
    ledger,
    executionLimit: Math.min(ctx.run.spec.maxTokens, profile.userLimit, parent?.executionLimit ?? Infinity),
    scopes: [...(parent?.scopes ?? []), scope],
  };
  if (!parent) {
    for (const [key, entry] of Object.entries(ledger)) {
      if (entry.receipt) await recordUsage(ctx, budget, key, entry.receipt, entry.tokens);
    }
  }
  return budget;
}

// Every delegate spends from its ancestors' budgets and every workflow step from the same run budget.
export function remaining(budget: Budget) {
  let tokens = budget.executionLimit;
  const scopes = budget.scopes.map((scope) => ({ ...scope }));
  for (const [key, cost] of Object.entries(budget.ledger)) {
    tokens -= cost.tokens;
    for (const scope of scopes) {
      if (!key.startsWith(scope.key)) continue;
      scope.tokens -= cost.tokens;
      scope.turns--;
      scope.tools -= cost.tools;
    }
  }
  return {
    tokens: Math.min(tokens, ...scopes.map((scope) => scope.tokens)),
    tools: Math.min(...scopes.map((scope) => scope.tools)),
    turns: Math.min(...scopes.map((scope) => scope.turns)),
  };
}

// Estimates are only for local limits. Unreported provider metrics stay NULL in usage_records.
export function estimate(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3);
}

export async function recordUsage(
  ctx: RunContext,
  budget: Budget,
  key: string,
  usage: Usage,
  estimatedTokens: number,
) {
  if (Object.hasOwn(budget.ledger, key) && !budget.ledger[key].receipt) return;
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
  budget.ledger[key] = { tokens: estimatedTokens, tools: usage.toolCalls };
  await ctx.save(ledgerKey, budget.ledger);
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
  await ctx.save(ledgerKey, budget.ledger);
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
