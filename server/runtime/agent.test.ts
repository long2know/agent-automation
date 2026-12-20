import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  type AgentInput,
  type AgentStep,
  agentSchema,
  automationSchema,
  type Fields,
  type ToolDefinition,
  type ToolGrant,
} from "../../shared/index.js";
import type { App, ModelCall, ModelRequest, ModelResponse, ResolvedConnection, RunContext } from "../core.js";
import { pool } from "../db.js";
import { AppError, forbidden, ModelFailure, Suspension } from "../errors.js";
import { migrate } from "../migrate.js";
import { compact } from "./budget.js";
import { runAgent } from "./index.js";

const ownerId = randomUUID();
const agentId = randomUUID();
const providerId = randomUUID();
const connectionId = randomUUID();
const skillId = randomUUID();
const userModel = { providerId, model: "user" };
const echo: ToolDefinition = {
  name: "example.echo",
  description: "Return a message",
  effect: "read",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  outputSchema: {},
};
const allowed: ToolGrant = { name: echo.name, mode: "read" };
const call = (text: string): ModelCall => ({ id: text, name: echo.name, input: { text } });
const delegateCall = (agentId: string, prompt = "Task"): ModelCall => ({
  id: "delegate",
  name: "agent.delegate",
  input: { agentId, prompt },
});
const searchGrants: ToolGrant[] = [
  { name: "search.azure", connectionId: providerId, mode: "allow" },
  { name: "search.searxng", mode: "allow" },
  { name: "search.brave", mode: "allow" },
];
const searches: ToolDefinition[] = searchGrants.map(({ name, connectionId }) => ({
  name,
  connectionId,
  description: "Search public information",
  effect: "communicate",
  inputSchema: { type: "object" },
  outputSchema: {},
}));
const searchCall = (name: string, id = "search"): ModelCall => ({
  id,
  name,
  input: { query: "public news" },
});

function answer(request: ModelRequest, text: string, calls: ModelCall[] = []): ModelResponse {
  return {
    text,
    calls,
    usage: {
      providerId: request.connection.id,
      model: request.model,
      durationMs: 25,
      toolCalls: calls.length,
      inputTokens: 75,
      outputTokens: 15,
      cachedTokens: 10,
      limits: undefined,
    },
  };
}

function fixture(config: Partial<AgentInput> = {}) {
  const step: AgentStep = { id: "review", kind: "agent", agentId, prompt: "Hello", session: "fresh" };
  const agent = {
    id: agentId,
    version: 2,
    config: agentSchema.parse({ name: "Assistant", instructions: "Be precise.", ...config }),
  };
  const agents = new Map<string, typeof agent>([[agentId, agent]]);
  const settings: Fields = { model: userModel };
  const platform: Fields = {};
  const skills: Fields[] = [];
  const usage: unknown[][] = [];
  const interrupted = { usage: false };
  const memory: unknown[][] = [];
  const events: { type: string; message: string; data: unknown }[] = [];
  const requests: ModelRequest[] = [];
  const saved = new Map<string, unknown>();
  const signal = new AbortController();
  const runId = randomUUID();
  const connection: ResolvedConnection = {
    ownerId,
    id: providerId,
    kind: "azure",
    name: "Provider",
    credentials: { apiKey: "synthetic-model-credential" },
    status: "connected",
    visibility: "private",
    config: {},
    grants: [],
    revision: 1,
    accessRevision: 1,
    lastSuccess: null,
    createdAt: "",
    updatedAt: "",
  };
  const app = {
    config: {},
    db: {
      async query(sql: string, args: unknown[]) {
        assert.equal(args[0], ownerId);
        if (sql.includes("JOIN users")) {
          const row = agents.get(String(args[1]));
          return { rows: row ? [{ ...row, settings, platform }] : [] };
        }
        if (sql.includes("FROM skills")) return { rows: skills };
        if (sql.includes("FROM memory")) {
          memory.push(args);
          return { rows: [{ text: "Prefer short replies." }] };
        }
        if (sql.includes("FROM agents") && sql.includes("EXISTS")) {
          const ids = args[1];
          assert.ok(Array.isArray(ids));
          return { rows: [...agents.values()].filter((row) => ids.includes(row.id)) };
        }
        if (sql.includes("FROM agents")) {
          const ids = args[1];
          assert.ok(Array.isArray(ids));
          return {
            rows: [...agents.values()]
              .filter((item) => ids.includes(item.id) && item.config.enabled)
              .map((item) => ({ id: item.id, name: item.config.name })),
          };
        }
        if (sql.includes("INTO usage_records")) {
          if (interrupted.usage) throw new AppError(503, "database_unavailable", "Retry");
          usage.push(args);
          return { rowCount: 1 };
        }
        assert.fail(`Unexpected query: ${sql}`);
      },
    },
    connections: {
      async get(actor: string, id: string) {
        assert.equal(actor, ownerId);
        return { ...connection, id };
      },
    },
    providers: {
      async generate(_app: App, request: ModelRequest) {
        requests.push(request);
        return answer(request, "Hi");
      },
    },
    tools: {
      async discover(_app: App, actor: string, grants?: ToolGrant[]) {
        assert.equal(actor, ownerId);
        assert.ok(grants);
        return [echo];
      },
      async invoke() {
        assert.fail("Unexpected tool call");
      },
    },
  } as unknown as App;
  const ctx: RunContext = {
    app,
    run: {
      ownerId,
      id: runId,
      name: "Test",
      spec: automationSchema.parse({ name: "Test", type: "agent", steps: [step] }),
      source: "manual",
      status: "running",
      automationId: randomUUID(),
      conversationId: null,
      leaseToken: randomUUID(),
      dryRun: false,
      attempt: 1,
      ancestry: [],
      error: null,
      result: null,
      startedAt: null,
      finishedAt: null,
      createdAt: "",
      updatedAt: "",
    },
    key: step.id,
    signal: signal.signal,
    async event(type, message, data) {
      events.push({ type, message, data });
    },
    async load(key) {
      return structuredClone(saved.get(key));
    },
    async save(key, value) {
      saved.set(key, structuredClone(value));
    },
    async approve() {
      assert.fail("Unexpected approval");
    },
  };
  return {
    ctx,
    app,
    step,
    agent,
    agents,
    skills,
    settings,
    platform,
    connection,
    usage,
    interrupted,
    memory,
    events,
    requests,
    saved,
    signal,
  };
}

test("a minimal agent accepts absent optional fields, streams visible text and persists unknown metrics as null", async () => {
  const { ctx, app, step, events, usage, saved } = fixture();
  app.providers.generate = async (_, request) => {
    assert.equal(request.model, userModel.model);
    assert.deepEqual(request.tools, []);
    assert.doesNotMatch(JSON.stringify(request.messages), /synthetic-model-credential/);
    await request.delta("Hello");
    const reply = answer(request, "Hello");
    reply.usage.inputTokens = undefined;
    reply.usage.outputTokens = undefined;
    reply.usage.cachedTokens = undefined;
    return reply;
  };
  assert.equal(await runAgent(ctx, step), "Hello");
  assert.equal(await runAgent(ctx, step), "Hello");
  assert.deepEqual(
    events.filter(({ type }) => type === "delta").map(({ message }) => message),
    ["Hello"],
  );
  assert.equal(usage.length, 1);
  assert.deepEqual(usage[0].slice(3), [providerId, "user", null, null, null, null, null, 0, 25]);
  assert.doesNotMatch(JSON.stringify([...saved, ...events]), /synthetic-model-credential/);
});

test("job and agent choices win over defaults; a system default must still be an accessible system provider", async () => {
  const f = fixture({ model: { providerId, model: "agent" }, reasoning: "low" });
  f.step.model = { providerId, model: "job" };
  f.step.reasoning = "high";
  await runAgent(f.ctx, f.step);
  assert.equal(f.requests[0].model, "job");
  assert.equal(f.requests[0].reasoning, "high");
  const agent = fixture({ model: { providerId, model: "agent" }, reasoning: "low" });
  await runAgent(agent.ctx, agent.step);
  assert.equal(agent.requests[0].model, "agent");
  assert.equal(agent.requests[0].reasoning, "low");
  const override = fixture({ model: { providerId, model: "agent" }, reasoning: "high" });
  override.step.model = { providerId, model: "job" };
  await runAgent(override.ctx, override.step);
  assert.equal(override.requests[0].reasoning, undefined);
  const system = fixture();
  delete system.settings.model;
  system.platform.model = { providerId, model: "system" };
  await assert.rejects(runAgent(system.ctx, system.step), { code: "forbidden" });
  assert.equal(system.requests.length, 0);
  system.connection.visibility = "system";
  await runAgent(system.ctx, system.step);
  assert.equal(system.requests[0].model, "system");
});

test("a managed Azure default is private to the authorized owner and never overrides a configured model", async () => {
  const f = fixture();
  f.app.config.azure = {
    config: { endpoint: "https://azure.example.test", defaultModel: "configured", memoryModel: "memory" },
    apiKey: "synthetic-only",
    users: ["owner"],
  };
  const managed = { ...f.connection, managed: true, config: { defaultModel: "authorized" } };
  const visible: ResolvedConnection[] = [
    { ...managed, id: randomUUID(), ownerId: randomUUID() },
    { ...managed, id: randomUUID(), managed: false },
  ];
  f.app.connections.list = async (actor, kind) => {
    assert.equal(actor, ownerId);
    assert.equal(kind, "azure");
    return visible;
  };
  delete f.settings.model;
  await assert.rejects(runAgent(f.ctx, f.step), /Select an AI provider/);
  assert.equal(f.requests.length, 0);
  visible.push(managed);
  await runAgent(f.ctx, f.step);
  assert.equal(f.requests[0].model, "authorized");
  assert.equal(f.requests[0].connection.id, managed.id);
  f.connection.visibility = "system";
  f.platform.model = { providerId, model: "platform" };
  await runAgent({ ...f.ctx, key: "next" }, f.step);
  assert.equal(f.requests[1].model, "platform");
});

test("prompt search selection only narrows explicit communication grants, independent of catalog order", async () => {
  for (const [selection, grants, expected] of [
    [undefined, searchGrants, "search.brave"],
    [undefined, searchGrants.slice(0, 2), "search.searxng"],
    [undefined, searchGrants.slice(0, 1), "search.azure"],
    ["searxng", searchGrants, "search.searxng"],
    ["azure", searchGrants, "search.azure"],
    ["off", searchGrants, undefined],
    ["brave", searchGrants.slice(0, 2), undefined],
    ["brave", [{ name: "search.brave", mode: "read" }], undefined],
    ["brave", [{ name: "search.brave", mode: "deny" }], undefined],
    ["brave", [searchGrants[2], { name: "search.brave", mode: "deny" }], undefined],
  ] as const) {
    const f = fixture({ tools: [...grants] });
    f.step.webSearch = selection;
    f.app.tools.discover = async () => searches;
    await runAgent(f.ctx, f.step);
    assert.deepEqual(
      f.requests[0].tools.map((t) => t.name),
      expected ? [expected] : [],
    );
  }
  const f = fixture({ tools: searchGrants });
  f.step.webSearch = "azure";
  f.step.model = { providerId: randomUUID(), model: "other" };
  f.app.tools.discover = async () => searches;
  f.app.providers.generate = async (_, request) => {
    assert.deepEqual(request.tools, []);
    return answer(request, "", [searchCall("search.azure")]);
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "forbidden" });
});

test("a skill requiring Web IQ cannot start on an incompatible primary or fallback model", async () => {
  for (const primary of ["chat", "compatible"]) {
    const f = fixture({
      skillIds: [skillId],
      tools: [searchGrants[0]],
      model: { providerId, model: primary },
      fallback: { providerId, model: "chat" },
    });
    f.skills.push({
      id: skillId,
      version: 1,
      config: { name: "Forecast", instructions: "Look up public data.", tools: ["search.azure"] },
    });
    f.app.tools.discover = async () => [{ ...searches[0], supportedModels: ["compatible"] }];
    const attempted: string[] = [];
    f.app.providers.generate = async (_, request) => {
      attempted.push(request.model);
      throw new AppError(503, "unavailable", "Try later");
    };
    await assert.rejects(runAgent(f.ctx, f.step), /not granted/);
    assert.deepEqual(attempted, primary === "chat" ? [] : ["compatible"]);
  }
});

test("the next turn keeps the consumed search schema for history only", async () => {
  const f = fixture({ tools: [searchGrants[2], allowed] });
  f.app.tools.discover = async () => [...searches, echo];
  f.app.tools.invoke = async () => ({ results: [] });
  f.app.providers.generate = async (_, request) => {
    if (request.messages.at(-1)?.role !== "tool") return answer(request, "", [searchCall("search.brave")]);
    assert.deepEqual(
      request.tools.map((tool) => tool.name),
      [echo.name],
    );
    assert.deepEqual(
      request.historyTools?.map((tool) => tool.name),
      ["search.brave"],
    );
    return answer(request, "Done");
  };
  assert.equal(await runAgent(f.ctx, f.step), "Done");
});

test("an approved Web IQ call uses the active model and charges tokens once, not a second call or turn", async () => {
  const fallback = { providerId, model: "backup" };
  const f = fixture({
    tools: [{ ...searchGrants[0], mode: "ask" }],
    maxTurns: 2,
    maxToolCalls: 1,
    maxTokens: 2000,
    fallback,
  });
  f.app.tools.discover = async () => searches;
  const attempts: string[] = [];
  f.ctx.approve = async () => {
    if (attempts.length === 1) throw new Suspension(new Date(), "approval");
  };
  f.app.tools.invoke = async (ctx, proposal) => {
    attempts.push(ctx.key);
    assert.deepEqual(ctx.activeModel, fallback);
    assert.equal(proposal.connectionId, providerId);
    assert.ok(proposal.approval && ctx.modelBudget);
    assert.equal(ctx.modelBudget.tokens, 1910);
    await ctx.approve(ctx.key, proposal.name, proposal.input);
    await ctx.modelBudget.charge({
      ...fallback,
      inputTokens: 300,
      outputTokens: 200,
      cost: 0.02,
      toolCalls: 1,
      durationMs: 10,
    });
    return { results: [] };
  };
  f.app.providers.generate = async (_, request) => {
    if (request.model !== fallback.model) throw new AppError(503, "unavailable", "Retry");
    if (request.messages.at(-1)?.role !== "tool") return answer(request, "", [searchCall("search.azure")]);
    assert.ok(request.maxTokens < 1410);
    return answer(request, "Summary");
  };
  await assert.rejects(runAgent(f.ctx, f.step), Suspension);
  assert.equal(await runAgent(f.ctx, f.step), "Summary");
  assert.equal(await runAgent(f.ctx, f.step), "Summary");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(f.usage.length, 3);
  assert.deepEqual(f.usage[1].slice(3), [providerId, "backup", 300, 200, null, 0.02, null, 0, 10]);
});

test("a billed search failure spends the remaining allowance even if the usage insert is interrupted", async () => {
  for (const interrupted of [false, true]) {
    const f = fixture({ tools: [searchGrants[0]], maxTokens: 1000 });
    f.app.tools.discover = async () => searches;
    f.app.providers.generate = async (_, request) => answer(request, "", [searchCall("search.azure")]);
    let attempts = 0;
    f.app.tools.invoke = async ({ modelBudget }) => {
      assert.ok(modelBudget);
      attempts++;
      f.interrupted.usage = interrupted;
      await modelBudget.charge({
        ...userModel,
        inputTokens: modelBudget.tokens - 20,
        outputTokens: 20,
        toolCalls: 0,
        durationMs: 10,
      });
      throw new AppError(422, "search_failed", "Search failed");
    };
    await assert.rejects(runAgent(f.ctx, f.step), {
      code: interrupted ? "database_unavailable" : "search_failed",
    });
    f.interrupted.usage = false;
    await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
    assert.equal(attempts, 1);
    assert.equal(f.usage.length, 2);
    assert.deepEqual(f.usage[1].slice(5, 7), [890, 20]);
  }
});

test("delegates inherit prompt restrictions and spend the same single search slot across retries", async () => {
  const child = randomUUID();
  const f = fixture({ tools: searchGrants, delegates: [child] });
  f.step.webSearch = "searxng";
  f.agents.set(child, {
    id: child,
    version: 1,
    config: agentSchema.parse({ name: "Delegate", instructions: "Help", tools: searchGrants }),
  });
  f.app.tools.discover = async () => searches;
  let invoked = 0;
  f.app.tools.invoke = async (_, proposal) => {
    assert.equal(proposal.name, "search.searxng");
    invoked++;
    return { results: [] };
  };
  let stage = 0;
  f.app.providers.generate = async (_, request) => {
    const offered = request.tools.map((t) => t.name);
    if (++stage === 1) return answer(request, "", [delegateCall(child)]);
    if (stage === 2) {
      assert.deepEqual(offered, ["search.searxng"]);
      return answer(request, "", [searchCall("search.searxng")]);
    }
    assert.ok(!offered.some((name) => name.startsWith("search.")));
    if (stage === 3) return answer(request, "Delegate result");
    if (stage === 4) throw new AppError(503, "unavailable", "Retry");
    return answer(request, "", [searchCall("search.searxng")]);
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "unavailable" });
  await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
  assert.equal(invoked, 1);
});

test("multiple searches in a single proposal are rejected before dispatch; quota never switches providers", async () => {
  const f = fixture({ tools: searchGrants });
  f.app.tools.discover = async () => searches;
  f.app.providers.generate = async (_, request) =>
    answer(request, "", [searchCall("search.brave", "first"), searchCall("search.brave", "second")]);
  await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
  const limited = fixture({ tools: searchGrants });
  limited.app.tools.discover = async () => searches;
  limited.app.providers.generate = async (_, request) => answer(request, "", [searchCall("search.brave")]);
  const attempts: string[] = [];
  limited.app.tools.invoke = async (_, proposal) => {
    attempts.push(proposal.name);
    throw new AppError(429, "quota", "Quota reached");
  };
  await assert.rejects(runAgent(limited.ctx, limited.step), { code: "quota" });
  assert.deepEqual(attempts, ["search.brave"]);
});

test("a chat override pins the selected provider even if the agent has a fallback", async () => {
  const f = fixture({ fallback: { providerId: randomUUID(), model: "fallback" } });
  f.ctx.run.source = "chat";
  f.step.model = { providerId, model: "selected" };
  const attempted: string[] = [];
  f.app.providers.generate = async (_, request) => {
    attempted.push(request.connection.id);
    throw new AppError(503, "unavailable", "Try later");
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "unavailable" });
  assert.deepEqual(attempted, [providerId]);
});

test("only an explicitly allowed fallback is used, never for denied access or a partial stream", async () => {
  const fallback = { providerId: randomUUID(), model: "secondary" };
  for (const reason of ["unavailable", "denied", "partial", "no fallback"]) {
    const f = fixture(reason === "no fallback" ? {} : { fallback, reasoning: "high" });
    const attempts: string[] = [];
    f.app.providers.generate = async (_, request) => {
      attempts.push(request.connection.id);
      if (request.model === fallback.model) {
        assert.equal(request.reasoning, undefined);
        return answer(request, "Backup");
      }
      if (reason === "denied") throw forbidden();
      if (reason === "partial") await request.delta("Partial");
      throw new AppError(503, "unavailable", "Try later");
    };
    if (reason === "unavailable") {
      assert.equal(await runAgent(f.ctx, f.step), "Backup");
      assert.deepEqual(attempts, [providerId, fallback.providerId]);
      assert.ok(f.events.some((event) => event.type === "fallback"));
    } else {
      await assert.rejects(runAgent(f.ctx, f.step), AppError);
      assert.deepEqual(attempts, [providerId]);
    }
  }
});

test("billable primary, fallback and retried requests receive independent keys and shrinking budgets", async () => {
  const fallback = { providerId: randomUUID(), model: "backup" };
  const f = fixture({ fallback, maxTokens: 1000 });
  const limits: number[] = [];
  f.app.providers.generate = async (_, request) => {
    limits.push(request.maxTokens);
    const reply = answer(request, "Success");
    if (limits.length < 3) throw new ModelFailure(new AppError(503, "unavailable", "Retry"), reply.usage);
    return reply;
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "unavailable" });
  f.ctx.run.attempt++;
  assert.equal(await runAgent(f.ctx, f.step), "Success");
  assert.equal(await runAgent(f.ctx, f.step), "Success");
  assert.deepEqual(limits, [limits[0], limits[0] - 90, limits[0] - 180]);
  assert.deepEqual(
    f.usage.map((row) => row[3]),
    [providerId, fallback.providerId, fallback.providerId],
  );
  assert.equal(new Set(f.usage.map((row) => row[2])).size, 3);
});

test("failed turns and malformed structured output cannot bypass limits or persist rejected payloads", async () => {
  for (const malformed of [false, true]) {
    const f = fixture({
      fallback: { providerId, model: "backup" },
      outputSchema: { type: "object" },
      maxTurns: 1,
    });
    let attempts = 0;
    f.app.providers.generate = async (_, request) => {
      attempts++;
      const reply = answer(request, "rejected-body");
      if (malformed) return reply;
      throw new ModelFailure(new AppError(502, "provider_response", "Invalid response"), reply.usage);
    };
    await assert.rejects(runAgent(f.ctx, f.step), { code: malformed ? "invalid" : "budget_exhausted" });
    await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
    assert.equal(attempts, 1);
    assert.equal(f.usage.length, 1);
    assert.ok(!f.events.some((event) => event.type === "fallback"));
    assert.deepEqual(f.usage[0].slice(5, 8), [75, 15, 10]);
    assert.doesNotMatch(JSON.stringify([...f.saved]), /rejected-body/);
  }
});

test("an interrupted failed usage write is completed once before any new request", async () => {
  const f = fixture({ maxTokens: 256 });
  let attempts = 0;
  f.app.providers.generate = async (_, request) => {
    attempts++;
    const { usage } = answer(request, "");
    usage.inputTokens = 240;
    usage.outputTokens = 16;
    throw new ModelFailure(new AppError(503, "provider_failure", "Retry"), usage);
  };
  f.interrupted.usage = true;
  await assert.rejects(runAgent(f.ctx, f.step), { code: "database_unavailable" });
  f.interrupted.usage = false;
  await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
  await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
  assert.equal(attempts, 1);
  assert.equal(f.usage.length, 1);
  assert.deepEqual(f.usage[0].slice(5, 7), [240, 16]);
});

test("approval resumes the exact batch and key without regenerating proposals or replaying prior tools", async () => {
  const grant: ToolGrant = { ...allowed, connectionId, mode: "ask" };
  const f = fixture({ tools: [grant] });
  f.app.tools.discover = async () => [{ ...echo, connectionId }];
  let generations = 0;
  f.app.providers.generate = async (_, request) => {
    assert.doesNotMatch(JSON.stringify(request.tools), new RegExp(connectionId));
    if (++generations === 1) return answer(request, "", [call("first"), call("second")]);
    assert.deepEqual(
      request.messages.filter((m) => m.role === "tool").map((m) => m.callId),
      ["first", "second"],
    );
    return answer(request, "Complete");
  };
  const dispatched: string[] = [];
  const attempts: string[] = [];
  let approved = false;
  f.ctx.approve = async () => {
    if (!approved) throw new Suspension(new Date(), "approval");
  };
  f.app.tools.invoke = async (child, proposal, grants) => {
    assert.deepEqual(grants, [grant]);
    assert.equal(proposal.connectionId, connectionId);
    attempts.push(child.key);
    if (proposal.input.text === "second") await child.approve(child.key, proposal.name, proposal.input);
    dispatched.push(String(proposal.input.text));
    return proposal.input;
  };
  await assert.rejects(runAgent(f.ctx, f.step), Suspension);
  approved = true;
  assert.equal(await runAgent(f.ctx, f.step), "Complete");
  assert.equal(generations, 2);
  assert.equal(f.usage.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  assert.equal(attempts[1], attempts[2]);
  assert.deepEqual(dispatched, ["first", "second"]);
});

test("duplicate tool names stay bound to the selected connection across discovery order changes", async () => {
  const otherId = randomUUID();
  const f = fixture({
    tools: [
      { ...allowed, connectionId },
      { ...allowed, connectionId: otherId },
    ],
  });
  f.app.connections.list = async () =>
    [connectionId, otherId].map((id, index) => ({
      ...f.connection,
      id,
      name: index ? "Second" : "First",
    }));
  let approved = false;
  f.app.tools.discover = async () => {
    const definitions = [
      { ...echo, connectionId },
      { ...echo, connectionId: otherId },
    ];
    return approved ? definitions.reverse() : definitions;
  };
  f.app.providers.generate = async (_, request) => {
    if (request.messages.at(-1)?.role === "tool") return answer(request, "Done");
    const selected = request.tools.find((tool) => tool.description.includes("Second"));
    assert.ok(selected);
    return answer(request, "", [{ ...call("approved"), name: selected.name }]);
  };
  f.app.tools.invoke = async (_, proposal) => {
    assert.equal(proposal.connectionId, otherId);
    if (!approved) throw new Suspension(new Date(), "approval");
    return proposal.input;
  };
  await assert.rejects(runAgent(f.ctx, f.step), Suspension);
  approved = true;
  assert.equal(await runAgent(f.ctx, f.step), "Done");
});

test("prompt skill references, scoped opt-in memory, version checks and structured replies", async () => {
  const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
  const f = fixture({ skillIds: [skillId], memory: true, tools: [allowed] });
  f.step.prompt = "Run {{skill:Weekly}}";
  f.skills.push({
    id: skillId,
    version: 7,
    config: {
      name: "Weekly",
      instructions: "Review this week.",
      connectors: ["example"],
      tools: [echo.name],
      outputSchema: schema,
    },
  });
  f.app.providers.generate = async (_, request) => {
    const context = JSON.stringify(request.messages);
    assert.match(context, /Review this week/);
    assert.match(context, /Prefer short replies/);
    assert.doesNotMatch(context, /\{\{skill/);
    assert.deepEqual(request.outputSchema, schema);
    return answer(request, '{"ok":true}');
  };
  assert.deepEqual(await runAgent(f.ctx, f.step), { ok: true });
  assert.deepEqual(f.memory, [[ownerId, agentId, f.ctx.run.automationId]]);
  f.skills[0].version = 8;
  await assert.rejects(runAgent(f.ctx, f.step), { code: "conflict" });
  const missing = fixture();
  missing.step.prompt = `{{skill:${skillId}}}`;
  await assert.rejects(runAgent(missing.ctx, missing.step), /assigned skill/);
  const ungranted = fixture({ skillIds: [skillId] });
  ungranted.skills.push(f.skills[0]);
  await assert.rejects(runAgent(ungranted.ctx, ungranted.step), /not granted/);
  const invalid = fixture({ outputSchema: schema });
  invalid.app.providers.generate = async (_, request) => answer(request, '{"ok":"yes"}');
  await assert.rejects(runAgent(invalid.ctx, invalid.step), /output schema/);
});

test("reject unsafe persisted state, malicious model inputs, ungranted tools, and credential-bearing output", async () => {
  const f = fixture();
  await runAgent(f.ctx, f.step);
  for (const value of f.saved.values()) {
    if (value && typeof value === "object" && "messages" in value) {
      value.messages = [{ role: "user", content: "password=synthetic" }];
    }
  }
  await assert.rejects(runAgent(f.ctx, f.step), /credentials/);
  const ungranted = fixture();
  ungranted.app.providers.generate = async (_, request) => answer(request, "", [call("abc")]);
  await assert.rejects(runAgent(ungranted.ctx, ungranted.step), { code: "forbidden" });
  const injected = fixture({ tools: [allowed] });
  injected.app.providers.generate = async (_, request) =>
    answer(request, "", [{ ...call("abc"), input: { text: "test", connectionId } }]);
  await assert.rejects(runAgent(injected.ctx, injected.step), /tool arguments/);
  const unsafe = fixture({ tools: [allowed] });
  unsafe.app.providers.generate = async (_, request) => answer(request, "", [call("abc")]);
  unsafe.app.tools.invoke = async () => ({ accessToken: "must-not-leak" });
  await assert.rejects(runAgent(unsafe.ctx, unsafe.step), /credential/);
  assert.doesNotMatch(JSON.stringify([...unsafe.saved]), /must-not-leak/);
  const stream = fixture();
  stream.app.providers.generate = async (_, request) => {
    await request.delta(request.connection.credentials.apiKey.slice(0, 12));
    await request.delta(request.connection.credentials.apiKey.slice(12));
    return answer(request, "ok");
  };
  await assert.rejects(runAgent(stream.ctx, stream.step), /credential/);
  assert.doesNotMatch(JSON.stringify([...stream.saved, ...stream.events]), /synthetic-mo/);
  const structured = fixture({ outputSchema: { type: "object" } });
  structured.app.providers.generate = async (_, request) => {
    const text = '{"token":"must-not-leak"}';
    await request.delta(text);
    return answer(request, text);
  };
  await assert.rejects(runAgent(structured.ctx, structured.step), /credential/);
  assert.doesNotMatch(JSON.stringify([...structured.saved, ...structured.events]), /must-not-leak/);
});

test("enforce proposal, turn and cumulative job/token limits before dispatch", async () => {
  for (const limits of [{ maxToolCalls: 1 }, { maxTurns: 1 }, { maxTokens: 256 }]) {
    const f = fixture({ tools: [allowed], ...limits });
    f.app.providers.generate = async (_, request) => {
      const result = answer(request, "", [call("a"), call("b")]);
      result.usage.inputTokens = 250;
      return result;
    };
    await assert.rejects(runAgent(f.ctx, f.step), { code: "budget_exhausted" });
  }
  for (const userLimit of [false, true]) {
    const f = fixture();
    if (userLimit) f.settings.tokenLimit = 256;
    else f.ctx.run.spec.maxTokens = 256;
    f.app.providers.generate = async (_, request) => {
      assert.ok(request.maxTokens < 256);
      const reply = answer(request, "Done");
      reply.usage.inputTokens = 235;
      return reply;
    };
    await runAgent(f.ctx, f.step);
    await assert.rejects(runAgent({ ...f.ctx, key: "next" }, f.step), { code: "budget_exhausted" });
  }
});

test("an explicitly delegated agent cannot expand tool authority, memory access or recurse", async () => {
  const child = randomUUID();
  const f = fixture({ delegates: [child] });
  f.agents.set(child, {
    id: child,
    version: 1,
    config: agentSchema.parse({
      name: "Child",
      instructions: "Help",
      delegates: [agentId],
      tools: [allowed],
      memory: true,
    }),
  });
  let stage = 0;
  f.app.providers.generate = async (_, request) => {
    if (++stage === 1) {
      assert.deepEqual(
        request.tools.map((tool) => tool.name),
        ["agent.delegate"],
      );
      return answer(request, "", [
        { id: "1", name: "agent.delegate", input: { agentId: child, prompt: "Task" } },
      ]);
    }
    if (stage === 2) {
      assert.deepEqual(request.tools, []);
      assert.equal(request.messages.at(-1)?.content, "Task");
      return answer(request, "Child response");
    }
    assert.equal(request.messages.at(-1)?.content, '"Child response"');
    return answer(request, "All done");
  };
  assert.equal(await runAgent(f.ctx, f.step), "All done");
  assert.equal(f.memory.length, 0);
  assert.equal(new Set(f.usage.map((row) => row[2])).size, 3);
});

test("SQLite loads assigned skills and only enabled, owned delegates; replay does not rebill turns", async (t) => {
  const child = randomUUID();
  const disabled = randomUUID();
  const foreign = randomUUID();
  const other = randomUUID();
  const f = fixture({ skillIds: [skillId], delegates: [foreign, child, disabled] });
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  f.app.db = db;
  await migrate(db);
  await db.query(
    `INSERT INTO users (id,uid,name,settings) VALUES ($1,'owner','Owner',$2),($3,'other','Other','{}')`,
    [ownerId, f.settings, other],
  );
  const config = agentSchema.parse({ name: "Child", instructions: "Assist" });
  for (const row of [
    [agentId, ownerId, f.agent.config],
    [child, ownerId, config],
    [disabled, ownerId, { ...config, enabled: false }],
    [foreign, other, config],
  ]) {
    await db.query("INSERT INTO agents (id,owner_id,config) VALUES ($1,$2,$3)", row);
  }
  await db.query("INSERT INTO skills (id,owner_id,config) VALUES ($1,$2,$3)", [
    skillId,
    ownerId,
    { name: "Report", instructions: "Report clearly." },
  ]);
  await db.query("INSERT INTO executions (id,owner_id,spec,source) VALUES ($1,$2,$3,'manual')", [
    f.ctx.run.id,
    ownerId,
    f.ctx.run.spec,
  ]);
  let requests = 0;
  f.app.providers.generate = async (_, request) => {
    if (++requests === 1) {
      assert.match(request.messages[0].content, /Report clearly/);
      const offered = JSON.stringify(request.tools);
      assert.ok(offered.includes(child) && !offered.includes(disabled) && !offered.includes(foreign));
      return answer(request, "", [delegateCall(child)]);
    }
    return answer(request, requests === 2 ? "Child answer" : "Done");
  };
  assert.equal(await runAgent(f.ctx, f.step), "Done");
  assert.equal(await runAgent(f.ctx, f.step), "Done");
  assert.equal(requests, 3);
  const usage = await db.query("SELECT key FROM usage_records WHERE owner_id=$1 AND execution_id=$2", [
    ownerId,
    f.ctx.run.id,
  ]);
  assert.equal(usage.rowCount, 3);
});

test("delegate grants may narrow explicit child access but cannot turn read permission into communication", async () => {
  const child = randomUUID();
  const grants: ToolGrant[] = [
    { name: "agent.delegate", mode: "deny" },
    { name: "agent.delegate", mode: "read" },
    { name: "agent.delegate", mode: "allow", constraints: { agentId: randomUUID() } },
    { name: "agent.delegate", mode: "ask", constraints: { prompt: "Different task" } },
  ];
  for (const grant of grants) {
    const f = fixture({ delegates: [child], tools: [grant] });
    f.agents.set(child, { ...f.agent, id: child });
    f.app.providers.generate = async (_, request) => {
      if (grant.mode === "deny" || grant.mode === "read") assert.deepEqual(request.tools, []);
      return answer(request, "", [delegateCall(child)]);
    };
    await assert.rejects(runAgent(f.ctx, f.step), { code: "forbidden" });
    assert.equal(f.usage.length, 1);
    assert.ok(!f.events.some((event) => event.type === "delegate"));
  }
});

test("ask approves only the exact child, version, model and prompt before resuming the original call", async () => {
  const child = randomUUID();
  const f = fixture({
    delegates: [child],
    tools: [{ name: "agent.delegate", mode: "ask", constraints: { agentId: child, prompt: "Task" } }],
  });
  f.agents.set(child, {
    id: child,
    version: 3,
    config: agentSchema.parse({ name: "Child", instructions: "Help" }),
  });
  const approvals: unknown[] = [];
  let attempts = 0;
  f.app.providers.generate = async (_, request) => {
    if (++attempts === 1) return answer(request, "", [delegateCall(child)]);
    assert.equal(approvals.length, 2);
    return answer(request, attempts === 2 ? "Child response" : "Final response");
  };
  f.ctx.approve = async (key, action, details) => {
    assert.equal(action, "agent.delegate");
    assert.deepEqual(details.agent, { id: child, version: 3 });
    assert.deepEqual(details.input, { agentId: child, prompt: "Task" });
    assert.deepEqual(details.model, userModel);
    approvals.push({ key, action, details });
    if (approvals.length === 1) throw new Suspension(new Date(), "approval");
  };
  await assert.rejects(runAgent(f.ctx, f.step), Suspension);
  assert.equal(attempts, 1);
  assert.ok(!f.events.some((event) => event.type === "delegate"));
  assert.equal(await runAgent(f.ctx, f.step), "Final response");
  assert.equal(attempts, 3);
  assert.deepEqual(approvals[0], approvals[1]);
});

test("each dispatch rechecks the agent and all ancestors even within a batch or delegated turn", async () => {
  const f = fixture({ tools: [allowed] });
  const executed: string[] = [];
  f.app.providers.generate = async (_, request) => answer(request, "", [call("first"), call("second")]);
  f.app.tools.invoke = async (_, proposal) => {
    executed.push(String(proposal.input.text));
    f.agent.config.tools = [];
    return proposal.input;
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "conflict" });
  assert.deepEqual(executed, ["first"]);

  for (const change of ["version", "enabled"]) {
    const child = randomUUID();
    const g = fixture({ delegates: [child], tools: [allowed] });
    g.agents.set(child, { ...g.agent, id: child });
    g.app.providers.generate = async (_, request) => {
      if (request.messages.at(-1)?.content === g.step.prompt)
        return answer(request, "", [delegateCall(child)]);
      if (change === "enabled") g.agent.config.enabled = false;
      else g.agent.version++;
      return answer(request, "", [call("late")]);
    };
    await assert.rejects(runAgent(g.ctx, g.step), { code: change === "enabled" ? "forbidden" : "conflict" });
    assert.equal(g.usage.length, 2);
  }
});

test("a permission revoked while resolving an approval prevents the tool effect", async () => {
  const f = fixture({ tools: [{ ...allowed, mode: "ask" }] });
  f.app.providers.generate = async (_, request) => answer(request, "", [call("late")]);
  f.app.tools.invoke = async (ctx, proposal) => {
    await ctx.approve(ctx.key, proposal.name, proposal.input);
    assert.fail("Revoked tool dispatched");
  };
  f.ctx.approve = async () => {
    f.agent.config.enabled = false;
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "forbidden" });
});

test("delegation rechecks the parent grant after approval and cannot reach an ungranted grandchild", async () => {
  const child = randomUUID();
  const grandchild = randomUUID();
  for (const revoke of [false, true]) {
    const f = fixture({ delegates: [child], tools: [{ name: "agent.delegate", mode: "ask" }] });
    f.agents.set(child, {
      id: child,
      version: 1,
      config: agentSchema.parse({ name: "Child", instructions: "Help", delegates: [grandchild] }),
    });
    f.agents.set(grandchild, { ...f.agent, id: grandchild });
    f.ctx.approve = async () => {
      if (revoke) f.agent.config.delegates = [];
    };
    f.app.providers.generate = async (_, request) => {
      if (request.messages.at(-1)?.content === f.step.prompt)
        return answer(request, "", [delegateCall(child)]);
      assert.deepEqual(request.tools, []);
      return answer(request, "", [delegateCall(grandchild)]);
    };
    await assert.rejects(runAgent(f.ctx, f.step), { code: revoke ? "conflict" : "forbidden" });
    assert.equal(f.usage.length, revoke ? 1 : 2);
  }
});

test("cancellation propagates to providers and blocks follow-up tools or fallback", async () => {
  const f = fixture({ tools: [allowed], fallback: { providerId, model: "other" } });
  f.app.providers.generate = async (_, request) => {
    f.signal.abort();
    assert.equal(request.signal.aborted, true);
    return answer(request, "", [call("late")]);
  };
  await assert.rejects(runAgent(f.ctx, f.step), { name: "AbortError" });
  assert.equal(f.usage.length, 0);
});

test("agent deadlines interrupt non-cooperative providers without switching models", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const f = fixture({ timeoutSeconds: 5, fallback: { providerId, model: "other" } });
  f.app.providers.generate = async () => {
    deadline.abort();
    return new Promise<ModelResponse>(() => {});
  };
  await assert.rejects(runAgent(f.ctx, f.step), { code: "agent_timeout" });
  assert.ok(!f.events.some((event) => event.type === "fallback"));
});

test("compaction keeps system, current prompt and complete recent tool exchanges", () => {
  const result = compact(
    [
      { role: "system", content: "System" },
      { role: "user", content: "prior" },
      { role: "assistant", content: "old ".repeat(500) },
      { role: "user", content: "now" },
      { role: "assistant", content: "", calls: [call("new")] },
      { role: "tool", callId: "new", content: "data".repeat(500) },
    ],
    [],
    undefined,
    500,
  );
  assert.deepEqual(
    result.messages.map((m) => m.role),
    ["system", "user", "assistant", "tool"],
  );
  assert.equal(result.messages[1].content, "now");
  assert.match(result.messages[3].content, /truncated/);
  assert.ok(result.maxTokens > 0);
});
