import { type AutomationInput, automationSchema, id, type ModelRef } from "../../shared/index.js";
import { verifyModel } from "../connections.js";
import type { App, DbClient } from "../core.js";
import { sql } from "../db.js";
import { invalid, notFound } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";

export function parseAutomation(body: unknown): AutomationInput {
  assertSafeData(body);
  return automationSchema.parse(body);
}

export async function checkConnections(app: App, ownerId: string, spec: AutomationInput) {
  const connections = new Set<string>();
  const channels = new Set<string>();
  const models = new Map<string, ModelRef>();
  if (spec.notification.channelId) channels.add(spec.notification.channelId);
  for (const step of spec.steps) {
    if ("connectionId" in step && step.connectionId) connections.add(step.connectionId);
    if (step.kind === "agent" && step.model) {
      models.set(`${step.model.providerId}:${step.model.model}`, step.model);
    }
    if (step.kind === "notify" && step.channelId) channels.add(step.channelId);
    if (step.kind === "tool") {
      const destination = id.safeParse(step.input.destinationId);
      if (destination.success) connections.add(destination.data);
    }
  }
  for (const model of models.values()) await verifyModel(app, ownerId, model);
  if (!connections.size && !channels.size) return;
  const allowed = new Map((await app.connections.list(ownerId)).map((c) => [c.id, c.kind]));
  for (const connection of connections) if (!allowed.has(connection)) throw notFound();
  for (const channel of channels) {
    if (!allowed.has(channel)) throw notFound();
    if (allowed.get(channel) !== "webhook") throw invalid("Choose a notification channel");
  }
}

export async function checkAgents(client: DbClient, ownerId: string, spec: AutomationInput) {
  const agents = spec.steps.filter((step) => step.kind === "agent");
  if (!agents.length) return;
  if (agents.some((step) => step.session === "conversation" && !step.conversationId)) {
    throw invalid("Choose a conversation to continue");
  }
  const references = sql(
    client,
    "unnest($2::uuid[], $3::uuid[]) ref(agent_id,conversation_id)",
    "(SELECT value AS agent_id, $3->>key AS conversation_id FROM json_each($2)) ref",
  );
  const { rowCount } = await client.query(
    `SELECT 1 FROM ${references}
     JOIN agents a ON a.id=ref.agent_id AND a.owner_id=$1
     LEFT JOIN conversations c ON c.id=ref.conversation_id AND c.owner_id=$1 AND c.agent_id=a.id
     WHERE ref.conversation_id IS NULL OR c.id IS NOT NULL`,
    [ownerId, agents.map((step) => step.agentId), agents.map((step) => step.conversationId)],
  );
  if (rowCount !== agents.length) throw notFound();
}

export async function checkDependency(client: DbClient, ownerId: string, id: string, afterId: string) {
  const { rows } = await client.query<{ cycle: boolean }>(
    `WITH RECURSIVE predecessors AS (
       SELECT id,after_id FROM automations WHERE owner_id=$1 AND id=$2
       UNION
       SELECT a.id,a.after_id FROM automations a JOIN predecessors p ON p.after_id=a.id
       WHERE a.owner_id=$1
     ) SELECT id=$3 AS ${sql(client, "cycle", '"bool:cycle"')} FROM predecessors`,
    [ownerId, afterId, id],
  );
  if (!rows.length) throw notFound();
  if (rows.some((row) => row.cycle)) throw invalid("Automation dependencies cannot form a cycle");
}
