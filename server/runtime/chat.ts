import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  type AgentStep,
  agentSchema,
  automationSchema,
  type ChatResponse,
  type Conversation,
  type Message,
  modelRef,
  pageSchema,
  promptFields,
  reasoning,
} from "../../shared/index.js";
import { verifyModel } from "../connections.js";
import type { App, Db, DbClient, Register, RunContext } from "../core.js";
import { audit, like, lock, sql, transaction } from "../db.js";
import { conflict, invalid, notFound } from "../errors.js";
import { page, params } from "../pages.js";
import { assertSafeData } from "../tools/validation.js";
import { whileLeased } from "../workflow/progress.js";

const routing = z.object({ model: modelRef.nullable(), reasoning: reasoning.nullable() });
type Routing = z.infer<typeof routing>;
const chat = z.strictObject({ ...promptFields, ...routing.partial().shape }).omit({ session: true });
const chatKey = "chat";
const historyLimit = 50;

// SQLite timestamps can tie within a millisecond; preserve insertion order across turns.
const messageOrder = (db: Db) => `created_at DESC,${sql(db, "id", "rowid")} DESC`;

async function lockConversation(client: DbClient, ownerId: string, id: string, agentId?: string) {
  const { rows } = await client.query<Routing>(
    `SELECT model,reasoning FROM conversations WHERE owner_id=$1 AND id=$2 AND (agent_id=$3 OR $3 IS NULL)
     ${lock(client)}`,
    [ownerId, id, agentId],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
}

// Verify connection access before taking a pool client. Recheck an omitted model against
// the locked conversation below so a concurrent turn cannot substitute another selection.
async function verifiedModel(app: App, ownerId: string, input: z.infer<typeof chat>) {
  let model = input.model ?? null;
  if (input.conversationId && input.model === undefined) {
    const { rows } = await app.db.query<{ model: unknown }>(
      "SELECT model FROM conversations WHERE owner_id=$1 AND id=$2 AND agent_id=$3",
      [ownerId, input.conversationId, input.agentId],
    );
    if (!rows[0]) throw notFound();
    model = routing.shape.model.parse(rows[0].model);
  }
  if (model) await verifyModel(app, ownerId, model);
  return model;
}

// Workflow steps can use a session without making it the execution's chat conversation.
async function assertIdle(client: DbClient, ownerId: string, id: string, currentRun?: string) {
  const active = await client.query(
    `SELECT 1 FROM executions e WHERE e.owner_id=$1 AND e.id IS DISTINCT FROM $3
      AND e.status IN ('queued','running','waiting','approval')
      AND (e.conversation_id=$2 OR EXISTS (
        SELECT 1 FROM messages m WHERE m.owner_id=$1 AND m.conversation_id=$2 AND m.execution_id=e.id
      )) LIMIT 1`,
    [ownerId, id, currentRun],
  );
  if (active.rowCount) throw conflict("Finish or cancel the current conversation turn first");
}

async function createSession(
  client: DbClient,
  ownerId: string,
  agentId: string,
  title: string,
  sessionKey?: string,
) {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO conversations (owner_id,agent_id,title,session_key) VALUES ($1,$2,$3,$4)
     ON CONFLICT (owner_id,agent_id,session_key) DO UPDATE SET updated_at=now() RETURNING id`,
    [ownerId, agentId, title, sessionKey],
  );
  return rows[0].id;
}

async function writeMessage(
  client: DbClient,
  {
    ownerId,
    conversationId,
    executionId,
    stepKey = chatKey,
  }: {
    ownerId: string;
    conversationId: string;
    executionId: string;
    stepKey?: string;
  },
  role: Message["role"],
  content: string,
  overrides?: Routing,
) {
  const result = await client.query(
    `INSERT INTO messages (owner_id,conversation_id,execution_id,step_key,role,content) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (conversation_id,execution_id,step_key,role) DO UPDATE SET content=excluded.content
     WHERE messages.owner_id=$1 AND messages.content=excluded.content`,
    [ownerId, conversationId, executionId, stepKey, role, content],
  );
  if (!result.rowCount) throw conflict("The message changed while resuming this agent step");
  if (overrides) {
    await client.query(
      "UPDATE conversations SET model=$3,reasoning=$4,updated_at=now() WHERE owner_id=$1 AND id=$2",
      [ownerId, conversationId, overrides.model, overrides.reasoning],
    );
    return;
  }
  await client.query("UPDATE conversations SET updated_at=now() WHERE owner_id=$1 AND id=$2", [
    ownerId,
    conversationId,
  ]);
}

async function enqueueChat(app: App, ownerId: string, body: unknown): Promise<ChatResponse> {
  const input = chat.parse(body);
  assertSafeData(input);
  const model = await verifiedModel(app, ownerId, input);
  return transaction(app.db, async (client) => {
    const { rows } = await client.query<{ config: unknown }>(
      `SELECT config FROM agents WHERE owner_id=$1 AND id=$2 ${lock(client, "FOR SHARE")}`,
      [ownerId, input.agentId],
    );
    if (!rows[0]) throw notFound();
    const agent = agentSchema.parse(rows[0].config);
    if (!agent.enabled) throw invalid("Enable this agent before starting a chat");
    assertSafeData(agent.name);
    let conversationId = input.conversationId;
    let effort = input.reasoning ?? null;
    if (conversationId) {
      const prior = routing.parse(await lockConversation(client, ownerId, conversationId, input.agentId));
      await assertIdle(client, ownerId, conversationId);
      const changed = !isDeepStrictEqual(model, prior.model);
      if (input.model === undefined && changed)
        throw conflict("Conversation model changed; reload the conversation");
      if (input.reasoning === undefined && !changed) effort = prior.reasoning;
    } else {
      const title = Array.from(input.prompt.replace(/\s+/g, " ")).slice(0, 80).join("");
      conversationId = await createSession(client, ownerId, input.agentId, title);
    }
    const step: AgentStep = {
      kind: "agent",
      id: chatKey,
      session: "conversation",
      conversationId,
      agentId: input.agentId,
      prompt: input.prompt,
      ...(model && { model }),
      ...(effort && { reasoning: effort }),
      ...(input.webSearch && { webSearch: input.webSearch }),
    };
    const spec = automationSchema.parse({
      type: "agent",
      name: agent.name,
      steps: [step],
      maxTokens: agent.maxTokens,
      timeoutSeconds: agent.timeoutSeconds,
      notification: { policy: "never" },
    });
    const execution = await app.scheduler.enqueue(
      app,
      { ownerId, source: "chat", conversationId, spec },
      client,
    );
    await writeMessage(client, { ownerId, conversationId, executionId: execution.id }, "user", input.prompt, {
      model,
      reasoning: effort,
    });
    return { conversationId, executionId: execution.id };
  });
}

export async function openSession(ctx: RunContext, step: AgentStep, agentName: string) {
  if (step.session === "fresh") return { conversationId: undefined, history: [] };
  const { ownerId, automationId, id: executionId } = ctx.run;
  return whileLeased(ctx, async (client) => {
    let conversationId: string;
    if (step.session === "conversation") {
      if (!step.conversationId) throw invalid("Select a conversation");
      if (ctx.run.conversationId && ctx.run.conversationId !== step.conversationId) throw notFound();
      conversationId = step.conversationId;
      await lockConversation(client, ownerId, conversationId, step.agentId);
    } else {
      if (step.session === "job" && !automationId) throw invalid("A job session requires an automation");
      const key = step.session === "job" ? `job:${automationId}:${step.id}` : "agent";
      const title = step.session === "job" ? ctx.run.name : agentName;
      conversationId = await createSession(client, ownerId, step.agentId, title, key);
    }
    await assertIdle(client, ownerId, conversationId, executionId);
    const stepKey = ctx.key ?? chatKey;
    await writeMessage(client, { ownerId, conversationId, executionId, stepKey }, "user", step.prompt);
    const { rows } = await client.query<Pick<Message, "role" | "content">>(
      `SELECT role,content FROM messages
       WHERE owner_id=$1 AND conversation_id=$2
         AND (execution_id IS DISTINCT FROM $3 OR step_key<>$4)
       ORDER BY ${messageOrder(client)} LIMIT $5`,
      [ownerId, conversationId, executionId, stepKey, historyLimit],
    );
    return { conversationId, history: rows.reverse() };
  });
}

export async function finishSession(ctx: RunContext, conversationId: string, content: string) {
  await whileLeased(ctx, (client) =>
    writeMessage(
      client,
      { ownerId: ctx.run.ownerId, conversationId, executionId: ctx.run.id, stepKey: ctx.key },
      "assistant",
      content,
    ),
  );
}

export const registerChatRoutes: Register = (api, app) => {
  api.post("/api/chat", async (request, reply) => {
    const result = await enqueueChat(app, request.user.id, request.body);
    return reply.code(202).send(result);
  });
  api.get("/api/conversations", async (request) => {
    const { q } = pageSchema.parse(request.query);
    return page<Conversation>(
      app.db,
      `SELECT id,owner_id AS "ownerId",agent_id AS "agentId",title,model,reasoning,
        created_at AS "createdAt",updated_at AS "updatedAt" FROM conversations
       WHERE owner_id=$1 AND title ${like(app.db)} $2 ORDER BY updated_at DESC,id`,
      [request.user.id, `%${q}%`],
      request.query,
    );
  });
  api.get("/api/conversations/:id/messages", async (request) => {
    const { id } = params.parse(request.params);
    const { q } = pageSchema.parse(request.query);
    const args = [request.user.id, id];
    const found = await app.db.query("SELECT 1 FROM conversations WHERE owner_id=$1 AND id=$2", args);
    if (!found.rowCount) throw notFound();
    return page<Message>(
      app.db,
      `SELECT id,conversation_id AS "conversationId",execution_id AS "executionId",role,content,
        created_at AS "createdAt" FROM messages WHERE owner_id=$1 AND conversation_id=$2 AND content ${like(app.db)} $3
       ORDER BY ${messageOrder(app.db)}`,
      [...args, `%${q}%`],
      request.query,
    );
  });
  api.delete("/api/conversations/:id", async (request, reply) => {
    const { id } = params.parse(request.params);
    const ownerId = request.user.id;
    await transaction(app.db, async (client) => {
      await lockConversation(client, ownerId, id);
      await assertIdle(client, ownerId, id);
      await client.query("DELETE FROM conversations WHERE owner_id=$1 AND id=$2", [ownerId, id]);
      await audit(client, ownerId, "conversation.deleted", id);
    });
    return reply.code(204).send();
  });
};
