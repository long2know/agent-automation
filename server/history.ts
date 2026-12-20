import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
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
        cached_tokens AS "cachedTokens",cost::float8,limits,tool_calls AS "toolCalls",duration_ms AS "durationMs"
      FROM usage_records WHERE owner_id=$1 AND execution_id=$2 ORDER BY created_at`,
      args,
    ),
  ]);
  return { ...rows[0], steps: steps.rows, usage: usage.rows };
}

async function events(app: App, ownerId: string, runId: string, after: string) {
  const { rows } = await app.db.query<{ terminal: boolean; events: ExecutionEvent[] }>(
    `
    SELECT e.status IN ('succeeded','failed','cancelled') AS terminal,
      COALESCE((SELECT json_agg(item) FROM (
        SELECT v.id::text, v.execution_id AS "executionId",v.type,v.message,v.data,v.created_at AS "createdAt"
        FROM execution_events v WHERE v.execution_id=e.id AND v.id>$3
        ORDER BY v.id LIMIT $4
      ) item),'[]') AS events
    FROM executions e JOIN users u ON e.owner_id=u.id WHERE e.owner_id=$1 AND e.id=$2 AND u.enabled`,
    [ownerId, runId, after, batchSize],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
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
  const [counts, recent, upcoming, connections, workers, history, usage] = await Promise.all([
    app.db.query<Counts>(
      `
      WITH today AS (SELECT date_trunc('day', now(), $2) AS start)
      SELECT
        (SELECT count(*)::int FROM automations WHERE owner_id=$1 AND enabled) AS active,
        count(*) FILTER (WHERE status='running')::int AS running,
        count(*) FILTER (WHERE status='succeeded' AND finished_at >= (SELECT start FROM today))::int AS succeeded,
        count(*) FILTER (WHERE status='failed' AND finished_at >= (SELECT start FROM today))::int AS failed,
        (SELECT count(*)::int FROM approvals WHERE owner_id=$1 AND status='pending' AND expires_at>now()) AS pending,
        (SELECT count(*)::int FROM sync_records WHERE owner_id=$1 AND lower(status)='completed') AS synchronized,
        (SELECT CASE WHEN bool_and(input_tokens IS NOT NULL AND output_tokens IS NOT NULL)
          THEN sum(input_tokens::bigint+output_tokens)::float8 END FROM usage_records
          WHERE owner_id=$1 AND created_at >= (SELECT start FROM today)) AS tokens,
        (SELECT CASE WHEN bool_and(cost IS NOT NULL) THEN sum(cost)::float8 END FROM usage_records
          WHERE owner_id=$1 AND created_at >= (SELECT start FROM today)) AS cost
      FROM executions WHERE owner_id=$1`,
      [ownerId, timezone],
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
    >(`SELECT id,last_seen AS "lastSeen",last_seen>now()-interval '30 seconds' AS healthy
      FROM workers ORDER BY last_seen DESC LIMIT 10`),
    app.db.query<Dashboard["history"][number]>(
      `
      WITH days AS (SELECT (now() AT TIME ZONE $2)::date-g AS day FROM generate_series(0,13) g)
      SELECT d.day::text, count(*) FILTER (WHERE e.status='succeeded')::int AS succeeded,
        count(*) FILTER (WHERE e.status='failed')::int AS failed FROM days d
      LEFT JOIN executions e ON e.owner_id=$1 AND (e.finished_at AT TIME ZONE $2)::date=d.day
      GROUP BY d.day ORDER BY d.day`,
      [ownerId, timezone],
    ),
    app.db.query<Dashboard["usage"][number]>(
      `
      SELECT model,CASE WHEN bool_and(input_tokens IS NOT NULL AND output_tokens IS NOT NULL)
        THEN sum(input_tokens::bigint+output_tokens)::float8 END AS tokens,
        CASE WHEN bool_and(cost IS NOT NULL) THEN sum(cost)::float8 END AS cost,count(*)::int AS calls
      FROM usage_records WHERE owner_id=$1 AND created_at>=now()-interval '14 days'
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
      `SELECT ${runColumns} FROM executions WHERE owner_id=$1 AND name ILIKE $2
      AND ($3::text IS NULL OR status=$3) AND ($4::uuid IS NULL OR automation_id=$4)
      AND ($5::uuid IS NULL OR conversation_id=$5) ORDER BY created_at DESC,id`,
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
