import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { pageSchema, triggerSchema } from "../../shared/index.js";
import type { App, DbClient, Register } from "../core.js";
import { audit, like, lock, sql, transaction } from "../db.js";
import { conflict, notFound } from "../errors.js";
import { page, params } from "../pages.js";
import { checkAgents, checkConnections, checkDependency, parseAutomation } from "./references.js";
import { type AutomationRow, toAutomation } from "./rows.js";
import { initialRun, previewSchedule } from "./schedule.js";

const runInput = z.strictObject({ dryRun: z.boolean().default(false) });
const listFilter = pageSchema.extend({ scope: z.literal("workflows").optional() });

// Approvals bind to this revision. Two edits in one SQLite millisecond must differ.
const revision = (db: DbClient) =>
  sql(db, "clock_timestamp()", "greatest(clock_timestamp(),time_add(updated_at,1))");

async function lockAutomation(client: DbClient, ownerId: string, id: string) {
  const { rows } = await client.query<AutomationRow>(
    `SELECT * FROM automations WHERE owner_id=$1 AND id=$2 ${lock(client)}`,
    [ownerId, id],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
}

async function clearOccurrences(client: DbClient, previous: AutomationRow) {
  if (previous.spec.trigger.type !== "completion") return;
  // Deferred occurrences belong to the old definition, not a newly edited action or trigger.
  await client.query("DELETE FROM completion_occurrences WHERE owner_id=$1 AND automation_id=$2", [
    previous.owner_id,
    previous.id,
  ]);
}

async function pause(app: App, ownerId: string, id: string) {
  return transaction(app.db, async (client) => {
    const previous = await lockAutomation(client, ownerId, id);
    if (!previous.spec.enabled) return toAutomation(previous);
    // Never require the referenced services to be available just to disable a job.
    // A one-time schedule needs its existing cursor to distinguish pending from consumed.
    const paused = sql(
      client,
      "jsonb_set(spec,'{enabled}','false')",
      "json_set(spec,'$.enabled',json('false'))",
    );
    const { rows } = await client.query<AutomationRow>(
      `UPDATE automations SET spec=${paused},updated_at=${revision(client)},
         next_run=CASE WHEN spec->'trigger'->>'type'='once' THEN next_run END
       WHERE owner_id=$1 AND id=$2 RETURNING *`,
      [ownerId, id],
    );
    await clearOccurrences(client, previous);
    await audit(client, ownerId, "automation.paused", id);
    return toAutomation(rows[0]);
  });
}

async function save(app: App, ownerId: string, body: unknown, existingId?: string) {
  const spec = parseAutomation(body);
  const id = existingId ?? randomUUID();
  await checkConnections(app, ownerId, spec);
  return transaction(app.db, async (client) => {
    // Serialize graph edits even if two new edges would touch different rows.
    const owner = await client.query<{ now: Date }>(
      `SELECT now() AS ${sql(client, "now", '"date:now"')} FROM users WHERE id=$1 AND enabled
       ${lock(client, "FOR NO KEY UPDATE")}`,
      [ownerId],
    );
    if (!owner.rowCount) throw notFound();
    const previous = existingId ? await lockAutomation(client, ownerId, id) : undefined;
    const next = initialRun(spec, owner.rows[0].now, previous);
    const afterId = spec.trigger.afterId;
    if (afterId) await checkDependency(client, ownerId, id, afterId);
    await checkAgents(client, ownerId, spec);
    if (previous && !isDeepStrictEqual(previous.spec, spec)) await clearOccurrences(client, previous);
    const statement = existingId
      ? `UPDATE automations SET spec=$3,after_id=$4,next_run=$5,updated_at=${revision(client)} WHERE owner_id=$1 AND id=$2`
      : `INSERT INTO automations (owner_id,id,spec,after_id,next_run) VALUES ($1,$2,$3,$4,$5)`;
    const { rows } = await client.query<AutomationRow>(`${statement} RETURNING *`, [
      ownerId,
      id,
      spec,
      afterId,
      next,
    ]);
    await audit(client, ownerId, existingId ? "automation.updated" : "automation.created", id);
    return toAutomation(rows[0]);
  });
}

export const registerAutomationRoutes: Register = (api, app) => {
  const base = "/api/automations";
  api.get(base, async (request) => {
    const { q, scope } = listFilter.parse(request.query);
    const result = await page<AutomationRow>(
      app.db,
      `SELECT * FROM automations WHERE owner_id=$1 AND name ${like(app.db)} $2
       AND (NOT $3 OR spec->>'type'='workflow' OR ${sql(app.db, "jsonb_array_length", "json_array_length")}(spec->'steps')>1)
       ORDER BY updated_at DESC,id`,
      [request.user.id, `%${q}%`, scope === "workflows"],
      request.query,
    );
    return { ...result, items: result.items.map(toAutomation) };
  });
  api.get(`${base}/:id`, async (request) => {
    const { rows } = await app.db.query<AutomationRow>(
      "SELECT * FROM automations WHERE owner_id=$1 AND id=$2",
      [request.user.id, params.parse(request.params).id],
    );
    if (!rows[0]) throw notFound();
    return toAutomation(rows[0]);
  });
  api.post(base, async (request, reply) => {
    const resource = await save(app, request.user.id, request.body);
    return reply.code(201).send(resource);
  });
  api.put(`${base}/:id`, (request) =>
    save(app, request.user.id, request.body, params.parse(request.params).id),
  );
  api.post(`${base}/:id/pause`, (request) => pause(app, request.user.id, params.parse(request.params).id));
  api.delete(`${base}/:id`, async (request, reply) => {
    const { id } = params.parse(request.params);
    const ownerId = request.user.id;
    await transaction(app.db, async (client) => {
      const args = [ownerId, id];
      const owned = await client.query(
        `SELECT 1 FROM automations WHERE owner_id=$1 AND id=$2 ${lock(client)}`,
        args,
      );
      if (!owned.rowCount) throw notFound();
      const used = await client.query(
        `SELECT 1 FROM executions WHERE owner_id=$1 AND automation_id=$2 AND finished_at IS NULL
         UNION ALL SELECT 1 FROM automations WHERE owner_id=$1 AND after_id=$2 LIMIT 1`,
        args,
      );
      if (used.rowCount) throw conflict("Finish active runs and remove dependent triggers first");
      await client.query("DELETE FROM automations WHERE owner_id=$1 AND id=$2", args);
      await audit(client, ownerId, "automation.deleted", id);
    });
    return reply.code(204).send();
  });
  for (const source of ["manual", "webhook"] as const) {
    api.post(`${base}/:id/${source === "manual" ? "run" : "webhook"}`, async (request, reply) => {
      const { dryRun } = runInput.parse(request.body ?? {});
      const execution = await app.scheduler.enqueue(app, {
        ownerId: request.user.id,
        automationId: params.parse(request.params).id,
        source,
        dryRun,
      });
      return reply.code(202).send(execution);
    });
  }
  api.post("/api/schedules/preview", async (request) => previewSchedule(triggerSchema.parse(request.body)));
};
