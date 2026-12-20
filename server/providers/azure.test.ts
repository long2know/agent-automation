import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ClientSecretCredential } from "@azure/identity";
import Fastify from "fastify";
import { settingsSchema, type ToolDefinition } from "../../shared/index.js";
import type { App, ModelRequest, ResolvedConnection } from "../core.js";
import { AppError, ModelFailure } from "../errors.js";
import { azureWebSearch, usesResponses } from "./azure.js";
import { providers, registerProviderRoutes } from "./index.js";

const origin = "https://resource.openai.azure.com";
const model = "custom-deployment";
const lookup: ToolDefinition = {
  name: "fitness.lookup",
  description: "Look up an activity",
  inputSchema: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] },
  outputSchema: {},
  connectionId: "server-only",
  effect: "read",
};

function fixture() {
  const connection: ResolvedConnection = {
    id: "1822f00f-cd5f-46ec-ad0e-1db29efacb28",
    ownerId: "abc",
    kind: "azure",
    name: "Test",
    status: "connected",
    visibility: "private",
    grants: [],
    createdAt: "",
    updatedAt: "",
    lastSuccess: null,
    revision: 1,
    accessRevision: 1,
    credentials: { apiKey: "synthetic" },
    config: {
      endpoint: origin,
      auth: "key",
      deployments: [
        {
          id: model,
          tools: true,
          structured: true,
          reasoning: ["high"],
          maxTokens: 800,
          inputCostPerMillion: 2,
          outputCostPerMillion: 6,
        },
      ],
    },
  };
  const app = {
    providers,
    config: { allowedOrigins: [origin] },
    connections: {
      async get(ownerId: string, id: string) {
        assert.equal(ownerId, connection.ownerId);
        assert.equal(id, connection.id);
        return connection;
      },
    },
  } as App;
  const deltas: string[] = [];
  const controller = new AbortController();
  const input: ModelRequest = {
    model,
    maxTokens: 1000,
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    signal: controller.signal,
    connection,
    async delta(text) {
      deltas.push(text);
    },
  };
  return { app, connection, input, deltas, controller };
}

function transport(t: TestContext, ...responses: (Response | ((request: Request) => Promise<Response>))[]) {
  const calls: Request[] = [];
  const expected = responses.length;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(req);
    const response = responses.shift();
    assert.ok(response);
    return typeof response === "function" ? response(req.clone()) : response;
  });
  t.after(() => assert.equal(calls.length, expected));
  return calls;
}

function sse(...records: unknown[]) {
  const wire = `: ping\r\n\r\n${records
    .map((record) => `data: ${typeof record === "string" ? record : JSON.stringify(record)}\r\n\r\n`)
    .join("")}`;
  const bytes = new TextEncoder().encode(wire);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream", "x-ratelimit-remaining-tokens": "100" } },
  );
}
const frame = (delta: object, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta, finish_reason }],
});
const message = (text: string, annotations: unknown[] = []) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text, annotations }],
});
const completed = (output: unknown[], extra: object = {}) => ({
  type: "response.completed",
  response: { status: "completed", output, ...extra },
});
const tokens = { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } };

test("the model route checks Azure connectivity but exposes only configured deployments", async (t) => {
  const { app, connection } = fixture();
  const calls = transport(t, Response.json({ data: [{ id: "not-a-deployment" }] }));
  const api = Fastify();
  t.after(() => api.close());
  api.addHook("onRequest", async (request) => {
    request.user = {
      id: "abc",
      name: "Person",
      admin: false,
      enabled: true,
      settings: settingsSchema.parse({}),
    };
  });
  registerProviderRoutes(api, app);
  const response = await api.inject(`/api/connections/${connection.id}/models`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), connection.config.deployments);
  assert.equal(calls[0].url, `${origin}/openai/v1/models`);
  assert.equal(calls[0].redirect, "manual");
  assert.equal(calls[0].headers.get("api-key"), "synthetic");
});

test("Azure streams only visible text, binds split function calls, and preserves tool history and usage", async (t) => {
  const { app, input, deltas } = fixture();
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  };
  input.reasoning = "high";
  input.outputSchema = schema;
  input.tools = [lookup];
  let alias = "";
  const calls = transport(
    t,
    async (request) => {
      alias = (await request.json()).tools[0].function.name;
      return sse(
        { choices: [], prompt_filter_results: [] },
        frame({ content: "Café ", reasoning_content: "hidden" }),
        frame({ content: "☕" }),
        frame({
          tool_calls: [
            { index: 0, type: "function", id: "call_1", function: { name: alias, arguments: '{"num' } },
          ],
        }),
        frame({ tool_calls: [{ index: 0, function: { arguments: 'ber":12}' } }] }, "tool_calls"),
        {
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
        },
        "[DONE]",
      );
    },
    sse(frame({ content: '{"ok":true}' }, "stop"), "[DONE]"),
  );
  const first = await providers.generate(app, input);
  assert.deepEqual(deltas, ["Café ", "☕"]);
  assert.equal(first.text, "Café ☕");
  assert.deepEqual(first.calls, [{ id: "call_1", name: lookup.name, input: { number: 12 } }]);
  assert.deepEqual(first.usage, {
    providerId: input.connection.id,
    model,
    inputTokens: 10,
    outputTokens: 5,
    cachedTokens: 4,
    toolCalls: 1,
    cost: 0.00005,
    durationMs: first.usage.durationMs,
    limits: { "remaining-tokens": 100 },
  });
  const body = await calls[0].json();
  assert.equal(calls[0].url, `${origin}/openai/v1/chat/completions`);
  assert.match(alias, /^[\w-]{1,64}$/);
  assert.equal(body.max_completion_tokens, 800);
  assert.equal(body.reasoning_effort, "high");
  assert.deepEqual(body.response_format.json_schema, { name: "agent_response", strict: true, schema });
  assert.deepEqual(body.tools[0].function.parameters, lookup.inputSchema);
  assert.doesNotMatch(JSON.stringify(body), /server-only|synthetic|hidden/);
  input.messages.push(
    { role: "assistant", content: first.text, calls: first.calls },
    { role: "tool", content: "found", callId: "call_1" },
  );
  const final = await providers.generate(app, input);
  const followUp = await calls[1].json();
  assert.equal(followUp.messages[1].tool_calls[0].function.name, alias);
  assert.deepEqual(followUp.messages[2], { role: "tool", content: "found", tool_call_id: "call_1" });
  assert.equal(final.text, '{"ok":true}');
  assert.equal(final.usage.inputTokens, undefined);
  assert.equal(final.usage.cost, undefined);
});

test("Entra uses only an explicit service principal; dated requests respect the smaller caller budget", async (t) => {
  const { app, connection, input } = fixture();
  connection.config.auth = "entra";
  connection.config.apiVersion = "2025-01-01-preview";
  const token = t.mock.method(ClientSecretCredential.prototype, "getToken", async () => ({ token: "entra" }));
  const calls = transport(t, sse(frame({ content: "Hi" }, "stop"), "[DONE]"));
  await assert.rejects(providers.generate(app, input), { code: "authorization_required" });
  assert.equal(token.mock.callCount(), 0);
  connection.credentials = {
    tenantId: "e525be89-744d-4e5b-aa9b-2c24c18f8024",
    clientId: "4f762b56-aadc-4f68-8e5b-3f96225509a3",
    clientSecret: "synthetic",
  };
  await providers.generate(app, { ...input, maxTokens: 150 });
  assert.equal(token.mock.calls[0].arguments[0], "https://cognitiveservices.azure.com/.default");
  assert.equal(
    calls[0].url,
    `${origin}/openai/deployments/${model}/chat/completions?api-version=2025-01-01-preview`,
  );
  assert.equal(calls[0].headers.get("authorization"), "Bearer entra");
  assert.equal(calls[0].headers.has("api-key"), false);
  assert.equal((await calls[0].json()).max_completion_tokens, 150);
});

test("unapproved targets, unknown models and unsupported settings fail before any request", async (t) => {
  const { app, connection, input } = fixture();
  transport(t);
  await assert.rejects(providers.generate(app, { ...input, reasoning: "low" }), { code: "unsupported" });
  await assert.rejects(providers.generate(app, { ...input, model: "other" }), { code: "unsupported" });
  connection.config.endpoint = "https://unapproved.example";
  await assert.rejects(providers.generate(app, input), { code: "origin_not_allowed" });
});

test("Azure rejects truncated streams, unoffered calls, and unsafe errors without retrying or leaking bodies", async (t) => {
  const { app, input } = fixture();
  transport(
    t,
    sse(frame({ content: "Partial" }, "stop")),
    sse(frame({ content: "Partial" }, "length"), "[DONE]"),
    sse(
      frame(
        { tool_calls: [{ index: 0, id: "bad", function: { name: "other", arguments: "{}" } }] },
        "tool_calls",
      ),
      "[DONE]",
    ),
    sse("synthetic-secret"),
    Response.json({ message: "synthetic-secret" }, { status: 429, headers: { "retry-after-ms": "2500" } }),
  );
  for (const status of [502, 422, 422, 502, 429]) {
    await assert.rejects(providers.generate(app, input), (error) => {
      assert.ok(error instanceof AppError);
      assert.equal(error instanceof ModelFailure, false);
      assert.equal(error.status, status);
      assert.doesNotMatch(error.message, /synthetic-secret/);
      if (status === 429) assert.equal(error.retryAfter, 3);
      return true;
    });
  }
});

test("Azure keeps billable usage when tool JSON is malformed or the final choice is rejected", async (t) => {
  const { app, input } = fixture();
  const usage = { prompt_tokens: 11, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 5 } };
  input.tools = [{ ...lookup, name: "lookup" }];
  transport(
    t,
    sse(
      frame(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: {
                name: "lookup",
                arguments: '{"sensitive-tool-input":',
              },
            },
          ],
        },
        "tool_calls",
      ),
      { choices: [], usage },
      "[DONE]",
    ),
    sse(frame({}, "length"), { choices: [], usage }, "[DONE]"),
    sse({ choices: "malformed", usage }, "[DONE]"),
  );
  for (const code of ["provider_response", "unsupported", "provider_response"]) {
    await assert.rejects(providers.generate(app, input), (error) => {
      assert.ok(error instanceof ModelFailure);
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive-tool-input|synthetic/);
      assert.partialDeepStrictEqual(error.usage, {
        providerId: input.connection.id,
        model,
        inputTokens: 11,
        outputTokens: 3,
        cachedTokens: 5,
        cost: 0.00004,
        toolCalls: 0,
        limits: { "remaining-tokens": 100 },
      });
      return true;
    });
  }
});

test("caller cancellation stops Azure deltas and does not produce a completed answer", async (t) => {
  const { app, input, controller } = fixture();
  transport(t, sse(frame({ content: "one" }), frame({ content: "two" }, "stop"), "[DONE]"));
  input.delta = async (delta) => {
    assert.equal(delta, "one");
    controller.abort();
  };
  await assert.rejects(providers.generate(app, input), { name: "AbortError" });
});

test("Azure auto routes only modern deployment families; unset and explicit chat modes never switch", async (t) => {
  const { app, connection, input } = fixture();
  for (const id of ["gpt-6", "GPT-6.1-sol", "gpt-6-astra", "gpt-5.6", "GPT-5.6-new"])
    assert.equal(usesResponses("auto", id), true, id);
  for (const id of ["gpt-60", "gpt-5.60", "my-gpt-6", "gpt-6_extra", model])
    assert.equal(usesResponses("auto", id), false, id);
  input.model = "gpt-6.2-sol";
  connection.config.deployments?.push({ id: input.model, tools: true, structured: false, reasoning: [] });
  const chat = () => sse(frame({ content: "chat" }, "stop"), "[DONE]");
  const calls = transport(
    t,
    chat(),
    chat(),
    Response.json({ data: [] }),
    chat(),
    sse(completed([message("response")])),
  );
  for (const mode of [undefined, "chat-completions", "chat-only", "auto"] as const) {
    connection.config.apiMode = mode;
    if (mode === "chat-only") {
      const available = await providers.models(app, connection, input.signal);
      assert.ok(available.every((deployment) => !deployment.tools));
      assert.ok(connection.config.deployments?.every((deployment) => deployment.tools));
      await assert.rejects(providers.generate(app, { ...input, tools: [lookup] }), { code: "unsupported" });
      await assert.rejects(
        providers.generate(app, { ...input, messages: [{ role: "tool", callId: "1", content: "history" }] }),
        { code: "unsupported" },
      );
    }
    const result = await providers.generate(app, input);
    assert.equal(result.text, mode === "auto" ? "response" : "chat");
  }
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    [
      "/openai/v1/chat/completions",
      "/openai/v1/chat/completions",
      "/openai/v1/models",
      "/openai/v1/chat/completions",
      "/openai/v1/responses",
    ],
  );
});

test("Responses sends stateless schemas and replays only visible text, bound calls and matched results", async (t) => {
  const { app, input, connection, deltas } = fixture();
  connection.config.apiMode = "responses";
  connection.config.apiVersion = "2025-01-01-preview";
  input.messages.unshift({ role: "system", content: "Use the tools" });
  input.outputSchema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    additionalProperties: false,
    required: ["ok"],
  };
  input.tools = [lookup];
  input.reasoning = "high";
  const calls = transport(
    t,
    async (request) => {
      const { name } = (await request.json()).tools[0];
      return sse(
        { type: "response.reasoning_summary_text.delta", delta: "hidden" },
        { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Café " },
        { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "☕" },
        { type: "response.function_call_arguments.delta", delta: '{"number":' },
        completed(
          [
            { type: "reasoning", encrypted_content: "hidden", summary: [{ text: "hidden" }] },
            message("Café ☕"),
            { type: "function_call", id: "item_1", call_id: "call_1", name, arguments: '{"number":12}' },
          ],
          { usage: tokens },
        ),
      );
    },
    sse(
      { type: "response.output_text.delta", delta: '{"ok":' },
      completed([message('{"ok":true}')]),
      "[DONE]",
    ),
    Response.json({ data: [] }),
  );
  const first = await providers.generate(app, input);
  assert.deepEqual(deltas, ["Café ", "☕"]);
  assert.equal(first.text, "Café ☕");
  assert.deepEqual(first.calls, [{ id: "call_1", name: lookup.name, input: { number: 12 } }]);
  assert.partialDeepStrictEqual(first.usage, {
    providerId: connection.id,
    model,
    inputTokens: 10,
    outputTokens: 5,
    cachedTokens: 4,
    cost: 0.00005,
    toolCalls: 1,
    limits: { "remaining-tokens": 100 },
  });
  const body = await calls[0].json();
  assert.equal(calls[0].url, `${origin}/openai/v1/responses`);
  assert.partialDeepStrictEqual(body, {
    model,
    stream: true,
    store: false,
    instructions: "Use the tools",
    input: [{ role: "user", content: "hello" }],
    reasoning: { effort: "high" },
    max_output_tokens: 800,
    parallel_tool_calls: false,
    text: {
      format: { type: "json_schema", name: "agent_response", strict: true, schema: input.outputSchema },
    },
  });
  const alias = body.tools[0].name;
  assert.match(alias, /^[\w-]{1,64}$/);
  assert.equal(body.tools[0].type, "function");
  assert.deepEqual(body.tools[0].parameters, lookup.inputSchema);
  input.tools = [];
  input.messages.push(
    { role: "assistant", content: first.text, calls: first.calls },
    { role: "tool", callId: "call_1", content: '{"found":true}' },
  );
  const final = await providers.generate(app, input);
  const followUp = await calls[1].json();
  assert.deepEqual(followUp.input.slice(1), [
    { role: "assistant", content: "Café ☕" },
    { type: "function_call", call_id: "call_1", name: alias, arguments: '{"number":12}' },
    { type: "function_call_output", call_id: "call_1", output: '{"found":true}' },
  ]);
  assert.equal(followUp.tools, undefined);
  assert.equal(final.text, '{"ok":true}');
  assert.equal(final.usage.inputTokens, undefined);
  assert.equal(final.usage.cost, undefined);
  assert.deepEqual(deltas, ["Café ", "☕", '{"ok":', "true}"]);
  await providers.models(app, connection, input.signal);
  assert.equal(calls[2].url, `${origin}/openai/v1/models`);
  assert.doesNotMatch(
    JSON.stringify([body, first, followUp]),
    /hidden|encrypted_content|previous_response_id|server-only|synthetic/,
  );
});

test("Responses rejects unmatched tool history, invalid deployment choices and denied tools locally", async (t) => {
  const { app, input, connection } = fixture();
  transport(t);
  connection.config.apiMode = "responses";
  await assert.rejects(providers.generate(app, { ...input, model: "alias" }), { code: "unsupported" });
  await assert.rejects(providers.generate(app, { ...input, tools: [{ ...lookup, agentAllowed: false }] }), {
    code: "invalid",
  });
  input.messages.push({ role: "assistant", content: "", calls: [{ id: "1", name: lookup.name, input: {} }] });
  await assert.rejects(providers.generate(app, input), { code: "invalid" });
  input.messages.push({ role: "tool", callId: "2", content: "{}" });
  await assert.rejects(providers.generate(app, input), { code: "invalid" });
  connection.config.memoryModel = "unknown";
  await assert.rejects(providers.models(app, connection, input.signal), { code: "invalid" });
});

test("Responses binds streamed text to its item and excludes commentary from structured answers", async (t) => {
  const { app, connection, input, deltas } = fixture();
  connection.config.apiMode = "responses";
  input.outputSchema = { type: "object" };
  const commentary = { ...message("Checking now"), phase: "commentary" };
  const answer = { ...message('{"ok":true}'), phase: "final_answer" };
  transport(
    t,
    sse(
      { type: "response.output_item.added", output_index: 0, item: commentary },
      { type: "response.output_item.added", output_index: 2, item: answer },
      { type: "response.output_text.delta", output_index: 2, delta: '{"ok":' },
      { type: "response.output_text.delta", output_index: 0, delta: "Checking now" },
      { type: "response.reasoning_text.delta", output_index: 1, delta: "hidden" },
      completed([commentary, { type: "reasoning" }, answer]),
    ),
    sse(
      { type: "response.output_text.delta", output_index: 0, delta: "Checking now" },
      { type: "response.output_text.delta", output_index: 1, delta: '{"ok":' },
      completed([commentary, answer]),
    ),
  );
  for (let i = 0; i < 2; i++) {
    const result = await providers.generate(app, input);
    assert.equal(result.text, '{"ok":true}');
    assert.deepEqual(deltas.splice(0), ['{"ok":', "true}"]);
  }
});

test("Responses requires a visible answer or a function proposal, not commentary", async (t) => {
  const { app, connection, input, deltas } = fixture();
  connection.config.apiMode = "responses";
  input.tools = [{ ...lookup, name: "lookup" }];
  const commentary = { ...message("Checking"), phase: "commentary" };
  transport(
    t,
    sse(
      { type: "response.output_text.delta", output_index: 0, delta: "Checking" },
      completed([commentary], { usage: tokens }),
    ),
    sse(
      { type: "response.output_item.added", output_index: 0, item: message("") },
      { type: "response.output_text.delta", output_index: 0, delta: "Checking" },
      { type: "response.output_item.done", output_index: 0, item: commentary },
      completed([
        message("Checking"),
        { type: "function_call", name: "lookup", arguments: '{"number":2}', call_id: "id" },
      ]),
    ),
  );
  await assert.rejects(providers.generate(app, input), (error) => {
    assert.ok(error instanceof ModelFailure);
    assert.equal(error.code, "provider_response");
    assert.equal(error.usage.outputTokens, 5);
    return true;
  });
  const result = await providers.generate(app, input);
  assert.equal(result.text, "");
  assert.deepEqual(result.calls, [{ id: "id", name: "lookup", input: { number: 2 } }]);
  assert.deepEqual(deltas, []);
});

test("Responses accounts for failed, incomplete, malformed and over-budget output without a fallback", async (t) => {
  const { app, input, connection } = fixture();
  connection.config.apiMode = "responses";
  input.outputSchema = { type: "object" };
  const failure = { code: "rate_limit_exceeded", message: "hidden provider data" };
  const unoffered = { type: "function_call", name: "other", call_id: "id", arguments: "{}" };
  const timedOut = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" }, usage: tokens },
  };
  transport(
    t,
    sse({ type: "response.output_text.delta", delta: "partial" }, "[DONE]"),
    sse({ type: "error", ...failure }),
    sse({ type: "response.failed", response: { error: failure, usage: tokens } }),
    sse(timedOut),
    sse(completed([unoffered], { usage: tokens })),
    sse(completed([message("not json")], { usage: tokens })),
    sse(completed([message("{}")], { usage: { ...tokens, output_tokens: 801 } })),
    sse(completed([{ type: "reasoning", summary: "hidden" }], { usage: tokens })),
    sse(completed([{ type: "web_search_call", status: "completed" }], { usage: tokens })),
  );
  await assert.rejects(providers.generate(app, input), { code: "provider_response" });
  await assert.rejects(providers.generate(app, input), { code: "rate_limited" });
  for (const code of [
    "rate_limited",
    "unsupported",
    "unsupported",
    "provider_response",
    "unsupported",
    "provider_response",
    "unsupported",
  ]) {
    await assert.rejects(providers.generate(app, input), (error) => {
      assert.ok(error instanceof ModelFailure);
      assert.equal(error.code, code);
      assert.equal(error.usage.inputTokens, 10);
      assert.equal(error.usage.toolCalls, 0);
      assert.doesNotMatch(error.message + JSON.stringify(error), /hidden|synthetic/);
      return true;
    });
  }
});

test("Responses observes cancellation while streaming and never returns partial output", async (t) => {
  transport(
    t,
    sse(
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...message(""), phase: "final_answer" },
      },
      { type: "response.output_text.delta", output_index: 0, delta: "one" },
      "[DONE]",
    ),
    sse({ type: "response.output_text.delta", delta: "one" }, completed([message("one two")])),
  );
  for (let i = 0; i < 2; i++) {
    const { app, input, connection, controller } = fixture();
    connection.config.apiMode = "responses";
    input.delta = async (delta) => {
      assert.equal(delta, "one");
      controller.abort();
    };
    await assert.rejects(providers.generate(app, input), { name: "AbortError" });
  }
});

test("Azure hosted search sends only one public query and meters safe, bounded citations and sources", async (t) => {
  const { app, input, connection } = fixture();
  connection.config.apiMode = "responses";
  const search = {
    type: "web_search_call",
    status: "completed",
    action: {
      type: "search",
      query: "private-provider-data",
      sources: [
        { type: "url", url: "https://site.example/page" },
        { type: "url", url: "http://example.org" },
      ],
    },
    results: [
      { type: "text_result", url: "https://example.org/unsafe", snippet: `${"x".repeat(1198)}synthetic` },
    ],
  };
  const notes = [
    "https://SITE.example/page",
    "javascript:alert(1)",
    "https://user:pass@example.com",
    "https://site.example/a\nb",
    "https://site.example/page?token=private",
  ].map((url) => ({ type: "url_citation", title: "Cited", url }));
  const calls = transport(
    t,
    sse(
      { type: "response.reasoning_text.delta", delta: "private-provider-data" },
      completed(
        [
          search,
          {
            ...message("Checking", [{ type: "url_citation", url: "https://private.example" }]),
            phase: "commentary",
          },
          { ...message("Summary", notes), phase: "final_answer" },
        ],
        { usage: tokens, tool_usage: { web_search: { num_requests: 3 } } },
      ),
    ),
    sse(
      completed([
        search,
        message(
          "x".repeat(8200),
          Array.from({ length: 30 }, (_, i) => ({ type: "url_citation", url: `https://site.example/${i}` })),
        ),
      ]),
    ),
  );
  const { output, usage } = await azureWebSearch(app, connection, model, " public query ", 150, input.signal);
  const body = await calls[0].json();
  assert.equal(calls[0].url, `${origin}/openai/v1/responses`);
  assert.deepEqual(body.tools, [{ type: "web_search" }]);
  assert.partialDeepStrictEqual(body, {
    input: "public query",
    max_output_tokens: 150,
    stream: true,
    store: false,
    max_tool_calls: 1,
    parallel_tool_calls: false,
    tool_choice: "required",
    include: ["web_search_call.action.sources"],
  });
  assert.doesNotMatch(JSON.stringify(body), /function|hello|synthetic|reasoning/);
  assert.deepEqual(output, {
    provider: "azure",
    query: "public query",
    summary: "Summary",
    requests: 3,
    results: [
      { url: "https://site.example/page", title: "Cited", snippet: "" },
      { url: "http://example.org/", title: "example.org", snippet: "" },
    ],
  });
  assert.partialDeepStrictEqual(usage, {
    providerId: connection.id,
    model,
    inputTokens: 10,
    outputTokens: 5,
    cachedTokens: 4,
    cost: 0.00005,
    toolCalls: 0,
  });
  const next = await azureWebSearch(app, connection, model, "query", 1000, input.signal);
  assert.equal((await calls[1].json()).max_output_tokens, 800);
  assert.equal(next.output.requests, undefined);
  assert.equal(next.output.summary?.length, 8000);
  assert.equal(next.output.results.length, 24);
});

test("Azure search fails closed for unauthorized deployments, unsafe queries and absent or unexpected calls", async (t) => {
  const { app, input, connection } = fixture();
  const search = { type: "web_search_call", status: "completed" };
  const attempt = (term = "query", id = model) =>
    azureWebSearch(app, connection, id, term, 100, input.signal);
  transport(
    t,
    sse(completed([message("unverified")], { usage: tokens })),
    sse(completed([search, { ...message("unverified"), phase: "commentary" }], { usage: tokens })),
    sse(completed([{ ...search, status: "failed" }, message("unverified")], { usage: tokens })),
    sse(completed([search, search, message("unverified")], { usage: tokens })),
    sse(
      completed([search, { type: "function_call", call_id: "id", name: "other", arguments: "{}" }], {
        usage: tokens,
      }),
    ),
    sse(completed([search, message(`${"x".repeat(7998)}synthetic`)], { usage: tokens })),
  );
  await assert.rejects(attempt(), { code: "unsupported" });
  connection.config.apiMode = "responses";
  await assert.rejects(attempt("query", "missing"), { code: "unsupported" });
  for (const term of [" ", "x".repeat(301), "a\nb", "synthetic"])
    await assert.rejects(attempt(term), { code: "invalid" });
  for (let i = 0; i < 6; i++) {
    await assert.rejects(attempt(), (error) => {
      assert.ok(error instanceof ModelFailure);
      assert.equal(error.usage.inputTokens, 10);
      assert.equal(error.usage.toolCalls, 0);
      assert.doesNotMatch(JSON.stringify(error), /unverified|synthetic/);
      return true;
    });
  }
});
