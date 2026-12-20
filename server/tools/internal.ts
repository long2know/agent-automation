import { z } from "zod";
import {
  connectionConfig,
  type Effect,
  executionStatus,
  id,
  type Manifest,
  name,
  originSchema,
  type ToolDefinition,
} from "../../shared/index.js";
import type { NativeConnector } from "../core.js";
import { isSqlite, like, lock } from "../db.js";
import { conflict, invalid, notFound } from "../errors.js";
import { page } from "../pages.js";
import { whileLeased } from "../workflow/progress.js";
import { testWebhook } from "./remote.js";

const inputSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { io: "input" });

function operation(
  name: string,
  description: string,
  effect: Effect,
  input: z.ZodType,
  output: z.ZodType,
): ToolDefinition {
  return { name, description, effect, inputSchema: inputSchema(input), outputSchema: z.toJSONSchema(output) };
}

function local(
  id: string,
  name: string,
  description: string,
  icon: string,
  tools: ToolDefinition[],
): Manifest {
  return {
    id,
    name,
    description,
    icon,
    tools,
    version: "1.0.0",
    authentication: ["session"],
    configurationSchema: inputSchema(z.strictObject({})),
    capabilities: tools.map((tool) => tool.name),
    rateLimit: "Execution budgets and worker concurrency limits",
  };
}

const listInput = z.strictObject({
  q: z.string().trim().max(120).default(""),
  limit: z.int().min(1).max(100).default(20),
  offset: z.int().min(0).max(10_000_000).default(0),
});
const pageOf = (item: z.ZodType) => z.strictObject({ items: z.array(item), total: z.int().nonnegative() });
const target = z.strictObject({ automationId: id });
const time = z.iso.datetime({ offset: true });
const summary = z.strictObject({
  id,
  name,
  enabled: z.boolean(),
  nextRun: time.nullable(),
  lastRun: time.nullable(),
  lastStatus: executionStatus.nullable(),
  lastDurationMs: z.int().nonnegative().nullable(),
});
const columns = `id,name,enabled,next_run AS "nextRun",last_run AS "lastRun",
  last_status AS "lastStatus",last_duration_ms AS "lastDurationMs"`;

const automations: NativeConnector = {
  manifest: local("automations", "Automations", "Inspect and start your automations.", "CalendarClock", [
    operation("automations.list", "Find automations by name.", "read", listInput, pageOf(summary)),
    operation("automations.getStatus", "Get schedule and last execution status.", "read", target, summary),
    operation(
      "automations.run",
      "Queue an automation after human approval.",
      "admin",
      target,
      z.strictObject({ executionId: id }),
    ),
  ]),
  async execute(ctx, call) {
    const { app, run } = ctx;
    if (call.name === "automations.list") {
      const input = listInput.parse(call.input);
      return page(
        app.db,
        `SELECT ${columns} FROM automations WHERE owner_id=$1 AND name ${like(app.db)} $2 ORDER BY name,id`,
        [run.ownerId, `%${input.q}%`],
        input,
      );
    }
    const { automationId } = target.parse(call.input);
    if (call.name === "automations.getStatus") {
      const { rows } = await app.db.query(`SELECT ${columns} FROM automations WHERE owner_id=$1 AND id=$2`, [
        run.ownerId,
        automationId,
      ]);
      if (!rows[0]) throw notFound();
      return rows[0];
    }
    if (call.name !== "automations.run") throw notFound();
    const ancestry = run.automationId ? [...run.ancestry, run.automationId] : run.ancestry;
    if (ancestry.includes(automationId)) throw invalid("An automation cannot start itself or an ancestor");
    return whileLeased(ctx, async (client) => {
      // Keep a concurrent edit from changing the child between approval and snapshotting.
      const target = await client.query(
        `SELECT a.id FROM automations a JOIN approvals p ON p.owner_id=a.owner_id
         WHERE a.owner_id=$1 AND a.id=$2 AND p.execution_id=$3 AND p.key=$4 AND p.status='approved'
           AND p.details->'automation'->>'revision'=CAST(a.updated_at AS text) ${lock(client, "FOR SHARE OF a")}`,
        [run.ownerId, automationId, run.id, `tool:${ctx.key}`],
      );
      if (!target.rowCount) throw conflict("The approved automation changed");
      const execution = await app.scheduler.enqueue(
        app,
        {
          ownerId: run.ownerId,
          automationId,
          source: "tool",
          ancestry,
        },
        client,
      );
      return { executionId: execution.id };
    });
  },
};

const historyInput = listInput.extend({
  automationId: id.optional(),
  status: executionStatus.optional(),
  since: time.optional(),
});
const historyItem = z.strictObject({
  id,
  name,
  automationId: id.nullable(),
  status: executionStatus,
  source: originSchema,
  dryRun: z.boolean(),
  createdAt: time,
  startedAt: time.nullable(),
  finishedAt: time.nullable(),
  error: z.string().nullable(),
});
const history: NativeConnector = {
  manifest: local(
    "history",
    "Execution history",
    "Read execution summaries without prompts or results.",
    "History",
    [
      operation(
        "history.list",
        "List recent runs, optionally filtered by status, automation and start date.",
        "read",
        historyInput,
        pageOf(historyItem),
      ),
    ],
  ),
  async execute({ app, run }, call) {
    const input = historyInput.parse(call.input);
    const since = isSqlite(app.db) && input.since ? new Date(input.since) : input.since;
    return page(
      app.db,
      `SELECT id,name,automation_id AS "automationId",status,source,dry_run AS "dryRun",
        created_at AS "createdAt",started_at AS "startedAt",finished_at AS "finishedAt",error
       FROM executions WHERE owner_id=$1 AND name ${like(app.db)} $2
         AND (automation_id=$3 OR $3 IS NULL) AND (status=$4 OR $4 IS NULL)
         AND (created_at >= $5 OR $5 IS NULL)
       ORDER BY created_at DESC,id`,
      [run.ownerId, `%${input.q}%`, input.automationId, input.status, since],
      input,
    );
  },
};

const messageInput = z.strictObject({ message: z.string().min(1).max(16000).regex(/\S/) });
const queued = z.strictObject({ queued: z.literal(true) });
const send: NativeConnector["execute"] = async (ctx, call, connection) => {
  const { app, run, key } = ctx;
  const { message } = messageInput.parse(call.input);
  await whileLeased(ctx, (client) =>
    app.notifications.send(
      app,
      {
        ownerId: run.ownerId,
        executionId: run.id,
        channelId: connection?.id,
        channelRevision: connection?.accessRevision,
        message,
        dedupKey: `tool:${run.id}:${key}`,
      },
      client,
    ),
  );
  return { queued: true };
};
const notifications: NativeConnector = {
  manifest: local("notifications", "Notifications", "Notify the execution owner.", "Alert", [
    {
      ...operation(
        "notifications.send",
        "Queue an in-app notification.",
        "communicate",
        messageInput,
        queued,
      ),
      resumable: true,
    },
  ]),
  execute: send,
};
const webhook: NativeConnector = {
  manifest: {
    ...local("webhook", "Webhook", "Deliver notifications to a configured HTTPS destination.", "Send", [
      {
        ...operation(
          "notifications.sendWebhook",
          "Queue a notification to this webhook.",
          "communicate",
          messageInput,
          queued,
        ),
        connectionKind: "webhook",
        resumable: true,
      },
    ]),
    authentication: ["none", "bearer"],
    configurationSchema: inputSchema(
      connectionConfig.pick({ endpoint: true, auth: true }).required({ endpoint: true }),
    ),
    rateLimit: "Notification outbox with bounded retries",
  },
  execute: send,
  test: testWebhook,
};

const echo = z.strictObject({ text: z.string().max(4000) });
const example: NativeConnector = {
  manifest: local("example", "Example", "A local connector for testing tool workflows.", "TextQuote", [
    operation("example.echo", "Return the supplied text unchanged.", "read", echo, echo),
  ]),
  async execute(_ctx, call) {
    return echo.parse(call.input);
  },
};

export const internalConnectors: NativeConnector[] = [automations, history, notifications, webhook, example];

// Providers expose models through the provider interface, never through credential-bearing tools.
export const serviceManifests: Manifest[] = [
  {
    ...local("azure", "Azure OpenAI", "Configured model deployments.", "Cloud", []),
    authentication: ["key", "entra"],
    configurationSchema: inputSchema(
      connectionConfig
        .pick({
          endpoint: true,
          auth: true,
          deployments: true,
          apiVersion: true,
          defaultModel: true,
        })
        .required({ endpoint: true, deployments: true }),
    ),
    capabilities: ["models", "streaming", "tool calling", "structured output"],
    rateLimit: "Deployment quotas and Retry-After",
  },
  {
    ...local("copilot", "GitHub Copilot", "GitHub device authorization and model discovery.", "Bot", []),
    authentication: ["device"],
    configurationSchema: inputSchema(connectionConfig.pick({ defaultModel: true })),
    capabilities: ["device authorization", "models", "streaming", "tool calling"],
    rateLimit: "GitHub account limits and Retry-After",
  },
  {
    ...local(
      "mcp",
      "Model Context Protocol",
      "Operator-approved Streamable HTTP servers.",
      "PlugConnected",
      [],
    ),
    authentication: ["none", "bearer"],
    configurationSchema: inputSchema(
      connectionConfig.pick({ endpoint: true, auth: true, enabledTools: true }).required({ endpoint: true }),
    ),
    capabilities: ["Streamable HTTP", "discovery", "explicit tool enablement"],
    rateLimit: "Server limits and Retry-After; no automatic replay of tool calls",
  },
];
