import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fields, id, modelRef, type Reasoning } from "../../shared/index.js";
import type { ModelMessage, ModelResponse, RunContext } from "../core.js";
import { AppError, authorization, forbidden, invalid, ModelFailure } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";
import {
  type Budget,
  compact,
  estimate,
  exhausted,
  metering,
  recordFailure,
  remaining,
  usageSchema,
} from "./budget.js";
import type { discover } from "./policy.js";
import { type Profile, parseOutput } from "./profile.js";

const count = z.int().nonnegative().max(2_147_483_647);
const modelCall = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(160),
  input: fields,
});
const calls = z
  .array(modelCall)
  .max(128)
  .refine((items) => new Set(items.map((c) => c.id)).size === items.length);
const text = z.string().max(4_000_000);
const toolMessage = z.strictObject({ role: z.literal("tool"), callId: z.string(), content: text });
const message = z.discriminatedUnion("role", [
  z.strictObject({ role: z.enum(["system", "user"]), content: text }),
  z.strictObject({ role: z.literal("assistant"), content: text, calls: calls.optional() }),
  toolMessage,
]);
const response = z.strictObject({
  text,
  calls,
  usage: usageSchema,
});
const version = z.strictObject({ id, version: z.int().positive() });
export const checkpoint = z.strictObject({
  agent: version,
  skills: z.array(version),
  model: modelRef,
  systemDefault: z.boolean(),
  conversationId: id.nullable(),
  messages: z.array(message),
  elapsedMs: count,
  turn: count,
  pending: response.extend({ tokens: count, results: z.array(toolMessage) }).nullable(),
});
export type Checkpoint = z.infer<typeof checkpoint>;

const badResponse = () => invalid("The model returned an invalid response");

function partialSecret(text: string, secrets: string[]) {
  for (const secret of secrets) {
    const start = Math.max(0, text.length - secret.length + 1);
    for (let i = start; i < text.length; i++) {
      if (text[i] === secret[0] && secret.startsWith(text.slice(i))) return true;
    }
  }
  return false;
}

export async function generate(
  ctx: RunContext,
  state: Checkpoint,
  profile: Profile,
  offered: Awaited<ReturnType<typeof discover>>["offered"],
  reasoning: Reasoning | undefined,
  budget: Budget,
  stream: boolean,
  save: () => Promise<void>,
) {
  const fallback = profile.fallback;
  const { app, signal } = ctx;
  let switching = false;
  for (;;) {
    signal.throwIfAborted();
    const left = remaining(budget);
    if (left.turns < 1) throw exhausted("turn");
    if (left.tokens < 1) throw exhausted("token");
    if (left.tools < 0) throw exhausted("tool call");
    const target = switching && fallback ? fallback : state.model;
    const catalog = offered(target, !left.searchKey);
    const tools = left.tools > 0 && left.turns > 1 ? catalog.tools : [];
    const input = compact(state.messages, tools, profile.outputSchema, left.tokens);
    const previousCalls = new Set(
      input.messages.flatMap((message) =>
        message.role === "assistant" && message.calls ? message.calls.map((call) => call.name) : [],
      ),
    );
    const historyTools = catalog.definitions.filter(
      (tool) => !tools.includes(tool) && previousCalls.has(tool.name),
    );
    if (switching && fallback) {
      state.model = fallback;
      state.systemDefault = false;
      await save();
      await ctx.event("fallback", "Primary provider unavailable; using the configured fallback", fallback);
    }
    const connection = await app.connections.get(ctx.run.ownerId, state.model.providerId);
    if (!["azure", "copilot"].includes(connection.kind)) throw invalid("Choose an AI provider");
    if (state.systemDefault && connection.visibility !== "system") throw forbidden();
    if (["authorization", "disconnected", "disconnecting"].includes(connection.status)) {
      throw authorization("Reconnect the selected AI provider");
    }
    const secrets = Object.entries(connection.credentials)
      .filter(([key]) => !/interval|after|expires/i.test(key))
      .map(([, value]) => value);
    assertSafeData([state.model, input.messages, tools, profile.outputSchema ?? null], secrets);
    let streamed = 0;
    let tail = "";
    let buffered = "";
    const tailLength = Math.max(128, ...secrets.map((secret) => secret.length));
    const delta = async (part: string) => {
      signal.throwIfAborted();
      streamed += part.length;
      if (streamed > 4_000_000) throw badResponse();
      const combined = tail + part;
      assertSafeData(combined, secrets);
      tail = combined.slice(-tailLength).toWellFormed();
      if (!stream || profile.outputSchema) return;
      // Keep a possible split credential out of the event log until it can be ruled out.
      buffered += part;
      if (partialSecret(buffered, secrets)) return;
      await ctx.event("delta", buffered);
      buffered = "";
    };
    let result: ModelResponse;
    signal.throwIfAborted();
    try {
      result = await app.providers.generate(app, {
        connection,
        model: state.model.model,
        messages: input.messages,
        maxTokens: input.maxTokens,
        tools,
        historyTools,
        outputSchema: profile.outputSchema,
        reasoning: isDeepStrictEqual(state.model, profile.model) ? reasoning : undefined,
        signal,
        delta,
      });
    } catch (error) {
      if (error instanceof ModelFailure) {
        const usage = metering(error.usage, state.model, secrets);
        await recordFailure(ctx, budget, usage, input);
      }
      signal.throwIfAborted();
      if (
        streamed ||
        !fallback ||
        isDeepStrictEqual(fallback, state.model) ||
        !(error instanceof AppError && error.retryable)
      )
        throw error;
      switching = true;
      continue;
    }
    signal.throwIfAborted();
    const usage = metering(result.usage, state.model, secrets);
    if (Array.isArray(result.calls)) usage.toolCalls = Math.max(usage.toolCalls, result.calls.length);
    const data = { text: result.text, calls: result.calls, usage };
    let reply: ModelResponse;
    try {
      assertSafeData(data, secrets);
      const parsed = response.safeParse(data);
      if (!parsed.success) throw badResponse();
      reply = parsed.data;
      if (!reply.calls.length) parseOutput(reply.text, profile.outputSchema);
    } catch (error) {
      await recordFailure(ctx, budget, usage, input);
      throw error;
    }
    const tokens =
      (usage.inputTokens ?? input.estimate) +
      (usage.outputTokens ?? estimate({ text: reply.text, calls: reply.calls }));
    state.messages = input.messages;
    state.turn++;
    state.pending = { ...reply, tokens, results: [] };
    // The entire proposal must be durable before approval or any consequential operation.
    await save();
    const remainder = profile.outputSchema || !streamed ? reply.text : buffered;
    if (stream && remainder) await ctx.event("delta", remainder);
    return;
  }
}

export function completeTurn(state: Checkpoint) {
  const batch = state.pending;
  if (!batch || batch.calls.length !== batch.results.length) throw invalid("Missing tool results");
  const assistant: ModelMessage = { role: "assistant", content: batch.text, calls: batch.calls };
  state.messages.push(assistant, ...batch.results);
  state.pending = null;
}
