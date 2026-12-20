import { AzureAuthorityHosts, ClientSecretCredential } from "@azure/identity";
import { _iterSSEMessages } from "openai/core/streaming";
import type {
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import { z } from "zod";
import {
  type AzureApiMode,
  azureApiMode,
  azureModelSchema,
  fields,
  type ModelInfo,
  type Usage,
  type WebSearchResult,
} from "../../shared/index.js";
import type {
  App,
  ModelCall,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ResolvedConnection,
} from "../core.js";
import { AppError, authorization, invalid, unsupported } from "../errors.js";
import { endpoint, request } from "../network.js";
import { assertSafeData } from "../tools/validation.js";
import { type AzureStream, readResponses, readSearch, responsesBody, searchBody } from "./azure-responses.js";
import {
  badResponse,
  bounded,
  checkStatus,
  providerError,
  readJson,
  reportedFailure,
  selectModel,
  wireName,
  withDeadline,
} from "./common.js";

export function usesResponses(mode: AzureApiMode | undefined, model: string): boolean {
  // Unset is the original Chat Completions contract, not an opt-in to automatic routing.
  return mode === "responses" || (mode === "auto" && /^gpt-(?:6|5\.6)(?:$|[.-])/i.test(model));
}

function azure(app: App, connection: ResolvedConnection) {
  if (connection.kind !== "azure") throw invalid("Choose an Azure connection");
  const { config } = connection;
  if (!azureApiMode.optional().safeParse(config.apiMode).success)
    throw invalid("Choose a valid Azure API mode");
  // An operator-managed Azure resource is not an outbound grant for arbitrary user connections.
  const origins = connection.managed
    ? { allowedOrigins: app.config.azure ? [app.config.azure.config.endpoint] : [] }
    : app.config;
  const url = endpoint(origins, config.endpoint ?? "");
  const version = config.apiVersion ?? "v1";
  const dated = /^\d{4}-\d{2}-\d{2}(-preview)?$/.test(version);
  if (!dated && version !== "v1" && version !== "preview")
    throw invalid("Choose v1, preview or a dated Azure API version");
  const parsed = z.array(azureModelSchema).min(1).max(100).safeParse(config.deployments);
  if (
    !parsed.success ||
    parsed.data.some(({ id }) => !/^[\w][\w.-]*$/.test(id)) ||
    new Set(parsed.data.map(({ id }) => id)).size !== parsed.data.length
  )
    throw invalid("Configure distinct Azure deployment names");
  for (const id of [config.defaultModel, config.memoryModel]) {
    if (id !== undefined && !parsed.data.some((model) => model.id === id))
      throw invalid("Choose a configured Azure deployment");
  }
  const deployments = parsed.data;
  const responsesOnly = deployments.every(({ id }) => usesResponses(config.apiMode, id));
  if (url.pathname !== "/" && ((dated && !responsesOnly) || !/^\/openai\/v1\/?$/.test(url.pathname)))
    throw invalid("Use the Azure resource origin, not a deployment URL");
  if (config.apiMode === "chat-only") {
    for (const deployment of deployments) deployment.tools = false;
  }
  return {
    deployments,
    target(deployment?: string) {
      // Dated versions apply to Chat Completions only, even on mixed-mode resources.
      if (deployment ? usesResponses(config.apiMode, deployment) : responsesOnly)
        return new URL(deployment ? "/openai/v1/responses" : "/openai/v1/models", url);
      const base = dated ? "/openai" : "/openai/v1";
      const path = dated && deployment ? `/deployments/${encodeURIComponent(deployment)}` : "";
      const target = new URL(base + path + (deployment ? "/chat/completions" : "/models"), url);
      if (version !== "v1") target.searchParams.set("api-version", version);
      return target;
    },
  };
}

async function headers(connection: ResolvedConnection, signal: AbortSignal): Promise<Record<string, string>> {
  const { apiKey, tenantId, clientId, clientSecret } = connection.credentials;
  signal.throwIfAborted();
  if ((connection.config.auth ?? "key") === "key") {
    if (!apiKey || !/^[!-~]+$/.test(apiKey)) throw authorization("Provide the Azure API key");
    return { "api-key": apiKey };
  }
  if (connection.config.auth !== "entra") throw invalid("Choose Azure API key or Entra authentication");
  if (!z.guid().safeParse(tenantId).success || !z.guid().safeParse(clientId).success || !clientSecret?.trim())
    throw authorization("Provide the Entra tenant ID, application ID and client secret");
  try {
    // A user-selected connection must never fall back to the host's identity or authority.
    const credential = new ClientSecretCredential(tenantId, clientId, clientSecret, {
      authorityHost: AzureAuthorityHosts.AzurePublicCloud,
    });
    const access = await credential.getToken("https://cognitiveservices.azure.com/.default", {
      abortSignal: signal,
    });
    if (!access?.token) throw authorization("Entra did not issue an access token");
    return { authorization: `Bearer ${access.token}` };
  } catch (error) {
    signal.throwIfAborted();
    const status = z.object({ statusCode: z.int() }).safeParse(error);
    if (status.success && (status.data.statusCode >= 500 || status.data.statusCode === 429))
      throw providerError(status.data.statusCode);
    throw authorization("Entra authentication failed. Check the service principal and Azure role assignment");
  }
}

export async function azureModels(
  app: App,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<ModelInfo[]> {
  const { target, deployments } = azure(app, connection);
  const response = await request(target(), { signal, headers: await headers(connection, signal) });
  await checkStatus(response);
  // Azure lists base models, not the caller's deployment aliases. Validate access without sending a prompt.
  const list = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });
  if (!list.safeParse(await readJson(response, signal, 4 * 1024 * 1024)).success) throw badResponse();
  return deployments;
}

function message(item: ModelMessage): ChatCompletionMessageParam {
  const { content } = item;
  if (item.role === "tool") return { role: "tool", content, tool_call_id: item.callId };
  if (item.role === "assistant" && item.calls?.length) {
    return {
      role: "assistant",
      content: content || null,
      tool_calls: item.calls.map(({ id, name, input }) => ({
        id,
        type: "function",
        function: { name: wireName(name), arguments: JSON.stringify(input) },
      })),
    };
  }
  return { role: item.role, content };
}

const count = z.int().nonnegative();
const accounting = z.object({
  usage: z
    .object({
      prompt_tokens: count.optional(),
      completion_tokens: count.optional(),
      prompt_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
    })
    .nullish(),
});
const chunk = accounting.extend({
  error: z.null().optional(),
  choices: z
    .array(
      z.object({
        index: z.literal(0).optional(),
        delta: z
          .object({
            role: z.literal("assistant").nullish(),
            content: z.string().nullish(),
            refusal: z.string().nullish(),
            function_call: z.null().optional(),
            tool_calls: z
              .array(
                z.object({
                  index: count.max(127),
                  id: z.string().nullish(),
                  type: z.literal("function").nullish(),
                  function: z
                    .object({ name: z.string().nullish(), arguments: z.string().nullish() })
                    .nullish(),
                }),
              )
              .max(128)
              .nullish(),
          })
          .nullish(),
        finish_reason: z.enum(["stop", "tool_calls", "length", "content_filter"]).nullish(),
      }),
    )
    .max(1),
});

interface Fragment {
  id: string;
  name: string;
  args: string;
}

function toolCalls(parts: Map<number, Fragment>, names: Map<string, string>): ModelCall[] {
  const ids = new Set<string>();
  return Array.from({ length: parts.size }, (_, index) => {
    const part = parts.get(index);
    if (!part || !/^[\w.:-]+$/.test(part.id) || ids.has(part.id)) throw badResponse();
    ids.add(part.id);
    const name = names.get(part.name);
    if (!name) throw unsupported("The model requested a tool that was not offered");
    const input = fields.safeParse(JSON.parse(part.args));
    if (!input.success) throw badResponse();
    return { id: part.id, name, input: input.data };
  });
}

function usage(
  connection: ResolvedConnection,
  model: ModelInfo,
  response: Response,
  started: number,
  toolCalls: number,
  counts: AzureStream["counts"],
): Usage {
  const { inputTokens, outputTokens, cachedTokens } = counts ?? {};
  const limits: Record<string, number> = {};
  for (const key of ["remaining-tokens", "remaining-requests", "limit-tokens", "limit-requests"]) {
    const value = response.headers.get(`x-ratelimit-${key}`);
    if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) limits[key] = Number(value);
  }
  const { inputCostPerMillion, outputCostPerMillion } = model;
  const cost =
    inputTokens !== undefined &&
    outputTokens !== undefined &&
    inputCostPerMillion !== undefined &&
    outputCostPerMillion !== undefined
      ? (inputTokens * inputCostPerMillion + outputTokens * outputCostPerMillion) / 1_000_000
      : undefined;
  return {
    providerId: connection.id,
    model: model.id,
    inputTokens,
    outputTokens,
    cachedTokens,
    cost,
    toolCalls,
    limits: Object.keys(limits).length ? limits : undefined,
    durationMs: Math.round(performance.now() - started),
  };
}

type Answer = Pick<ModelResponse, "text" | "calls"> | { output: WebSearchResult };

async function stream<T extends Answer>(
  target: URL,
  { connection, signal }: Pick<ModelRequest, "connection" | "signal">,
  model: ModelInfo,
  maxTokens: number,
  body: ChatCompletionCreateParamsStreaming | ResponseCreateParamsStreaming,
  read: (stream: AzureStream) => Promise<T>,
): Promise<T & { usage: Usage }> {
  const started = performance.now();
  const response = await request(target, {
    method: "POST",
    headers: {
      ...(await headers(connection, signal)),
      "content-type": "application/json",
      accept: "text/event-stream",
    },
    body: JSON.stringify(body),
    signal,
  });
  await checkStatus(response);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const source: AzureStream = {
    events: _iterSSEMessages(bounded(response, 32 * 1024 * 1024), controller),
    signal,
  };
  const meter = (calls: number) => usage(connection, model, response, started, calls, source.counts);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const answer = await read(source);
    signal.throwIfAborted();
    if (source.counts?.outputTokens !== undefined && source.counts.outputTokens > maxTokens)
      throw unsupported("Azure exceeded the requested output budget");
    // The runtime already accounts for the search tool that initiated a hosted request.
    return { ...answer, usage: meter("calls" in answer ? answer.calls.length : 0) };
  } catch (error) {
    if (source.counts) throw reportedFailure(signal.aborted ? signal.reason : error, meter(0));
    signal.throwIfAborted();
    if (error instanceof AppError) throw error;
    throw badResponse();
  } finally {
    signal.removeEventListener("abort", cancel);
    controller.abort();
  }
}

function chatBody(input: ModelRequest, maxTokens: number): ChatCompletionCreateParamsStreaming {
  return {
    model: input.model,
    messages: input.messages.map(message),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: maxTokens,
    reasoning_effort: input.reasoning,
    parallel_tool_calls: input.outputSchema && input.tools.length ? false : undefined,
    tools: input.tools.length
      ? input.tools.map(({ name, description, inputSchema }) => ({
          type: "function",
          function: { name: wireName(name), description, parameters: inputSchema },
        }))
      : undefined,
    response_format: input.outputSchema
      ? {
          type: "json_schema",
          json_schema: { name: "agent_response", strict: true, schema: input.outputSchema },
        }
      : undefined,
  };
}

async function readChat(stream: AzureStream, input: ModelRequest) {
  const { signal } = stream;
  const parts = new Map<number, Fragment>();
  let text = "";
  let finish: string | undefined;
  let counts: z.infer<typeof chunk>["usage"];
  let rejection: AppError | undefined;
  let done = false;
  try {
    for await (const event of stream.events) {
      signal.throwIfAborted();
      if (event.data === "[DONE]") {
        done = true;
        break;
      }
      if (!event.data) continue;
      const raw: unknown = JSON.parse(event.data);
      const parsed = chunk.safeParse(raw);
      const reported = parsed.success ? parsed.data.usage : accounting.safeParse(raw).data?.usage;
      if (reported) {
        counts = { ...counts, ...reported };
        stream.counts = {
          inputTokens: counts.prompt_tokens,
          outputTokens: counts.completion_tokens,
          cachedTokens: counts.prompt_tokens_details?.cached_tokens,
        };
      }
      if (!parsed.success || event.event === "error") throw badResponse();
      const choice = parsed.data.choices[0];
      if (!choice || rejection) continue;
      const { delta, finish_reason: reason } = choice;
      // Azure sends a separate usage frame after the final (possibly rejected) choice.
      if (reason === "content_filter" || delta?.refusal)
        rejection = unsupported("Azure declined the response");
      if (reason === "length")
        rejection = unsupported("Azure reached the token limit before completing the response");
      if (rejection) continue;
      if (finish && (reason || delta?.content || delta?.tool_calls?.length)) throw badResponse();
      if (reason) finish = reason;
      if (delta?.content) {
        text += delta.content;
        await input.delta(delta.content);
      }
      for (const fragment of delta?.tool_calls ?? []) {
        const part = parts.get(fragment.index) ?? { id: "", name: "", args: "" };
        part.id += fragment.id ?? "";
        part.name += fragment.function?.name ?? "";
        part.args += fragment.function?.arguments ?? "";
        if (part.name.length > 64 || part.id.length > 256 || part.args.length > 256 * 1024)
          throw badResponse();
        parts.set(fragment.index, part);
      }
    }
    signal.throwIfAborted();
    if (rejection) throw rejection;
    if (!done || finish !== (parts.size ? "tool_calls" : "stop") || (!parts.size && !text.trim()))
      throw badResponse();
    return { text, parts };
  } catch (error) {
    throw rejection ?? error;
  }
}

export async function azureGenerate(app: App, input: ModelRequest): Promise<ModelResponse> {
  const { target, deployments } = azure(app, input.connection);
  const model = selectModel(deployments, input);
  const maxTokens = Math.min(input.maxTokens, model.maxTokens ?? input.maxTokens);
  const names = new Map(input.tools.map(({ name }) => [wireName(name), name]));
  if (
    names.size !== input.tools.length ||
    names.size > 128 ||
    input.tools.some((tool) => tool.agentAllowed === false)
  )
    throw invalid("Offer at most 128 distinct agent tools");
  if (
    !model.tools &&
    input.messages.some((m) => m.role === "tool" || (m.role === "assistant" && m.calls?.length))
  )
    throw unsupported("The selected deployment does not support tool history");
  const responses = usesResponses(input.connection.config.apiMode, model.id);
  const body = responses ? responsesBody(input, maxTokens) : chatBody(input, maxTokens);
  return stream(target(model.id), input, model, maxTokens, body, async (source) => {
    const { text, parts } = responses ? await readResponses(source, input) : await readChat(source, input);
    const calls = toolCalls(parts, names);
    if (input.outputSchema && !calls.length) JSON.parse(text);
    return { text, calls };
  });
}

export async function azureWebSearch(
  app: App,
  connection: ResolvedConnection,
  model: string,
  query: string,
  maxTokens: number,
  signal: AbortSignal,
): Promise<{ output: WebSearchResult; usage: Usage }> {
  const { target, deployments } = azure(app, connection);
  const deployment = deployments.find(({ id }) => id === model);
  if (!deployment?.tools || !usesResponses(connection.config.apiMode, model))
    throw unsupported("Azure web search requires a configured Responses deployment with tools enabled");
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw invalid("Invalid token budget");
  const limit = Math.min(maxTokens, deployment.maxTokens ?? maxTokens);
  if (!query.trim() || query.length > 300 || /[\p{Cc}\u2028\u2029]/u.test(query))
    throw invalid("Web search needs a short, single-line query");
  const term = query.trim();
  const secrets = Object.values(connection.credentials);
  assertSafeData(term, secrets);
  return withDeadline(signal, 180_000, (deadline) =>
    stream(
      target(model),
      { connection, signal: deadline },
      deployment,
      limit,
      searchBody(model, term, limit),
      async (source) => ({ output: await readSearch(source, term, secrets) }),
    ),
  );
}
