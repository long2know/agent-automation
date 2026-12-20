import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { providers } from "../../server/providers/index.js";
import type { Agent, ChatResponse, Connection, Dashboard, ModelInfo } from "../../shared/index.js";
import { azure, providerKey, runNext, setup } from "./harness.js";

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
