import { randomUUID } from "node:crypto";
import type {
  AssistantMessageEvent,
  AssistantUsageData,
  CopilotClient,
  CopilotSession,
  Model,
} from "@microsoft/copilot-sdk";
import { type Fields, type ModelInfo, type Reasoning, reasoning, type Usage } from "../../shared/index.js";
import type { App, ModelRequest, ModelResponse, ResolvedConnection } from "../core.js";
import { unsupported } from "../errors.js";
import { badResponse, reportedFailure, selectModel } from "./common.js";
import {
  copilotError,
  policyDenied,
  readOnly,
  sessionOptions,
  verifyPolicy,
  withCopilot,
} from "./copilot-runtime.js";
import { Proposals, unexpectedTool } from "./copilot-tools.js";
import { assertSameGrant, refreshPending } from "./github.js";

const routingAliases = new Set(["auto", "fusion", "balance", "hydrafusion", "hydrafusion-max"]);
const modelConflict = () => unsupported("Copilot did not confirm the requested model and reasoning effort");

function capability(model: Model): ModelInfo | undefined {
  const { id, name, capabilities } = model;
  const limit = capabilities?.limits?.max_output_tokens;
  if (
    typeof id !== "string" ||
    !/^\w[\w.-]{0,119}$/.test(id) ||
    routingAliases.has(id) ||
    model.utility ||
    model.customModel ||
    (model.provider && model.provider.kind !== "copilot") ||
    model.warningText ||
    model.warningMessages?.length ||
    (model.policy && model.policy.state !== "enabled") ||
    !limit ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !(Number(capabilities?.limits?.max_context_window_tokens) > 0)
  )
    return;
  const efforts = capabilities.supports?.reasoningEffort ? (model.supportedReasoningEfforts ?? []) : [];
  const multiplier = model.billing?.multiplier;
  return {
    id,
    name: typeof name === "string" && name.length <= 120 && !/[\p{Cc}<>]/u.test(name) ? name : id,
    reasoning: [
      ...new Set(efforts.filter((effort): effort is Reasoning => reasoning.safeParse(effort).success)),
    ],
    multiplier:
      typeof multiplier === "number" && Number.isFinite(multiplier) && multiplier >= 0
        ? multiplier
        : undefined,
    maxTokens: limit,
    tools: capabilities.supports?.toolCalls === true,
    structured: false,
  };
}

async function catalog(client: CopilotClient, token: string): Promise<ModelInfo[]> {
  const { models } = await client.rpc.models.list({ gitHubToken: token, includeUtilityModels: false });
  const grouped = Map.groupBy(models, (model) => model.id);
  const result: ModelInfo[] = [];
  for (const group of grouped.values()) {
    const model = group.length === 1 && capability(group[0]);
    if (model) result.push(model);
  }
  if (!result.length)
    throw unsupported("No eligible Copilot models. Check your plan and organization policy");
  return result;
}

export function copilotModels(
  app: App,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<ModelInfo[]> {
  return withCopilot(app, connection, signal, ({ client, token }) => catalog(client, token));
}

async function exact(session: CopilotSession, { model, reasoning }: ModelRequest) {
  const current = await session.rpc.model.getCurrent();
  if (current.modelId !== model || (reasoning && current.reasoningEffort !== reasoning))
    throw modelConflict();
}

function verifyMessage(event: AssistantMessageEvent, model: string) {
  if (event.agentId || (event.data.model && event.data.model !== model)) throw modelConflict();
  const server = event.data.serverTools;
  if (
    server &&
    (Object.keys(server).some(
      (key) => !["provider", "items", "rawContentBlocks", "functionCallNamespaces"].includes(key),
    ) ||
      server.items?.length ||
      server.rawContentBlocks?.length ||
      Object.keys(server.functionCallNamespaces ?? {}).length)
  )
    throw unexpectedTool();
}

interface Accounting {
  events: AssistantUsageData[];
  limits: Fields;
  started: number;
}

function metrics(input: ModelRequest, { events, limits, started }: Accounting): Usage {
  // A partial count is not a total. In particular, SDK "cost" is a request multiplier, not currency.
  function sum(read: (item: AssistantUsageData) => number | undefined) {
    let total: number | undefined;
    for (const event of events) {
      const value = read(event);
      if (value == null || !Number.isFinite(value) || value < 0) return;
      total = (total ?? 0) + value;
    }
    return total;
  }
  const premium = sum((item) => item.cost);
  const credits = sum((item) =>
    item.aiCreditsStatus === "complete" ? item.copilotUsage?.totalNanoAiu : undefined,
  );
  if (premium !== undefined) limits.premiumRequests = premium;
  if (credits !== undefined) limits.aiCredits = credits / 1_000_000_000;
  return {
    providerId: input.connection.id,
    model: input.model,
    inputTokens: sum((item) => item.inputTokens),
    outputTokens: sum((item) => item.outputTokens),
    cachedTokens: sum((item) => item.cacheReadTokens),
    limits,
    toolCalls: 0,
    durationMs: Math.round(performance.now() - started),
  };
}

async function stream(
  session: CopilotSession,
  input: ModelRequest,
  proposals: Proposals,
  accounting: Accounting,
  maxTokens: number,
): Promise<ModelResponse> {
  const { events, limits } = accounting;
  limits.maxOutputTokens = maxTokens;
  const failed = Promise.withResolvers<never>();
  const idle = Promise.withResolvers<void>();
  let lastMessage: AssistantMessageEvent | undefined;
  let turns = 0;
  let output = Promise.resolve();
  let streamed = 0;
  let finished = false;
  const fail = (error: unknown) => {
    finished = true;
    failed.reject(error);
  };
  const emit = (text: string) => {
    streamed += text.length;
    if (streamed > 4 * 1024 * 1024) throw badResponse();
    // SDK callbacks are synchronous. Order persistence and propagate failed writes to the active turn.
    output = output
      .then(async () => {
        if (finished) return;
        input.signal.throwIfAborted();
        await input.delta(text);
      })
      .catch(fail);
  };
  proposals.begin(session.sessionId, fail);
  const unsubscribe = session.on((event) => {
    if (finished || input.signal.aborted) return;
    try {
      proposals.observe(event);
      if (
        (event.type === "assistant.turn_start" ||
          event.type === "assistant.turn_end" ||
          event.type === "tool.execution_start" ||
          event.type === "tool.execution_complete") &&
        event.data.model &&
        event.data.model !== input.model
      )
        throw modelConflict();
      if (event.agentId) {
        if (event.type === "assistant.turn_start") throw unexpectedTool();
        return;
      }
      switch (event.type) {
        case "assistant.turn_start":
          if (++turns > 1 || event.data.parentToolCallId || event.data.agentMode === "autopilot")
            throw unexpectedTool();
          break;
        case "assistant.message_delta":
          if (event.data.deltaContent) emit(event.data.deltaContent);
          break;
        case "assistant.message":
          verifyMessage(event, input.model);
          lastMessage = event;
          break;
        case "assistant.usage":
          if (!event.data || typeof event.data !== "object") throw badResponse();
          events.push(event.data);
          if (event.data.model !== input.model || event.data.isAuto || event.data.isByok)
            throw modelConflict();
          if (event.data.contentFilterTriggered || event.data.finishReason === "length")
            throw unsupported("Copilot filtered or truncated the response");
          break;
        case "session.usage_info":
          limits.contextTokens = event.data.currentTokens;
          limits.contextLimit = event.data.tokenLimit;
          break;
        case "session.quota_observation": {
          const quota = event.data.observation;
          if (
            quota.provider.kind === "copilot" &&
            quota.acquisitionStatus === "succeeded" &&
            quota.quantityKind === "authoritative_budget"
          ) {
            limits.quota = {
              unit: quota.unit,
              available: quota.availableQuantity ?? null,
              entitlement: quota.entitledQuantity ?? null,
              unlimited: quota.budgetMetadata?.unlimited ?? null,
              resetAt: quota.budgetMetadata?.resetAtEpochMs ?? null,
            };
          }
          break;
        }
        case "session.error":
          throw copilotError(event.data);
        case "session.model_change":
          if (
            event.data.newModel !== input.model ||
            (input.reasoning && event.data.reasoningEffort && event.data.reasoningEffort !== input.reasoning)
          )
            throw modelConflict();
          break;
        case "session.managed_settings_resolved":
          if (!readOnly(event.data)) throw policyDenied();
          break;
        case "session.idle":
          if (event.data.aborted || event.data.mode === "autopilot") throw badResponse();
          idle.resolve();
          break;
      }
    } catch (error) {
      fail(error);
    }
  });
  try {
    const { prompt } = proposals.history;
    // An empty batch continues the imported exchange, without fabricating a new user instruction.
    const sending =
      prompt === undefined
        ? Promise.all([
            session.rpc.sendMessages({ messages: [], wait: true, maxToolTurns: 1 }),
            idle.promise,
          ]).then(() => lastMessage)
        : session.sendAndWait({ prompt, source: `automation-${randomUUID()}`, maxToolTurns: 1 }, 180_000);
    const reply = (await Promise.race([failed.promise, sending])) ?? lastMessage;
    input.signal.throwIfAborted();
    if (reply) {
      verifyMessage(reply, input.model);
      proposals.message(reply);
    }
    const calls = proposals.finish();
    const text = reply?.data.content ?? "";
    if (!calls.length && (!text.trim() || (reply?.data.phase != null && reply.data.phase !== "final_answer")))
      throw badResponse();
    if (!reply?.data.model) await exact(session, input);
    if (!streamed && text) emit(text);
    await Promise.race([failed.promise, output]);
    input.signal.throwIfAborted();
    const usage = metrics(input, accounting);
    if (usage.outputTokens !== undefined && usage.outputTokens > maxTokens)
      throw unsupported("Copilot exceeded the requested output budget");
    usage.toolCalls = calls.length;
    return { text, calls, usage };
  } finally {
    finished = true;
    unsubscribe();
  }
}

export async function copilotGenerate(app: App, input: ModelRequest): Promise<ModelResponse> {
  const accounting: Accounting = { events: [], limits: {}, started: performance.now() };
  const { connection, signal } = input;
  if (input.outputSchema)
    throw unsupported("Use a structured-output Azure deployment for JSON Schema responses");
  const proposals = new Proposals(input, app.native);
  return withCopilot(app, connection, signal, async (runtime) => {
    const { client, token } = runtime;
    const model = selectModel(await catalog(client, token), input);
    if (proposals.history.ids.size && !model.tools) throw unexpectedTool();
    const maxTokens = Math.min(model.maxTokens ?? input.maxTokens, input.maxTokens);
    await verifyPolicy(runtime);
    let denied = false;
    const session = await client.createSession(
      sessionOptions(runtime, input, maxTokens, proposals.definitions, () => {
        denied = true;
      }),
    );
    if (!session.permissionModeResult?.success || session.permissionModeResult.mode !== "manual")
      throw policyDenied();
    if (!readOnly(await session.rpc.managedSettings.get())) throw policyDenied();
    await exact(session, input);
    const { effectiveAllowedModels, fallbackModel } = await session.rpc.model.setAllowedModels({
      allowedModels: [input.model],
    });
    if (
      effectiveAllowedModels?.length !== 1 ||
      effectiveAllowedModels[0] !== input.model ||
      (fallbackModel && fallbackModel !== input.model)
    )
      throw modelConflict();
    await exact(session, input);
    if (proposals.history.events.length)
      await session.rpc.history.importConversation({ events: proposals.history.events });
    const current = await app.connections.get(connection.ownerId, connection.id, "copilot");
    assertSameGrant(connection, current);
    // A session cannot be rebound to another token once its policy and identity have been established.
    if (current.revision !== connection.revision) throw refreshPending(current.credentials);
    signal.throwIfAborted();
    if (denied) throw unexpectedTool();
    const result = await stream(session, input, proposals, accounting, maxTokens);
    if (denied) throw unexpectedTool();
    return result;
  }).catch((error: unknown) => {
    if (accounting.events.length) throw reportedFailure(error, metrics(input, accounting));
    throw error;
  });
}
