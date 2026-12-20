import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { DateTime } from "luxon";
import { z } from "zod";
import {
  type Automation,
  type AutomationInput,
  type Dashboard,
  type Execution,
  type ExecutionDetail,
  type ExecutionEvent,
  type ExecutionStep,
  executionStatus,
  id,
  pageSchema,
} from "../shared/index.js";
import type { App, Register } from "./core.js";
import { like, sql } from "./db.js";
import { notFound } from "./errors.js";
import { page, params } from "./pages.js";

const runColumns = `id,owner_id AS "ownerId",automation_id AS "automationId",conversation_id AS "conversationId",
  name,status,source,dry_run AS "dryRun",attempt,created_at AS "createdAt",updated_at AS "updatedAt",
  started_at AS "startedAt",finished_at AS "finishedAt",error,result`;
const filter = pageSchema.extend({
  automationId: id.optional(),
  conversationId: id.optional(),
  status: executionStatus.optional(),
});
const cursor = z.object({
  after: z
    .string()
    .regex(/^\d{1,18}$/)
    .default("0"),
});
const batchSize = 500;

async function detail(app: App, ownerId: string, runId: string): Promise<ExecutionDetail> {
  const args = [ownerId, runId];
  const { rows } = await app.db.query<Execution>(
    `SELECT ${runColumns} FROM executions WHERE owner_id=$1 AND id=$2`,
    args,
  );
  if (!rows[0]) throw notFound();
  const [steps, usage] = await Promise.all([
    app.db.query<ExecutionStep>(
      `
      SELECT key,status,input,output,error,duration_ms AS "durationMs" FROM (
        SELECT execution_id,key,status,input,output,error,duration_ms,started_at AS at FROM execution_steps
        UNION ALL
        SELECT execution_id,'tool:'||key||':'||name,status,input,output,error,duration_ms,created_at FROM tool_invocations
      ) s WHERE execution_id=(SELECT id FROM executions WHERE owner_id=$1 AND id=$2) ORDER BY at,key`,
      args,
    ),
    app.db.query<ExecutionDetail["usage"][number]>(
      `
      SELECT id,provider_id AS "providerId",model,input_tokens AS "inputTokens",output_tokens AS "outputTokens",
        cached_tokens AS "cachedTokens",CAST(cost AS double precision) AS cost,limits,tool_calls AS "toolCalls",duration_ms AS "durationMs"
      FROM usage_records WHERE owner_id=$1 AND execution_id=$2 ORDER BY created_at`,
      args,
    ),
  ]);
  return { ...rows[0], steps: steps.rows, usage: usage.rows };
}

async function events(app: App, ownerId: string, runId: string, after: string) {
  const { rows } = await app.db.query<{ terminal: boolean } & (ExecutionEvent | { id: null })>(
    `SELECT e.status IN ('succeeded','failed','cancelled') AS ${sql(app.db, "terminal", '"bool:terminal"')},
      CAST(v.id AS text) AS id,v.execution_id AS "executionId",v.type,v.message,v.data,v.created_at AS "createdAt"
    FROM executions e JOIN users u ON e.owner_id=u.id
    LEFT JOIN execution_events v ON v.execution_id=e.id AND v.id>$3
    WHERE e.owner_id=$1 AND e.id=$2 AND u.enabled ORDER BY v.id LIMIT $4`,
    [ownerId, runId, after, batchSize],
  );
  if (!rows[0]) throw notFound();
  const list: ExecutionEvent[] = [];
  for (const { terminal: _terminal, ...event } of rows) if (event.id !== null) list.push(event);
  return { terminal: rows[0].terminal, events: list };
}

async function* stream(
  app: App,
  ownerId: string,
  runId: string,
  after: string,
  initial: Awaited<ReturnType<typeof events>>,
  signal: AbortSignal,
) {
  let batch = initial;
  let heartbeat = Date.now();
  let latest = after;
  yield ": connected\n\n";
  while (!signal.aborted) {
    for (const event of batch.events) {
      yield `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
      latest = event.id;
    }
    if (batch.events.length < batchSize) {
      if (batch.terminal) {
        yield "event: end\ndata: {}\n\n";
        return;
      }
      if (Date.now() - heartbeat >= 15000) {
        yield ": keepalive\n\n";
        heartbeat = Date.now();
      }
      await sleep(500);
    }
    if (!signal.aborted) batch = await events(app, ownerId, runId, latest);
  }
}

type JobSummary = Pick<
  Automation,
  "id" | "ownerId" | "createdAt" | "updatedAt" | "nextRun" | "lastRun" | "lastStatus" | "lastDurationMs"
> & { spec: AutomationInput };
type Counts = Pick<
  Dashboard,
  "active" | "running" | "succeeded" | "failed" | "pending" | "synchronized" | "tokens" | "cost"
>;

async function dashboard(app: App, ownerId: string, timezone: string): Promise<Dashboard> {
  const today = DateTime.now().setZone(timezone).startOf("day");
  // Calendar days have different UTC durations across daylight-saving transitions.
  const days = Array.from({ length: 14 }, (_, i) => {
    const date = today.minus({ days: 13 - i });
    return { day: date.toISODate(), start_at: date.toJSDate(), end_at: date.plus({ days: 1 }).toJSDate() };
  });
  const ranges = sql(
    app.db,
    "SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(day text,start_at timestamptz,end_at timestamptz)",
    "SELECT value->>'day' AS day,value->>'start_at' AS start_at,value->>'end_at' AS end_at FROM json_each($2)",
  );
  const tokens = `CASE WHEN count(*)=count(input_tokens) AND count(*)=count(output_tokens)
    THEN CAST(sum(input_tokens)+sum(output_tokens) AS double precision) END`;
  const cost = "CASE WHEN count(*)=count(cost) THEN CAST(sum(cost) AS double precision) END";
  const [counts, recent, upcoming, connections, workers, history, usage] = await Promise.all([
    app.db.query<Counts>(
      `SELECT
        (SELECT CAST(count(*) AS int) FROM automations WHERE owner_id=$1 AND enabled) AS active,
        CAST(count(*) FILTER (WHERE status='running') AS int) AS running,
        CAST(count(*) FILTER (WHERE status='succeeded' AND finished_at >= $2) AS int) AS succeeded,
        CAST(count(*) FILTER (WHERE status='failed' AND finished_at >= $2) AS int) AS failed,
        (SELECT CAST(count(*) AS int) FROM approvals WHERE owner_id=$1 AND status='pending' AND expires_at>now()) AS pending,
        (SELECT CAST(count(*) AS int) FROM sync_records WHERE owner_id=$1 AND lower(status)='completed') AS synchronized,
        (SELECT ${tokens} FROM usage_records WHERE owner_id=$1 AND created_at >= $2) AS tokens,
        (SELECT ${cost} FROM usage_records WHERE owner_id=$1 AND created_at >= $2) AS cost
      FROM executions WHERE owner_id=$1`,
      [ownerId, today.toJSDate()],
    ),
    app.db.query<Execution>(
      `SELECT ${runColumns} FROM executions WHERE owner_id=$1
      ORDER BY (status='running') DESC,created_at DESC LIMIT 10`,
      [ownerId],
    ),
    app.db.query<JobSummary>(
      `SELECT id,owner_id AS "ownerId",spec,next_run AS "nextRun",last_run AS "lastRun",
      last_status AS "lastStatus",last_duration_ms AS "lastDurationMs",created_at AS "createdAt",updated_at AS "updatedAt"
      FROM automations WHERE owner_id=$1 AND enabled AND next_run IS NOT NULL ORDER BY next_run LIMIT 8`,
      [ownerId],
    ),
    app.connections.list(ownerId),
    app.db.query<
      Dashboard["workers"][number]
    >(`SELECT id,last_seen AS "lastSeen",last_seen>${sql(app.db, "now()-interval '30 seconds' AS healthy", 'time_add(now(),-30000) AS "bool:healthy"')}
      FROM workers ORDER BY last_seen DESC LIMIT 10`),
    app.db.query<Dashboard["history"][number]>(
      `
      WITH days AS (${ranges})
      SELECT d.day, CAST(count(*) FILTER (WHERE e.status='succeeded') AS int) AS succeeded,
        CAST(count(*) FILTER (WHERE e.status='failed') AS int) AS failed FROM days d
      LEFT JOIN executions e ON e.owner_id=$1 AND e.finished_at>=d.start_at AND e.finished_at<d.end_at
      GROUP BY d.day ORDER BY d.day`,
      [ownerId, JSON.stringify(days)],
    ),
    app.db.query<Dashboard["usage"][number]>(
      `
      SELECT model,${tokens} AS tokens,${cost} AS cost,CAST(count(*) AS int) AS calls
      FROM usage_records WHERE owner_id=$1 AND created_at>=${sql(app.db, "now()-interval '14 days'", "time_add(now(),-14*86400000)")}
      GROUP BY model ORDER BY calls DESC LIMIT 20`,
      [ownerId],
    ),
  ]);
  return {
    ...counts.rows[0],
    recent: recent.rows,
    upcoming: upcoming.rows.map(({ spec, ...job }) => ({ ...spec, ...job })),
    attention: connections.filter((c) => ["authorization", "error", "disconnected"].includes(c.status))
      .length,
    connections,
    workers: workers.rows,
    history: history.rows,
    usage: usage.rows,
  };
}

export const registerHistory: Register = (api, app) => {
  api.get("/api/dashboard", (request) => dashboard(app, request.user.id, request.user.settings.timezone));
  api.get("/api/executions", (request) => {
    const { q, status, automationId, conversationId } = filter.parse(request.query);
    return page<Execution>(
      app.db,
      `SELECT ${runColumns} FROM executions WHERE owner_id=$1 AND name ${like(app.db)} $2
      AND (status=$3 OR $3 IS NULL) AND (automation_id=$4 OR $4 IS NULL)
      AND (conversation_id=$5 OR $5 IS NULL) ORDER BY created_at DESC,id`,
      [request.user.id, `%${q}%`, status, automationId, conversationId],
      request.query,
    );
  });
  api.get("/api/executions/:id", (request) => detail(app, request.user.id, params.parse(request.params).id));
  api.post("/api/executions/:id/cancel", async (request, reply) => {
    await app.scheduler.cancel(app, request.user.id, params.parse(request.params).id);
    return reply.code(204).send();
  });
  api.get("/api/executions/:id/events", async (request) => {
    const { after } = cursor.parse(request.query);
    return (await events(app, request.user.id, params.parse(request.params).id, after)).events;
  });
  api.get("/api/executions/:id/stream", async (request, reply) => {
    const { id } = params.parse(request.params);
    const { after } = cursor.parse(request.query);
    const start = await events(app, request.user.id, id, after);
    const controller = new AbortController();
    reply.raw.once("close", () => controller.abort());
    reply.header("X-Accel-Buffering", "no").type("text/event-stream; charset=utf-8");
    return reply.send(
      Readable.from(stream(app, request.user.id, id, after, start, controller.signal), { objectMode: false }),
    );
  });
};
