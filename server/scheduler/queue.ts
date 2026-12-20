import type { AutomationInput } from "../../shared/index.js";
import type { DbClient, Enqueue, Scheduler } from "../core.js";
import { audit, inList, isSqlite, lock, sql, transaction } from "../db.js";
import { conflict, invalid, notFound } from "../errors.js";
import { checkAgents, checkConnections, parseAutomation } from "./references.js";
import { type ExecutionRow, toExecution } from "./rows.js";
import { advanceSchedule, completionAction } from "./schedule.js";

type Snapshot = Enqueue & { spec: AutomationInput };

async function queue(client: DbClient, requests: Snapshot[]) {
  if (!requests.length) return [];
  // The partial unique indexes arbitrate races across all trigger sources, including chat.
  const insert = `INSERT INTO executions (owner_id,automation_id,conversation_id,spec,source,dry_run,ancestry,priority)`;
  if (isSqlite(client)) {
    const { rows } = await client.query<ExecutionRow>(
      `${insert}
       SELECT value->>'ownerId',value->>'automationId',value->>'conversationId',value->'spec',
              value->>'source',coalesce(value->>'dryRun',false),coalesce(value->>'ancestry','[]'),
              value->'spec'->>'priority'
       FROM json_each($1) WHERE true
       ON CONFLICT DO NOTHING RETURNING *`,
      [requests],
    );
    // SQLite cannot feed RETURNING into a second write. Record only accepted runs in this transaction.
    if (rows.length) {
      await client.query(
        `INSERT INTO execution_events (execution_id,type,message)
         SELECT value,'queued','Execution queued' FROM json_each($1)`,
        [rows.map((row) => row.id)],
      );
    }
    return rows;
  }
  const { rows } = await client.query<ExecutionRow>(
    `WITH queued AS (
       ${insert}
       SELECT "ownerId","automationId","conversationId",spec,source,coalesce("dryRun",false),
              coalesce(ancestry,'{}'),(spec->>'priority')::int
       FROM jsonb_to_recordset($1) AS r("ownerId" uuid,"automationId" uuid,"conversationId" uuid,
         spec jsonb,source text,"dryRun" boolean,ancestry uuid[])
       ON CONFLICT DO NOTHING RETURNING *
     ), events AS (
       INSERT INTO execution_events (execution_id,type,message)
       SELECT id,'queued','Execution queued' FROM queued
     ) SELECT * FROM queued`,
    [JSON.stringify(requests)],
  );
  return rows;
}

export const enqueue: Scheduler["enqueue"] = async (app, request, client) => {
  const { ownerId, automationId, conversationId, source } = request;
  // Internal jobs can contain optional properties set to undefined. Validate their stored JSON shape.
  const inline = automationId ? undefined : parseAutomation(JSON.parse(JSON.stringify(request.spec ?? null)));
  if (inline) {
    // Chat resolves its model before opening the caller-owned transaction.
    if (!client || source !== "chat") await checkConnections(app, ownerId, inline);
  }
  const work = async (db: DbClient) => {
    const owner = await db.query(`SELECT id FROM users WHERE id=$1 AND enabled ${lock(db, "FOR SHARE")}`, [
      ownerId,
    ]);
    if (!owner.rowCount) throw notFound();
    let spec = inline;
    if (automationId) {
      const { rows } = await db.query<{ spec: AutomationInput }>(
        `SELECT spec FROM automations WHERE owner_id=$1 AND id=$2 ${lock(db, "FOR KEY SHARE")}`,
        [ownerId, automationId],
      );
      if (!rows[0]) throw notFound();
      spec = rows[0].spec;
      if (request.ancestry?.includes(automationId)) throw invalid("Circular automation dependency");
    }
    if (!spec) throw invalid("An automation is required");
    if (source === "webhook" && (!automationId || spec.trigger.type !== "webhook")) throw notFound();
    if (source !== "manual" && !spec.enabled) throw conflict("Automation is paused");
    if (conversationId) {
      const exists = await db.query("SELECT 1 FROM conversations WHERE owner_id=$1 AND id=$2", [
        ownerId,
        conversationId,
      ]);
      if (!exists.rowCount) throw notFound();
    }
    await checkAgents(db, ownerId, spec);
    const [row] = await queue(db, [{ ...request, spec }]);
    if (!row) throw conflict("An execution is already active");
    if (automationId) {
      await audit(db, ownerId, "automation.run", automationId, {
        executionId: row.id,
        source,
        dryRun: row.dry_run,
      });
    }
    return toExecution(row);
  };
  return client ? work(client) : transaction(app.db, work);
};

interface Due {
  owner_id: string;
  id: string;
  spec: AutomationInput;
  next_run: Date;
  now: Date;
  active: boolean;
}

export const tick: Scheduler["tick"] = async (app) => {
  await transaction(app.db, async (client) => {
    await drainCompletions(client);
    const { rows } = await client.query<Due>(
      `SELECT a.owner_id,a.id,a.spec,a.next_run,now() AS ${sql(client, "now", '"date:now"')},
         e.id IS NOT NULL AS ${sql(client, "active", '"bool:active"')}
       FROM automations a JOIN users u ON u.id=a.owner_id AND u.enabled
       LEFT JOIN executions e ON e.automation_id=a.id AND e.owner_id=a.owner_id
         AND e.status IN ('queued','running','waiting','approval')
       WHERE a.enabled AND a.next_run<=now()
         AND (e.id IS NULL OR a.spec->'trigger'->>'missed'='skip')
       ORDER BY a.next_run,a.id LIMIT 50
       ${lock(client, "FOR NO KEY UPDATE OF a SKIP LOCKED FOR SHARE OF u SKIP LOCKED")}`,
    );
    if (!rows.length) return;
    const due = rows.map((job) => ({
      ...job,
      ...advanceSchedule(job.spec.trigger, job.next_run, job.now),
    }));
    const queued = await queue(
      client,
      due
        .filter((job) => job.enqueue && !job.active)
        .map((job) => ({
          ownerId: job.owner_id,
          automationId: job.id,
          spec: job.spec,
          source: "schedule",
        })),
    );
    const ids = new Set(queued.map((run) => run.automation_id));
    const advanced = due.filter((job) => ids.has(job.id) || job.spec.trigger.missed === "skip");
    if (!advanced.length) return;
    const batch = sql(
      client,
      "unnest($1::uuid[],$2::uuid[],$3::timestamptz[]) batch(owner_id,id,next_run)",
      "(SELECT value AS owner_id,$2->>key AS id,$3->>key AS next_run FROM json_each($1)) batch",
    );
    await client.query(
      `UPDATE automations AS a SET next_run=batch.next_run FROM ${batch}
       WHERE a.owner_id=batch.owner_id AND a.id=batch.id`,
      [advanced.map((job) => job.owner_id), advanced.map((job) => job.id), advanced.map((job) => job.next)],
    );
  });
};

interface Dependent {
  id: string;
  spec: AutomationInput;
  active: boolean;
  pending: boolean;
}

export async function enqueueDependents(client: DbClient, run: ExecutionRow) {
  if (!run.automation_id || run.dry_run || run.status !== "succeeded") return;
  const ancestry = [...run.ancestry, run.automation_id];
  const { rows } = await client.query<Dependent>(
    `SELECT a.id,a.spec,
       EXISTS (SELECT 1 FROM executions e WHERE e.owner_id=a.owner_id AND e.automation_id=a.id
         AND e.status IN ('queued','running','waiting','approval')) AS ${sql(client, "active", '"bool:active"')},
       EXISTS (SELECT 1 FROM completion_occurrences o WHERE o.owner_id=a.owner_id
         AND o.automation_id=a.id AND o.after_id=a.after_id) AS ${sql(client, "pending", '"bool:pending"')}
     FROM automations a JOIN users u ON u.id=a.owner_id AND u.enabled
     WHERE a.owner_id=$1 AND a.after_id=$2 AND a.enabled AND NOT (a.id ${inList(client, "$3")})
       AND a.spec->'trigger'->>'type'='completion'
     ORDER BY a.id ${lock(client, "FOR KEY SHARE OF a")}`,
    [run.owner_id, run.automation_id, ancestry],
  );
  const immediate = rows.filter(
    ({ spec, active, pending }) => completionAction(spec.trigger.missed, active, pending) === "queue",
  );
  const queued = await queue(
    client,
    immediate.map(({ id, spec }) => ({
      ownerId: run.owner_id,
      automationId: id,
      source: "completion",
      ancestry,
      spec,
    })),
  );
  // A competing manual enqueue may also have won the active-run index since the read.
  const accepted = new Set(queued.map((row) => row.automation_id));
  const deferred = rows.filter(
    ({ id, spec, pending }) =>
      !accepted.has(id) && completionAction(spec.trigger.missed, true, pending) === "defer",
  );
  if (deferred.length) {
    await client.query(
      `INSERT INTO completion_occurrences (owner_id,automation_id,after_id,source_execution_id,ancestry)
       SELECT $1,value,$3,$4,$5 FROM ${sql(client, "unnest($2::uuid[]) ids(value)", "json_each($2)")} WHERE true
       ON CONFLICT (automation_id,source_execution_id) DO NOTHING`,
      [run.owner_id, deferred.map(({ id }) => id), run.automation_id, run.id, ancestry],
    );
  }
}

interface Occurrence {
  id: string;
  owner_id: string;
  automation_id: string;
  spec: AutomationInput;
  ancestry: string[];
}

async function drainCompletions(client: DbClient) {
  // Only the oldest occurrence of each idle automation is eligible, even across competing ticks.
  const { rows } = await client.query<Occurrence>(
    `SELECT o.id,o.owner_id,o.automation_id,o.ancestry,a.spec
     FROM completion_occurrences o
     JOIN automations a ON a.owner_id=o.owner_id AND a.id=o.automation_id AND a.after_id=o.after_id
     JOIN users u ON u.id=o.owner_id AND u.enabled
     WHERE a.enabled AND a.spec->'trigger'->>'type'='completion'
       AND a.spec->'trigger'->>'missed'<>'skip' AND NOT (a.id ${inList(client, "o.ancestry")})
       AND NOT EXISTS (SELECT 1 FROM completion_occurrences earlier
         WHERE earlier.owner_id=o.owner_id AND earlier.automation_id=o.automation_id
           AND earlier.after_id=o.after_id AND earlier.id<o.id)
       AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.owner_id=o.owner_id AND e.automation_id=o.automation_id
         AND e.status IN ('queued','running','waiting','approval'))
     ORDER BY o.id LIMIT 50
     ${lock(client, "FOR UPDATE OF o SKIP LOCKED FOR KEY SHARE OF a SKIP LOCKED FOR SHARE OF u SKIP LOCKED")}`,
  );
  if (!rows.length) return;
  const queued = await queue(
    client,
    rows.map((row) => ({
      ownerId: row.owner_id,
      automationId: row.automation_id,
      source: "completion",
      ancestry: row.ancestry,
      spec: row.spec,
    })),
  );
  const accepted = new Set(queued.map((row) => row.automation_id));
  const consumed = rows.filter((row) => accepted.has(row.automation_id));
  if (!consumed.length) return;
  const done = sql(
    client,
    "SELECT * FROM unnest($1::uuid[],$2::bigint[])",
    "SELECT value,$2->>key FROM json_each($1)",
  );
  await client.query(`DELETE FROM completion_occurrences WHERE (owner_id,id) IN (${done})`, [
    consumed.map((row) => row.owner_id),
    consumed.map((row) => row.id),
  ]);
}
