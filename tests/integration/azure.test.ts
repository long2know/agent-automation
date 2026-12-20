import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { providers } from "../../server/providers/index.js";
import type {
  Agent,
  ChatResponse,
  Connection,
  Dashboard,
  Execution,
  ModelInfo,
  Page,
  Session,
} from "../../shared/index.js";
import { azure, providerKey, runNext, setup } from "./harness.js";

const managed = {
  AZURE_USERS: "authentik:alice",
  AZURE_OPENAI_ENDPOINT: "https://operator.openai.azure.com",
  AZURE_OPENAI_API_KEY: providerKey,
  AZURE_OPENAI_API_MODE: "responses",
  AZURE_OPENAI_DEPLOYMENT: "small,reporter",
  AZURE_OPENAI_DEFAULT_MODELS: "chat:reporter,memory:small",
};

test("a managed Azure connection is private, read-only and reauthorized before background use", async (t) => {
  const { alice, admin, app, bob, restart } = await setup(t, undefined, {
    ...managed,
    AZURE_CREDIT_VIEWER: "authentik:alice",
    AZURE_CREDIT_MONTHLY_USD: "100",
    AZURE_CREDIT_SUBSCRIPTION_ID: "10000000-0000-4000-a000-000000000001",
    AZURE_CREDIT_TENANT_ID: "20000000-0000-4000-a000-000000000002",
    AZURE_CREDIT_CLIENT_ID: "30000000-0000-4000-a000-000000000003",
    AZURE_CREDIT_CLIENT_SECRET: "synthetic-billing-credential",
  });
  const session = await alice.get<Session>("/session");
  const { items } = await alice.get<Page<Connection>>("/connections?kind=azure");
  assert.equal(items.length, 1);
  const [provider] = items;
  assert.equal(provider.managed, true);
  assert.equal(provider.visibility, "private");
  assert.deepEqual(session.azureDefault, { providerId: provider.id, model: "reporter" });
  assert.equal(provider.config.memoryModel, "small");
  assert.equal(session.canViewAzureCredit, true);
  assert.equal((await admin.get<Session>("/session")).canViewAzureCredit, false);
  await admin.expect(404, "GET", "/azure/credit");
  const path = `/connections/${provider.id}`;
  await admin.expect(404, "GET", path);
  await bob.expect(404, "GET", path);
  await bob.expect(403, "POST", "/connections", {
    kind: "webhook",
    name: "Not approved",
    config: { endpoint: managed.AZURE_OPENAI_ENDPOINT },
  });
  await alice.expect(403, "PUT", path, azure);
  await alice.expect(403, "DELETE", path);
  await alice.expect(403, "POST", `${path}/disconnect`);
  const saved = await app.db.query("SELECT * FROM connections WHERE managed");
  assert.equal((await app.db.query("SELECT 1 FROM credentials")).rowCount, 0);
  assert.doesNotMatch(
    JSON.stringify([session, items, saved.rows]),
    /synthetic-(model-key|billing-credential)/,
  );
  const fresh = await restart();
  assert.deepEqual((await fresh.alice.get<Session>("/session")).azureDefault, session.azureDefault);
  const resolved = await fresh.app.connections.get(session.user.id, provider.id);
  assert.equal(resolved.credentials.apiKey, providerKey);
  assert.equal(resolved.accessRevision, 1);
  assert.ok(fresh.app.config.azure);
  fresh.app.config.azure.users = ["authentik:bob"];
  await assert.rejects(fresh.app.connections.get(session.user.id, provider.id), { status: 403 });
  assert.equal((await fresh.alice.get<Session>("/session")).azureDefault, undefined);
  await fresh.alice.expect(404, "GET", path);
});

test("a granted Web IQ chat charges the hosted search separately and sends only its query to the search tool", async (t) => {
  const requests: string[] = [];
  const query = "Example forecast";
  const env = await setup(
    t,
    async (url, init) => {
      assert.equal(String(url), `${managed.AZURE_OPENAI_ENDPOINT}/openai/v1/responses`);
      assert.equal(new Headers(init?.headers).get("api-key"), providerKey);
      const body = z
        .object({
          model: z.literal("reporter"),
          store: z.literal(false),
          input: z.unknown(),
          tools: z.array(z.object({ type: z.string(), name: z.string().optional() })).optional(),
        })
        .parse(JSON.parse(String(init?.body)));
      const tool = body.tools?.[0];
      requests.push(tool?.type ?? "answer");
      const message = (text: string) => ({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      });
      let output: unknown[];
      if (tool?.type === "function") {
        assert.equal(body.tools?.length, 1);
        output = [
          {
            type: "function_call",
            name: tool.name,
            call_id: "search1",
            arguments: JSON.stringify({ query }),
          },
        ];
      } else if (tool?.type === "web_search") {
        assert.equal(body.input, query);
        assert.doesNotMatch(String(init?.body), /private context/);
        output = [
          {
            type: "web_search_call",
            status: "completed",
            action: { type: "search", sources: [{ url: "https://weather.example.test/" }] },
          },
          message("Sunny"),
        ];
      } else {
        assert.match(JSON.stringify(body.input), /weather.example.test/);
        output = [message("Sunny today.")];
      }
      const response = { status: "completed", output, usage: { input_tokens: 10, output_tokens: 4 } };
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
    managed,
  );
  env.app.providers = providers;
  const providerId = (await env.alice.get<Session>("/session")).azureDefault?.providerId;
  assert.ok(providerId);
  const agent = await env.alice.create<Agent>("/agents", {
    name: "Weather",
    instructions: "Use public forecasts.",
    tools: [{ name: "search.azure", connectionId: providerId, mode: "allow" }],
  });
  const { executionId } = await env.alice.post<ChatResponse>(
    "/chat",
    { agentId: agent.id, prompt: "Forecast? (private context)", webSearch: "azure" },
    202,
  );
  await runNext(env.app);
  const done = await env.alice.execution(executionId);
  assert.equal(done.status, "succeeded", done.error ?? undefined);
  assert.deepEqual(requests, ["function", "web_search", "answer"]);
  assert.equal(done.usage.length, 3);
  assert.equal(
    done.usage.reduce((sum, item) => sum + item.toolCalls, 0),
    1,
  );
  assert.match(JSON.stringify(done.steps), /weather.example.test/);
});

test("the shared Brave cap survives a restart and does not silently use another provider", async (t) => {
  let sent = 0;
  const env = await setup(
    t,
    async (url) => {
      assert.equal(new URL(String(url)).hostname, "api.search.brave.com");
      sent++;
      return Response.json({ web: { results: [{ title: "Example", url: "https://example.test/" }] } });
    },
    { BRAVE_API_KEY: "synthetic-brave-key", BRAVE_MONTHLY_LIMIT: "1", SEARCH_ENDPOINT: "http://search:8080" },
  );
  const tool = { name: "search.brave", input: { query: "public example" } };
  const first = await env.alice.post<Execution>("/tools/run", tool, 202);
  await runNext(env.app);
  const done = await env.alice.execution(first.id);
  assert.equal(done.status, "succeeded", done.error ?? undefined);
  const fresh = await env.restart();
  const second = await fresh.bob.post<Execution>("/tools/run", tool, 202);
  await runNext(fresh.app);
  const limited = await fresh.bob.execution(second.id);
  assert.equal(limited.status, "failed");
  assert.match(limited.error ?? "", /monthly Brave/);
  assert.equal(sent, 1);
});

test("malformed paid tool proposals remain charged across worker retries", async (t) => {
  let requests = 0;
  const env = await setup(t, async (_url, init) => {
    requests++;
    const { tools } = z
      .object({ tools: z.array(z.object({ function: z.object({ name: z.string() }) })) })
      .parse(JSON.parse(String(init?.body)));
    const chunk = {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "bad",
                type: "function",
                function: { name: tools[0].function.name, arguments: "{" },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 2000, completion_tokens: 48 },
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  env.app.providers = providers;
  const provider = await env.alice.create<Connection>("/connections", azure);
  const agent = await env.alice.create<Agent>("/agents", {
    name: "Budget",
    instructions: "Use echo.",
    model: { providerId: provider.id, model: "standard" },
    maxTokens: 2048,
    tools: [{ name: "example.echo", mode: "read" }],
  });
  const { executionId } = await env.alice.post<ChatResponse>(
    "/chat",
    { agentId: agent.id, prompt: "Echo this." },
    202,
  );
  await runNext(env.app);
  assert.equal((await env.alice.execution(executionId)).status, "queued");
  await env.app.db.query("UPDATE executions SET available_at=now() WHERE id=$1", [executionId]);
  await runNext(env.app);
  const failed = await env.alice.execution(executionId);
  assert.equal(failed.status, "failed");
  assert.equal(requests, 1);
  assert.equal(failed.usage.length, 1);
  assert.equal(failed.usage[0].inputTokens, 2000);
  assert.equal(failed.usage[0].outputTokens, 48);
});

test("Azure stream and tool handoff complete a chat through the real adapter, registry and worker", async (t) => {
  const prompt = z.object({
    model: z.string(),
    tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
    messages: z.array(z.object({ role: z.string(), content: z.string().nullable() })),
  });
  const sent: z.infer<typeof prompt>[] = [];
  const env = await setup(t, async (target, options) => {
    const headers = new Headers(options?.headers);
    if (headers.get("api-key") !== providerKey) return new Response(null, { status: 401 });
    const url = String(target);
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "base-model" }] });
    if (!url.endsWith("/chat/completions")) return new Response(null, { status: 404 });
    const input = prompt.parse(JSON.parse(String(options?.body)));
    sent.push(input);
    const turn =
      sent.length === 1
        ? {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "first",
                  type: "function",
                  function: { name: input.tools[0].function.name, arguments: '{"text":"Example result"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          }
        : { delta: { content: "Done." }, finish_reason: "stop" };
    const usage = sent.length === 1 ? { prompt_tokens: 30, completion_tokens: 10 } : undefined;
    return new Response(`data: ${JSON.stringify({ choices: [turn], usage })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  env.app.providers = providers;
  const connection = await env.alice.create<Connection>("/connections", azure);
  const models = await env.alice.get<ModelInfo[]>(`/connections/${connection.id}/models`);
  assert.deepEqual(
    models.map((model) => model.id),
    ["standard", "compact"],
  );
  const agent = await env.alice.create<Agent>("/agents", {
    name: "Tool user",
    instructions: "Use the echo operation.",
    model: { providerId: connection.id, model: "standard" },
    tools: [{ name: "example.echo", mode: "read" }],
  });
  const chat = await env.alice.post<ChatResponse>(
    "/chat",
    { agentId: agent.id, prompt: "Echo an example." },
    202,
  );
  await runNext(env.app);
  const result = await env.alice.execution(chat.executionId);
  assert.equal(result.status, "succeeded", result.error ?? "Azure chat");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].messages.at(-1)?.role, "tool");
  assert.ok(sent[1].messages.at(-1)?.content?.includes("Example result"));
  assert.ok(!JSON.stringify([sent, result]).includes(providerKey));
  assert.equal(result.usage.length, 2);
  assert.equal(result.usage[0].toolCalls, 1);
  const dashboard = await env.alice.get<Dashboard>("/dashboard");
  assert.equal(dashboard.tokens, null);
  assert.equal(dashboard.usage[0].tokens, null);
  assert.equal(dashboard.usage[0].calls, 2);
});
