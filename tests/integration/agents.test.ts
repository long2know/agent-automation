import assert from "node:assert/strict";
import { test } from "node:test";
import type { App, ModelCall, ModelRequest } from "../../server/core.js";
import { cleanup } from "../../server/worker.js";
import type {
  Agent,
  Approval,
  Automation,
  ChatResponse,
  Connection,
  Conversation,
  Execution,
  ExecutionEvent,
  Memory,
  Message,
  Notification,
  Page,
  Session,
  Skill,
} from "../../shared/index.js";
import { azure, providerKey, runNext, setup } from "./harness.js";

type Turn = { deltas?: string[]; calls?: ModelCall[] };

function mockModel(app: App, ...turns: Turn[]) {
  const requests: Pick<ModelRequest, "model" | "messages" | "tools" | "outputSchema">[] = [];
  app.providers.generate = async (_app, { model, messages, tools, outputSchema, connection, delta }) => {
    requests.push(structuredClone({ model, messages, tools, outputSchema }));
    const turn = turns.shift();
    assert.ok(turn, "Unexpected model call");
    const { deltas = [], calls = [] } = turn;
    for (const text of deltas) await delta(text);
    return {
      text: deltas.join(""),
      calls,
      usage: {
        providerId: connection.id,
        model,
        inputTokens: 42,
        outputTokens: 7,
        toolCalls: calls.length,
        durationMs: 10,
      },
    };
  };
  return requests;
}

test("retention preserves an active job session until a pending action finishes", async (t) => {
  const { app, alice, admin } = await setup(t);
  await admin.put("/admin/settings", { conversationDays: 1 });
  const provider = await alice.create<Connection>("/connections", azure);
  const agent = await alice.create<Agent>("/agents", {
    name: "Reporter",
    instructions: "Use echo",
    model: { providerId: provider.id, model: "standard" },
    tools: [{ name: "example.echo", mode: "ask" }],
  });
  mockModel(app, { calls: [{ id: "first", name: "example.echo", input: { text: "Hi" } }] });
  const job = await alice.create<Automation>("/automations", {
    name: "Review",
    type: "agent",
    steps: [{ id: "review", kind: "agent", session: "job", agentId: agent.id, prompt: "Review." }],
  });
  const run = await alice.run(job.id);
  await runNext(app);
  assert.equal((await alice.execution(run.id)).status, "approval");
  await app.db.query("UPDATE conversations SET updated_at=$1", [new Date(Date.now() - 2 * 86400000)]);
  const sessions = async () => (await alice.get<Page<Conversation>>("/conversations")).total;
  await cleanup(app);
  assert.equal(await sessions(), 1);
  await app.scheduler.cancel(app, job.ownerId, run.id);
  await cleanup(app);
  assert.equal(await sessions(), 0);
});

test("chat uses versioned instructions, scoped memory, model overrides and persisted streaming history", async (t) => {
  const { app, alice, bob } = await setup(t);
  const requests = mockModel(app, { deltas: ["Two ", "rides."] }, { deltas: ["Both indoors."] });
  const provider = await alice.create<Connection>("/connections", azure);
  const compact = { providerId: provider.id, model: "compact" };
  await alice.put("/settings", { model: compact });
  const skill = await alice.create<Skill>("/skills", {
    name: "Reports",
    instructions: "Use short sentences.",
  });
  const profile = {
    name: "Reporter",
    instructions: "Answer questions.",
    skillIds: [skill.id],
    model: { providerId: provider.id, model: "standard" },
    memory: true,
  };
  const agent = await alice.create<Agent>("/agents", profile);
  await alice.put(`/agents/${agent.id}`, { ...profile, instructions: "Count rides." }, agent.version);
  const versions = await alice.get<Page<Agent>>(`/agents/${agent.id}/versions`);
  assert.deepEqual(
    versions.items.map((entry) => entry.instructions),
    ["Count rides.", profile.instructions],
  );
  const memory = await alice.create<Memory>("/memory", { agentId: agent.id, text: "Prefer kilometers." });
  await bob.create("/memory", { text: "Private Bob preference" });
  await bob.expect(404, "GET", `/memory/${memory.id}`);
  await bob.expect(404, "GET", `/agents/${agent.id}`);
  const input = { agentId: agent.id, prompt: "How many rides?" };
  await bob.expect(404, "POST", "/chat", input);
  const first = await alice.post<ChatResponse>("/chat", input, 202);
  const conversation = `/conversations/${first.conversationId}`;
  const followUp = {
    agentId: agent.id,
    conversationId: first.conversationId,
    prompt: "Where?",
    model: compact,
  };
  await alice.expect(409, "POST", "/chat", followUp);
  await alice.expect(409, "DELETE", conversation);
  await bob.expect(404, "GET", `${conversation}/messages`);
  await bob.expect(404, "DELETE", conversation);
  assert.ok(await runNext(app));
  const result = await alice.execution(first.executionId);
  assert.equal(result.status, "succeeded", result.error ?? undefined);
  assert.deepEqual(requests[0].tools, []);
  assert.equal(result.usage[0].providerId, provider.id);
  assert.equal(result.usage[0].inputTokens, 42);
  const events = await alice.get<ExecutionEvent[]>(`/executions/${first.executionId}/events`);
  const deltas = events.filter((event) => event.type === "delta");
  assert.equal(deltas.map((event) => event.message).join(""), "Two rides.");
  const stream = await alice.expect(200, "GET", `/executions/${first.executionId}/stream`);
  assert.match(stream.body, /event: end/);
  assert.ok(stream.body.includes(`id: ${deltas[0].id}\n`));

  const second = await alice.post<ChatResponse>("/chat", followUp, 202);
  assert.equal(second.conversationId, first.conversationId);
  assert.ok(await runNext(app));
  assert.deepEqual(
    requests.map((request) => request.model),
    ["standard", "compact"],
  );
  const context = requests[0].messages.map((message) => message.content).join("\n");
  assert.ok(context.includes("Count rides.") && context.includes(skill.instructions));
  assert.ok(context.includes(memory.text));
  assert.ok(
    requests[1].messages.some((message) => message.role === "assistant" && message.content === "Two rides."),
  );
  const messages = await alice.get<Page<Message>>(`${conversation}/messages`);
  assert.deepEqual(messages.items.map((message) => message.content).reverse(), [
    input.prompt,
    "Two rides.",
    followUp.prompt,
    "Both indoors.",
  ]);
  const visible = JSON.stringify([requests, result, events, stream.body, messages]);
  assert.equal(visible.includes(providerKey), false);
  assert.equal(visible.includes("Private Bob preference"), false);
  await alice.expect(204, "DELETE", conversation);
  await alice.expect(404, "GET", `${conversation}/messages`);
});

test("stale configuration cannot re-enable an agent or restore removed grants", async (t) => {
  const { alice } = await setup(t);
  const profile = {
    name: "Reporter",
    instructions: "Review",
    tools: [{ name: "notifications.send", mode: "allow" }],
  };
  const created = await alice.create<Agent>("/agents", profile);
  const path = `/agents/${created.id}`;
  await alice.expect(428, "PUT", path, profile);
  const changed = await alice.put<Agent>(path, { ...profile, enabled: false, tools: [] }, created.version);
  await alice.expect(412, "PUT", path, { ...profile, name: "Stale change" }, created.version);
  assert.deepEqual(await alice.get(path), changed);
  assert.equal(changed.enabled, false);
  assert.deepEqual(changed.tools, []);
});

test("chat follows its explicit model until cleared; a model override does not inherit reasoning effort", async (t) => {
  const { app, alice } = await setup(t);
  const provider = await alice.create<Connection>("/connections", azure);
  const second = await alice.create<Connection>("/connections", { ...azure, name: "Other" });
  const original = { providerId: provider.id, model: "standard" };
  const alternate = { providerId: second.id, model: "compact" };
  const agent = await alice.create<Agent>("/agents", {
    name: "Private",
    instructions: "Test",
    model: original,
    reasoning: "high",
  });
  const received: object[] = [];
  app.providers.generate = async (_app, { connection, model, reasoning }) => {
    received.push({ providerId: connection.id, model, reasoning });
    return {
      text: "Done.",
      calls: [],
      usage: { model, providerId: connection.id, toolCalls: 0, durationMs: 1 },
    };
  };
  async function send(options: object) {
    const turn = await alice.post<ChatResponse>(
      "/chat",
      { agentId: agent.id, prompt: "Test.", ...options },
      202,
    );
    await runNext(app);
    assert.equal((await alice.execution(turn.executionId)).status, "succeeded");
    return turn.conversationId;
  }
  const conversationId = await send({ model: alternate });
  const conversations = await alice.get<Page<Conversation>>("/conversations");
  assert.deepEqual(conversations.items[0].model, alternate);
  await send({ conversationId });
  await send({ conversationId, model: null, reasoning: null });
  assert.deepEqual(received, [
    { ...alternate, reasoning: undefined },
    { ...alternate, reasoning: undefined },
    { ...original, reasoning: "high" },
  ]);
});

test("two workflow steps can use the same agent session and see the prior turn", async (t) => {
  const { app, alice } = await setup(t);
  const provider = await alice.create<Connection>("/connections", azure);
  const agent = await alice.create<Agent>("/agents", {
    name: "Guided",
    instructions: "Test",
    model: { providerId: provider.id, model: "standard" },
  });
  const requests = mockModel(app, { deltas: ["First result"] }, { deltas: ["Second result"] });
  const job = await alice.create<Automation>("/automations", {
    name: "Continue",
    type: "workflow",
    steps: ["first", "second"].map((id) => ({
      kind: "agent",
      agentId: agent.id,
      id,
      session: "agent",
      prompt: `Run ${id}`,
    })),
  });
  const run = await alice.run(job.id);
  await runNext(app);
  const result = await alice.execution(run.id);
  assert.equal(result.status, "succeeded", result.error ?? "shared session");
  assert.ok(requests[1].messages.some((m) => m.role === "assistant" && m.content === "First result"));
  const sessions = await alice.get<Page<Conversation>>("/conversations");
  assert.equal(sessions.total, 1);
  assert.equal((await alice.get<Page<Message>>(`/conversations/${sessions.items[0].id}/messages`)).total, 4);
});

test("chat denies ungranted or over-budget proposals and resumes an approved tool without regenerating it", async (t) => {
  const { app, alice } = await setup(t);
  const echo = { id: "echo-1", name: "example.echo", input: { text: "Two rides." } };
  const send = { id: "send-1", name: "notifications.send", input: { message: "Not allowed" } };
  const requests = mockModel(
    app,
    { calls: [send] },
    { calls: [echo, { ...echo, id: "echo-2" }] },
    { calls: [echo] },
    { deltas: ["Done."] },
  );
  const provider = await alice.create<Connection>("/connections", azure);
  const agent = await alice.create<Agent>("/agents", {
    name: "Limited reporter",
    instructions: "Check the report.",
    model: { providerId: provider.id, model: "standard" },
    maxToolCalls: 1,
    tools: [
      { name: echo.name, mode: "ask" },
      { name: send.name, mode: "read" },
    ],
  });
  async function start() {
    const chat = await alice.post<ChatResponse>("/chat", { agentId: agent.id, prompt: "Review" }, 202);
    assert.ok(await runNext(app));
    return alice.execution(chat.executionId);
  }
  for (const count of [1, 2]) {
    const denied = await start();
    assert.equal(denied.status, "failed");
    assert.equal(denied.usage[0].toolCalls, count);
    assert.ok(!denied.steps.some((step) => step.key.startsWith("tool:")));
  }
  assert.equal((await alice.get<Page<Notification>>("/notifications")).total, 0);
  const paused = await start();
  assert.equal(paused.status, "approval", paused.error ?? undefined);
  assert.deepEqual(
    requests[2].tools.map((tool) => tool.name),
    [echo.name],
  );
  const pending = await alice.get<Page<Approval>>(`/approvals?executionId=${paused.id}`);
  assert.deepEqual(pending.items[0].details.input, echo.input);
  await alice.post(`/approvals/${pending.items[0].id}`, { approve: true });
  assert.ok(await runNext(app));
  const done = await alice.execution(paused.id);
  assert.equal(done.status, "succeeded", done.error ?? undefined);
  assert.equal(done.usage.length, 2);
  assert.equal(requests.length, 4);
  const response = requests[3].messages.find((message) => message.role === "tool");
  assert.ok(response && response.callId === echo.id);
  assert.deepEqual(JSON.parse(response.content), echo.input);
  assert.ok(done.steps.some((step) => step.key.endsWith(`:${echo.name}`)));
});

test("a one-time hybrid job passes data to a fresh session and notifies only for validated output", async (t) => {
  const { app, alice } = await setup(t);
  const requests = mockModel(
    app,
    { deltas: ['{"summary":"Three activities."}'] },
    { deltas: ['{"summary":3}'] },
  );
  const provider = await alice.create<Connection>("/connections", azure);
  const outputSchema = {
    type: "object",
    required: ["summary"],
    properties: { summary: { type: "string" } },
    additionalProperties: false,
  };
  const agent = await alice.create<Agent>("/agents", {
    name: "Reviewer",
    instructions: "Summarize counts.",
    model: { providerId: provider.id, model: "standard" },
    outputSchema,
  });
  const job = await alice.create<Automation>("/automations", {
    name: "Review",
    type: "workflow",
    trigger: { type: "once", at: new Date(Date.now() - 60_000).toISOString(), missed: "once" },
    steps: [
      { id: "tally", kind: "transform", value: { count: 3 } },
      { id: "review", kind: "agent", agentId: agent.id, prompt: "Summarize {{tally.count}} records." },
      { id: "report", kind: "notify", message: "{{review.summary}}" },
    ],
    notification: { policy: "never" },
    retryLimit: 0,
  });
  await app.scheduler.tick(app);
  assert.ok(await runNext(app));
  await app.scheduler.tick(app);
  const history = await alice.get<Page<Execution>>(`/executions?automationId=${job.id}`);
  assert.equal(history.total, 1);
  assert.equal(history.items[0].status, "succeeded", history.items[0].error ?? undefined);
  assert.deepEqual(requests[0].outputSchema, outputSchema);
  assert.ok(requests[0].messages.some((message) => message.content.includes("Summarize 3 records.")));
  assert.equal((await alice.get<Page<Conversation>>("/conversations")).total, 0);
  const invalid = await alice.run(job.id);
  assert.ok(await runNext(app));
  assert.equal((await alice.execution(invalid.id)).status, "failed");
  const inbox = await alice.get<Page<Notification>>("/notifications");
  assert.deepEqual(
    inbox.items.map((entry) => entry.message),
    ["Three activities."],
  );
});

test("a worker rechecks provider grants before sending a queued conversation", async (t) => {
  const { app, admin, alice } = await setup(t);
  const requests = mockModel(app);
  const { user } = await alice.get<Session>("/session");
  const input = { ...azure, visibility: "shared", grants: [user.id] };
  const provider = await admin.create<Connection>("/connections", input);
  const agent = await alice.create<Agent>("/agents", {
    name: "Reporter",
    instructions: "Answer questions.",
    model: { providerId: provider.id, model: "standard" },
  });
  const chat = await alice.post<ChatResponse>("/chat", { agentId: agent.id, prompt: "Question" }, 202);
  await admin.put(`/connections/${provider.id}`, { ...input, grants: [], credentials: undefined });
  assert.ok(await runNext(app));
  assert.equal((await alice.execution(chat.executionId)).status, "failed");
  assert.equal(requests.length, 0);
});
