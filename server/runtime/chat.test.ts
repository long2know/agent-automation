import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import Fastify from "fastify";
import { ZodError } from "zod";
import {
  type AgentStep,
  type ModelRef,
  modelRef,
  type Reasoning,
  reasoning,
  settingsSchema,
} from "../../shared/index.js";
import type { App, Enqueue, RunContext } from "../core.js";
import { pool } from "../db.js";
import { AppError, authorization, conflict } from "../errors.js";
import { migrate } from "../migrate.js";
import { finishSession, openSession } from "./chat.js";
import { registerChatRoutes } from "./index.js";

const ownerId = randomUUID();
const agentId = randomUUID();
const conversationId = randomUUID();
const executionId = randomUUID();
const prompt = "Plan the week";
const model = { providerId: randomUUID(), model: "standard" };
const alternate = { providerId: model.providerId, model: "compact" };

function setup(t: TestContext) {
  const api = Fastify();
  t.after(() => api.close());
  const flags = { busy: false, rejectQueue: false, disconnected: false, concurrentChange: false };
  const stored: { model: ModelRef | null; reasoning: Reasoning | null } = { model: null, reasoning: null };
  const transaction: string[] = [];
  const messages: unknown[][] = [];
  const sessions: unknown[][] = [];
  const queue: Enqueue[] = [];
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) {
        transaction.push(sql);
        return;
      }
      if (sql.includes("lease_token")) return { rowCount: 1 };
      assert.equal(args[0], ownerId);
      if (sql.includes("FROM agents")) {
        return { rows: [{ config: { name: "Test", instructions: "Help" } }] };
      }
      if (sql.includes("INSERT INTO conversations")) {
        sessions.push(args);
        return { rows: [{ id: conversationId }] };
      }
      if (sql.includes("SELECT items.*")) {
        const item = sql.includes("FROM messages") ? { id: "message" } : { id: conversationId, ...stored };
        return { rows: [{ ...item, _total: 1 }] };
      }
      if (sql.includes("FROM conversations")) {
        if (flags.concurrentChange && sql.includes("FOR UPDATE")) stored.model = alternate;
        const rows = args[1] === conversationId && (!args[2] || args[2] === agentId) ? [{ ...stored }] : [];
        return { rowCount: rows.length, rows };
      }
      if (sql.includes("UPDATE conversations SET model")) {
        assert.equal(transaction.at(-1), "BEGIN");
        assert.equal(args[1], conversationId);
        stored.model = modelRef.nullable().parse(args[2]);
        stored.reasoning = reasoning.nullable().parse(args[3]);
        return { rowCount: 1 };
      }
      if (sql.includes("FROM executions e")) return { rowCount: flags.busy ? 1 : 0 };
      if (sql.includes("INSERT INTO messages")) {
        messages.push(args);
        return { rowCount: 1 };
      }
      if (sql.includes("SELECT role,content")) {
        assert.deepEqual(args.slice(1, 3), [conversationId, executionId]);
        const earlier = messages
          .filter((row) => row[3] !== args[3])
          .map((row) => ({ role: row[4], content: row[5] }));
        return {
          rows: [
            ...earlier.reverse(),
            { role: "assistant", content: "Second" },
            { role: "user", content: "First" },
          ],
        };
      }
      if (/UPDATE conversations|DELETE FROM conversations|INSERT INTO audit_events/.test(sql))
        return { rowCount: 1 };
      assert.fail(`Unexpected query: ${sql}`);
    },
    release() {},
  };
  const app = {
    db: { query: client.query, connect: async () => client },
    connections: {
      async get(actor: string, id: string) {
        assert.equal(actor, ownerId);
        if (flags.disconnected) throw authorization("Reconnect the selected provider");
        return { id, kind: "azure", config: { deployments: [{ id: "standard" }, { id: "compact" }] } };
      },
    },
    scheduler: {
      async enqueue(_app: App, input: Enqueue, db: unknown) {
        assert.equal(db, client);
        assert.equal(transaction.at(-1), "BEGIN");
        if (flags.rejectQueue) throw conflict("Queue conflict");
        queue.push(input);
        return { id: executionId };
      },
    },
  } as unknown as App;
  api.addHook("onRequest", async (request) => {
    request.user = {
      id: ownerId,
      name: "Tester",
      settings: settingsSchema.parse({}),
      admin: false,
      enabled: true,
    };
  });
  api.setErrorHandler((error, _, reply) => {
    const status = error instanceof AppError ? error.status : error instanceof ZodError ? 400 : 500;
    reply.code(status).send();
  });
  registerChatRoutes(api, app);
  return { api, app, transaction, messages, queue, sessions, flags, stored };
}

test("chat queues one conversation-bound turn and its prompt in the same transaction", async (t) => {
  const { api, transaction, queue, messages, sessions, flags, stored } = setup(t);
  const payload = { agentId, prompt, reasoning: "high" };
  const result = await api.inject({ method: "POST", url: "/api/chat", payload });
  assert.equal(result.statusCode, 202);
  assert.deepEqual(result.json(), { conversationId, executionId });
  assert.deepEqual(transaction, ["BEGIN", "COMMIT"]);
  assert.equal(queue[0].source, "chat");
  assert.equal(queue[0].ownerId, ownerId);
  assert.equal(queue[0].conversationId, conversationId);
  assert.deepEqual(queue[0].spec?.steps, [
    { ...payload, id: "chat", kind: "agent", conversationId, session: "conversation" },
  ]);
  assert.deepEqual(messages, [[ownerId, conversationId, executionId, "chat", "user", prompt]]);
  flags.rejectQueue = true;
  const failed = await api.inject({
    method: "POST",
    url: "/api/chat",
    payload: { ...payload, conversationId, model, reasoning: "low" },
  });
  assert.equal(failed.statusCode, 409);
  assert.equal(transaction.at(-1), "ROLLBACK");
  assert.deepEqual(stored, { model: null, reasoning: "high" });
  assert.equal(sessions.length, 1);
  assert.equal(messages.length, 1);
});

test("chat overrides survive follow-ups, reset effort on model changes and clear independently", async (t) => {
  const { api, queue } = setup(t);
  const send = async (input: object, expected: { model: ModelRef | null; reasoning: Reasoning | null }) => {
    const followUp = queue.length ? { conversationId } : {};
    const response = await api.inject({
      method: "POST",
      url: "/api/chat",
      payload: { agentId, prompt, ...followUp, ...input },
    });
    assert.equal(response.statusCode, 202);
    const step = queue.at(-1)?.spec?.steps[0];
    assert.ok(step?.kind === "agent");
    assert.deepEqual({ model: step.model ?? null, reasoning: step.reasoning ?? null }, expected);
    const list = await api.inject("/api/conversations");
    assert.deepEqual(list.json().items, [{ id: conversationId, ...expected }]);
  };
  await send({ model, reasoning: "high" }, { model, reasoning: "high" });
  await send({}, { model, reasoning: "high" });
  await send({ model }, { model, reasoning: "high" });
  await send({ reasoning: null }, { model, reasoning: null });
  await send({ reasoning: "low" }, { model, reasoning: "low" });
  await send({ model: alternate }, { model: alternate, reasoning: null });
  await send({ model, reasoning: "medium" }, { model, reasoning: "medium" });
  const provider = { ...model, providerId: randomUUID() };
  await send({ model: provider }, { model: provider, reasoning: null });
  await send({ reasoning: "low" }, { model: provider, reasoning: "low" });
  await send({ model: null }, { model: null, reasoning: null });
});

test("chat search restrictions are validated and apply only to the queued prompt", async (t) => {
  const { api, queue } = setup(t);
  const send = (input: object) =>
    api.inject({ method: "POST", url: "/api/chat", payload: { agentId, prompt, ...input } });
  assert.equal((await send({ webSearch: "unrecognized" })).statusCode, 400);
  assert.equal((await send({ webSearch: "off" })).statusCode, 202);
  assert.equal((await send({ conversationId, webSearch: "brave" })).statusCode, 202);
  assert.equal((await send({ conversationId })).statusCode, 202);
  const steps = queue.map((turn) => turn.spec?.steps[0]);
  assert.deepEqual(
    steps.map((step) => step?.kind === "agent" && step.webSearch),
    ["off", "brave", undefined],
  );
});

test("unavailable and concurrently changed selections never silently revert to inherited routing", async (t) => {
  const { api, queue, flags, stored } = setup(t);
  const followUp = (input: object) =>
    api.inject({
      method: "POST",
      url: "/api/chat",
      payload: { agentId, prompt, conversationId, ...input },
    });
  stored.model = { ...model, model: "removed" };
  assert.equal((await followUp({})).statusCode, 400);
  stored.model = model;
  flags.disconnected = true;
  assert.equal((await followUp({})).statusCode, 403);
  flags.disconnected = false;
  flags.concurrentChange = true;
  assert.equal((await followUp({})).statusCode, 409);
  assert.equal(queue.length, 0);
  flags.concurrentChange = false;
  flags.disconnected = true;
  assert.equal((await followUp({ model: null })).statusCode, 202);
  assert.equal(stored.model, null);
});

test("chat rejects credentials, extra fields, mismatched conversation ownership and overlapping turns", async (t) => {
  const { api, flags, messages, queue } = setup(t);
  const send = (payload: object) =>
    api.inject({ method: "POST", url: "/api/chat", payload: { agentId, prompt, ...payload } });
  assert.equal((await send({ prompt: "password=synthetic" })).statusCode, 400);
  assert.equal((await send({ ownerId })).statusCode, 400);
  assert.equal((await send({ conversationId: randomUUID() })).statusCode, 404);
  assert.equal((await send({ conversationId, agentId: randomUUID() })).statusCode, 404);
  flags.busy = true;
  assert.equal((await send({ conversationId })).statusCode, 409);
  assert.equal(
    (await api.inject({ method: "DELETE", url: `/api/conversations/${conversationId}` })).statusCode,
    409,
  );
  assert.equal(messages.length + queue.length, 0);
});

test("conversation and message history are paginated, owner-scoped and deletable", async (t) => {
  const { api } = setup(t);
  const base = "/api/conversations";
  const list = await api.inject(`${base}?q=week`);
  assert.deepEqual(list.json(), { items: [{ id: conversationId, model: null, reasoning: null }], total: 1 });
  assert.equal((await api.inject(`${base}?limit=201`)).statusCode, 400);
  const messages = await api.inject(`${base}/${conversationId}/messages?limit=10`);
  assert.deepEqual(messages.json(), { items: [{ id: "message" }], total: 1 });
  assert.equal((await api.inject(`${base}/${randomUUID()}/messages`)).statusCode, 404);
  assert.equal((await api.inject({ method: "DELETE", url: `${base}/${conversationId}` })).statusCode, 204);
});

test("fresh sessions are isolated, persistent scopes differ, and selected history precedes the current prompt", async (t) => {
  const { app, transaction, sessions, messages } = setup(t);
  const automationId = randomUUID();
  const ctx = {
    app,
    key: "plan",
    signal: new AbortController().signal,
    run: { ownerId, id: executionId, leaseToken: randomUUID(), automationId, name: "Job" },
  } as RunContext;
  const step: AgentStep = { id: "plan", kind: "agent", agentId, prompt, session: "fresh" };
  assert.deepEqual((await openSession(ctx, step, "Assistant")).history, []);
  assert.equal(transaction.length, 0);
  await openSession(ctx, { ...step, session: "job" }, "Assistant");
  await openSession(ctx, { ...step, session: "agent" }, "Assistant");
  assert.notEqual(sessions[0][3], sessions[1][3]);
  const session = await openSession(ctx, { ...step, session: "conversation", conversationId }, "Assistant");
  assert.deepEqual(
    session.history.map((entry) => entry.content),
    ["First", "Second"],
  );
  await finishSession(ctx, conversationId, "Final");
  assert.deepEqual(messages.at(-1), [ownerId, conversationId, executionId, "plan", "assistant", "Final"]);
});

test("shared agent and selected conversations include prior steps of this run, not the current prompt", async (t) => {
  for (const session of ["agent", "conversation"] as const) {
    const { app, messages, stored } = setup(t);
    stored.model = model;
    const ctx = {
      app,
      key: "first",
      signal: new AbortController().signal,
      run: { ownerId, id: executionId, leaseToken: randomUUID(), name: "Workflow" },
    } as RunContext;
    const step: AgentStep = { id: ctx.key, kind: "agent", agentId, prompt, session, conversationId };
    await openSession(ctx, step, "Assistant");
    await finishSession(ctx, conversationId, "Draft");
    const next = { ...ctx, key: "second" };
    const followUp = await openSession(next, { ...step, id: next.key, prompt: "Polish it" }, "Assistant");
    assert.deepEqual(
      followUp.history.map((row) => row.content),
      ["First", "Second", prompt, "Draft"],
    );
    await finishSession(next, conversationId, "Final");
    assert.deepEqual(
      messages.map((row) => row.slice(3)),
      [
        ["first", "user", prompt],
        ["first", "assistant", "Draft"],
        ["second", "user", "Polish it"],
        ["second", "assistant", "Final"],
      ],
    );
    assert.deepEqual(stored.model, model);
  }
});

test("SQLite retains the order of tied messages and only resumes an identical prompt under lease", async (t) => {
  const { app, api } = setup(t);
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  app.db = db;
  await migrate(db);
  await db.query("INSERT INTO users (id,uid,name) VALUES ($1,'owner','Owner')", [ownerId]);
  await db.query("INSERT INTO agents (id,owner_id,config) VALUES ($1,$2,'{}')", [agentId, ownerId]);
  await db.query("INSERT INTO conversations (id,owner_id,agent_id,title,model) VALUES ($1,$2,$3,'Week',$4)", [
    conversationId,
    ownerId,
    agentId,
    model,
  ]);
  const [low, high] = [randomUUID(), randomUUID()].sort();
  await db.query(
    `INSERT INTO messages (id,owner_id,conversation_id,role,content,created_at) VALUES
     ($1,$3,$4,'user','Ask first',$5),($2,$3,$4,'assistant','Reply next',$5)`,
    [high, low, ownerId, conversationId, new Date("2026-01-01T00:00:00Z")],
  );
  const leaseToken = randomUUID();
  await db.query(
    `INSERT INTO executions (id,owner_id,conversation_id,spec,source,status,lease_token,lease_until)
     VALUES ($1,$2,$3,'{"name":"Chat"}','chat','running',$4,time_add(now(),60000))`,
    [executionId, ownerId, conversationId, leaseToken],
  );
  const ctx = {
    app,
    key: "chat",
    signal: new AbortController().signal,
    run: { ownerId, id: executionId, leaseToken, conversationId },
  } as RunContext;
  const step: AgentStep = {
    id: ctx.key,
    kind: "agent",
    agentId,
    prompt,
    session: "conversation",
    conversationId,
  };
  await openSession(ctx, step, "Assistant");
  const session = await openSession(ctx, step, "Assistant");
  assert.deepEqual(
    session.history.map((entry) => entry.content),
    ["Ask first", "Reply next"],
  );
  await assert.rejects(openSession(ctx, { ...step, prompt: "Changed" }, "Assistant"), { code: "conflict" });
  const base = `/api/conversations/${conversationId}`;
  assert.equal((await api.inject({ method: "DELETE", url: base })).statusCode, 409);
  const messages = await api.inject(`${base}/messages?q=REPLY`);
  assert.equal(messages.json().items[0].content, "Reply next");
  assert.deepEqual((await api.inject("/api/conversations?q=week")).json().items[0].model, model);
});
