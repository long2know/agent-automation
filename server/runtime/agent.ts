import { isDeepStrictEqual } from "node:util";
import type { AgentStep, ModelRef, WebSearch } from "../../shared/index.js";
import type { RunContext, ToolCall } from "../core.js";
import { AppError, conflict, forbidden, invalid, Suspension } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";
import {
  type Budget,
  budgetFor,
  exhausted,
  recordUsage,
  remaining,
  searchBudget,
  toolText,
} from "./budget.js";
import { finishSession, openSession } from "./chat.js";
import { delegate, delegateInput, discover, isSearch } from "./policy.js";
import { assertCurrent, instructions, loadProfile, type Profile, parseOutput } from "./profile.js";
import { type Checkpoint, checkpoint, completeTurn, generate } from "./turn.js";

type Policy = Awaited<ReturnType<typeof discover>>;

function versions(profile: Profile) {
  return {
    agent: { id: profile.id, version: profile.version },
    skills: profile.skills.map(({ id, version }) => ({ id, version })),
  };
}

function restore(raw: unknown, profile: Profile): Checkpoint {
  assertSafeData(raw);
  const loaded = checkpoint.safeParse(raw);
  if (!loaded.success) throw invalid("Invalid agent checkpoint");
  const { agent, skills, pending, model, systemDefault } = loaded.data;
  const primary = isDeepStrictEqual(model, profile.model) && systemDefault === profile.systemDefault;
  const fallback = isDeepStrictEqual(model, profile.fallback) && !systemDefault;
  if (!isDeepStrictEqual({ agent, skills }, versions(profile)) || !(primary || fallback)) {
    throw conflict("Agent or skill settings changed; start a new execution");
  }
  if (pending?.results.some((result, i) => result.callId !== pending.calls[i]?.id)) {
    throw invalid("Invalid agent tool checkpoint");
  }
  return loaded.data;
}

async function initialize(
  ctx: RunContext,
  step: AgentStep,
  profile: Profile,
  parents: Profile[],
): Promise<Checkpoint> {
  if (!profile.model) throw invalid("Select an AI provider and model for this agent");
  const memory = profile.agent.memory && parents.every((p) => p.agent.memory);
  const messages = await instructions(ctx, profile, memory);
  const { conversationId, history } = await openSession(ctx, step, profile.agent.name);
  messages.push(...history, { role: "user", content: profile.prompt });
  return {
    ...versions(profile),
    model: profile.model,
    systemDefault: profile.systemDefault,
    conversationId: conversationId ?? null,
    messages,
    elapsedMs: 0,
    turn: 0,
    pending: null,
  };
}

async function askDelegate(
  ctx: RunContext,
  call: ToolCall,
  lineage: Profile[],
  budget: Budget,
  webSearch: WebSearch,
) {
  const { agentId, prompt } = delegateInput.parse(call.input);
  if (lineage.some((profile) => profile.id === agentId || !profile.agent.delegates.includes(agentId))) {
    throw forbidden();
  }
  const step: AgentStep = { kind: "agent", id: "delegate", agentId, prompt, session: "fresh", webSearch };
  const child = await loadProfile(ctx, step);
  if (!child.model) throw invalid("Select an AI provider and model for the delegated agent");
  if (call.approval) {
    await ctx.approve(`delegate:${ctx.key}`, delegate, {
      effect: "communicate",
      input: { agentId, prompt },
      name: child.agent.name,
      ...versions(child),
      model: child.model,
      fallback: child.fallback ?? null,
      ...(webSearch !== "off" && { webSearch }),
      parents: lineage.map(versions),
    });
  }
  await assertCurrent(ctx, [...lineage, child]);
  await ctx.event("delegate", "Invoking an authorized agent", { agentId, key: ctx.key });
  return execute(ctx, step, lineage, budget, child);
}

async function dispatch(
  ctx: RunContext,
  call: ToolCall,
  lineage: Profile[],
  budget: Budget,
  policy: Policy,
  model: ModelRef,
) {
  await assertCurrent(ctx, lineage);
  if (call.name === delegate) return askDelegate(ctx, call, lineage, budget, policy.webSearch);
  const guarded: RunContext = {
    ...ctx,
    async approve(...args) {
      await ctx.approve(...args);
      await assertCurrent(ctx, lineage);
    },
  };
  if (isSearch(call.name)) {
    guarded.activeModel = { ...model };
    guarded.modelBudget = await searchBudget(ctx, budget, model);
  }
  return ctx.app.tools.invoke(guarded, call, policy.grants);
}

async function loop(
  ctx: RunContext,
  step: AgentStep,
  profile: Profile,
  parents: Profile[],
  budget: Budget,
  policy: Policy,
  state: Checkpoint,
  save: () => Promise<void>,
): Promise<unknown> {
  const lineage = [...parents, profile];
  for (;;) {
    ctx.signal.throwIfAborted();
    if (!state.pending) {
      const reasoning = step.reasoning ?? (step.model ? undefined : profile.agent.reasoning);
      await generate(ctx, state, profile, policy.offered, reasoning, budget, !parents.length, save);
      continue;
    }
    const pending = state.pending;
    const turn = `${ctx.key}:turn:${state.turn}`;
    await recordUsage(ctx, budget, turn, pending.usage, pending.tokens);
    const left = remaining(budget);
    if (left.tokens < 0) throw exhausted("token");
    if (left.tools < 0) throw exhausted("tool call");
    if (!pending.calls.length) {
      const result = parseOutput(pending.text, profile.outputSchema);
      ctx.signal.throwIfAborted();
      if (state.conversationId) await finishSession(ctx, state.conversationId, pending.text);
      return result;
    }
    if (left.turns < 1) throw exhausted("turn");
    if (!left.tokens) throw exhausted("token");
    const calls = pending.calls.map((call) => policy.bind(call, state.model));
    if (calls.filter((call) => isSearch(call.name)).length > 1) throw exhausted("web search");
    for (let index = pending.results.length; index < calls.length; index++) {
      ctx.signal.throwIfAborted();
      const available = remaining(budget);
      if (available.turns < 1) throw exhausted("turn");
      if (available.tokens < 1) throw exhausted("token");
      const child = { ...ctx, key: `${turn}:call:${index}` };
      const result = await dispatch(child, calls[index], lineage, budget, policy, state.model);
      ctx.signal.throwIfAborted();
      pending.results.push({ role: "tool", callId: pending.calls[index].id, content: toolText(result) });
      await save();
    }
    completeTurn(state);
    await save();
  }
}

const timeout = () => new AppError(422, "agent_timeout", "Agent execution time limit reached");

// Discovery and third-party adapters may not observe cancellation immediately.
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work(), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function execute(
  ctx: RunContext,
  step: AgentStep,
  parents: Profile[],
  parentBudget?: Budget,
  selected?: Profile,
): Promise<unknown> {
  ctx.signal.throwIfAborted();
  const started = performance.now();
  const key = `runtime:agent:${ctx.key}`;
  const profile = selected ?? (await loadProfile(ctx, step));
  const raw = await ctx.load(key);
  const restored = raw == null ? undefined : restore(raw, profile);
  const previous = restored?.elapsedMs ?? 0;
  const elapsed = () => previous + Math.round(performance.now() - started);
  const milliseconds = profile.agent.timeoutSeconds * 1000 - elapsed();
  if (milliseconds <= 0) throw timeout();
  const deadline = AbortSignal.timeout(milliseconds);
  const signal = AbortSignal.any([ctx.signal, deadline]);
  const active = { ...ctx, signal };
  signal.throwIfAborted();
  try {
    const budget = await budgetFor(active, profile, parentBudget);
    const policy = await bounded(signal, () => discover(active, profile, parents, step.webSearch));
    signal.throwIfAborted();
    const state = restored ?? (await initialize(active, step, profile, parents));
    const save = async () => {
      signal.throwIfAborted();
      state.elapsedMs = elapsed();
      assertSafeData(state);
      await ctx.save(key, state);
    };
    if (!restored) {
      await save();
      await ctx.event("agent", "Agent initialized", {
        ...versions(profile),
        model: state.model,
        key: ctx.key,
      });
    }
    try {
      return await bounded(signal, () => loop(active, step, profile, parents, budget, policy, state, save));
    } catch (error) {
      // Charge active work, but not time waiting for approval or a retry.
      if (error instanceof Suspension || (error instanceof AppError && error.retryable)) await save();
      throw error;
    }
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (deadline.aborted) throw timeout();
    throw error;
  }
}

export async function runAgent(ctx: RunContext, step: AgentStep): Promise<unknown> {
  return execute(ctx, step, []);
}
