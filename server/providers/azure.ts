import { AzureAuthorityHosts, ClientSecretCredential } from "@azure/identity";
import { _iterSSEMessages } from "openai/core/streaming";
import type {
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { z } from "zod";
import { azureModelSchema, fields, type ModelInfo, type Usage } from "../../shared/index.js";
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
import {
  badResponse,
  bounded,
  checkStatus,
  providerError,
  readJson,
  reportedFailure,
  selectModel,
  wireName,
} from "./common.js";

function azure(app: App, connection: ResolvedConnection) {
  const { config } = connection;
  const url = endpoint(app.config, config.endpoint ?? "");
  const version = config.apiVersion ?? "v1";
  const dated = /^\d{4}-\d{2}-\d{2}(-preview)?$/.test(version);
  if (!dated && version !== "v1" && version !== "preview")
    throw invalid("Choose v1, preview or a dated Azure API version");
  if (url.pathname !== "/" && (dated || !/^\/openai\/v1\/?$/.test(url.pathname)))
    throw invalid("Use the Azure resource origin, not a deployment URL");
  const parsed = z.array(azureModelSchema).min(1).max(100).safeParse(config.deployments);
  if (
    !parsed.success ||
    parsed.data.some(({ id }) => !/^[\w][\w.-]*$/.test(id)) ||
    new Set(parsed.data.map(({ id }) => id)).size !== parsed.data.length
  )
    throw invalid("Configure distinct Azure deployment names");
  return {
    deployments: parsed.data,
    target(deployment?: string) {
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
  request: ModelRequest,
  model: ModelInfo,
  response: Response,
  started: number,
  calls: ModelCall[],
  counts: z.infer<typeof chunk>["usage"],
): Usage {
  const inputTokens = counts?.prompt_tokens;
  const outputTokens = counts?.completion_tokens;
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
    providerId: request.connection.id,
    model: model.id,
    inputTokens,
    outputTokens,
    cachedTokens: counts?.prompt_tokens_details?.cached_tokens,
    cost,
    toolCalls: calls.length,
    limits: Object.keys(limits).length ? limits : undefined,
    durationMs: Math.round(performance.now() - started),
  };
}

export async function azureGenerate(app: App, input: ModelRequest): Promise<ModelResponse> {
  const started = performance.now();
  const { connection, signal } = input;
  const { target, deployments } = azure(app, connection);
  const model = selectModel(deployments, input);
  const maxTokens = Math.min(input.maxTokens, model.maxTokens ?? input.maxTokens);
  const names = new Map(input.tools.map(({ name }) => [wireName(name), name]));
  if (
    names.size !== input.tools.length ||
    names.size > 128 ||
    input.tools.some((tool) => tool.agentAllowed === false)
  )
    throw invalid("Offer at most 128 distinct agent tools");
  const body: ChatCompletionCreateParamsStreaming = {
    model: model.id,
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
  const response = await request(target(model.id), {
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

  const parts = new Map<number, Fragment>();
  let text = "";
  let finish: string | undefined;
  let counts: z.infer<typeof chunk>["usage"];
  let rejection: AppError | undefined;
  let done = false;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    for await (const event of _iterSSEMessages(bounded(response, 32 * 1024 * 1024), controller)) {
      signal.throwIfAborted();
      if (event.data === "[DONE]") {
        done = true;
        break;
      }
      if (!event.data) continue;
      const raw: unknown = JSON.parse(event.data);
      const parsed = chunk.safeParse(raw);
      const reported = parsed.success ? parsed.data.usage : accounting.safeParse(raw).data?.usage;
      if (reported) counts = { ...counts, ...reported };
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
    if (counts?.completion_tokens !== undefined && counts.completion_tokens > maxTokens)
      throw unsupported("Azure exceeded the requested output budget");
    const calls = toolCalls(parts, names);
    if (input.outputSchema && !calls.length) JSON.parse(text);
    return { text, calls, usage: usage(input, model, response, started, calls, counts) };
  } catch (error) {
    if (counts) throw reportedFailure(rejection ?? error, usage(input, model, response, started, [], counts));
    signal.throwIfAborted();
    if (rejection) throw rejection;
    if (error instanceof AppError) throw error;
    throw badResponse();
  } finally {
    signal.removeEventListener("abort", cancel);
    controller.abort();
  }
}
