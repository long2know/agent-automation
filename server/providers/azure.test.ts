import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ClientSecretCredential } from "@azure/identity";
import Fastify from "fastify";
import { settingsSchema, type ToolDefinition } from "../../shared/index.js";
import type { App, ModelRequest, ResolvedConnection } from "../core.js";
import { AppError, ModelFailure } from "../errors.js";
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
