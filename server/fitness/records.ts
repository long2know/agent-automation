import { id, name, pageSchema, type SyncRecord } from "../../shared/index.js";
import type { App, Db } from "../core.js";
import { audit, like, sql, transaction } from "../db.js";
import { conflict, notFound } from "../errors.js";
import { page } from "../pages.js";
import { endurain } from "./endurain.js";
import { accounts, lockIdentity } from "./identifiers.js";

export const historySchema = pageSchema.extend({
  sourceId: id.optional(),
  destinationId: id.optional(),
  status: name.optional(),
});

function columns(db: Db) {
  const updatedAt = sql(
    db,
    `to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    "CAST(updated_at AS text)",
  );
  return `id,source_id AS "sourceId",destination_id AS "destinationId",strava_id AS "stravaId",
    title,activity_id AS "activityId",job_id AS "jobId",status,error,attempts,${updatedAt} AS "updatedAt"`;
}

export function runningExecution(db: Db) {
  return `EXISTS (SELECT 1 FROM executions e WHERE e.id=r.execution_id AND e.owner_id=r.owner_id
    AND e.status='running' AND e.lease_until>clock_timestamp()) AS ${sql(db, "running", '"bool:running"')}`;
}

export function artifactExpiry(db: Db, days: string) {
  return sql(db, `now()+${days}*interval '1 day'`, `time_add(now(),${days}*86400000)`);
}

export async function records(db: Db, ownerId: string, query: unknown) {
  const filters = historySchema.parse(query);
  const match = like(db);
  return page<SyncRecord>(
    db,
    `SELECT ${columns(db)} FROM sync_records
    WHERE owner_id=$1 AND (source_id=$2 OR $2 IS NULL)
      AND (destination_id=$3 OR $3 IS NULL) AND (status=$4 OR $4 IS NULL)
      AND (title ${match} $5 OR strava_id LIKE $5 OR job_id ${match} $5 OR activity_id ${match} $5)
    ORDER BY updated_at DESC,id`,
    [ownerId, filters.sourceId, filters.destinationId, filters.status, `%${filters.q}%`],
    filters,
  );
}

export async function importStatus(db: Db, ownerId: string, destinationId: string, jobId: string) {
  const { rows } = await db.query<SyncRecord>(
    `SELECT ${columns(db)} FROM sync_records WHERE owner_id=$1 AND destination_id=$2 AND job_id=$3`,
    [ownerId, destinationId, jobId],
  );
  if (rows.length !== 1) throw notFound();
  return rows[0];
}

export async function reconcile(
  app: App,
  ownerId: string,
  recordId: string,
  activityId: string,
  signal: AbortSignal,
): Promise<SyncRecord> {
  const { rows } = await app.db.query<
    SyncRecord & {
      sourceAccount: string;
      destinationAccount: string;
      running: boolean;
    }
  >(
    `SELECT ${columns(app.db)},source_account AS "sourceAccount",destination_account AS "destinationAccount",
       ${runningExecution(app.db)}
     FROM sync_records r WHERE r.owner_id=$1 AND r.id=$2`,
    [ownerId, recordId],
  );
  const record = rows[0];
  if (!record) throw notFound();
  if (record.running || record.status === "completed") throw conflict("This record is active or completed");
  const [source, destination] = await Promise.all([
    app.connections.get(ownerId, record.sourceId, "strava"),
    app.connections.get(ownerId, record.destinationId, "endurain"),
  ]);
  const scope = accounts(ownerId, source, destination);
  if (
    scope.sourceAccount !== record.sourceAccount ||
    scope.destinationAccount !== record.destinationAccount
  ) {
    throw conflict("Restore the original synchronization accounts");
  }
  if (!(await endurain(app, destination, signal).matches(activityId, record.stravaId))) {
    throw conflict("The selected activity has no matching Strava identifier or private source link");
  }
  return transaction(app.db, async (client) => {
    await lockIdentity(client, ownerId, scope.destinationAccount, activityId);
    const result = await client.query<SyncRecord>(
      `UPDATE sync_records SET activity_id=$3,error=NULL,updated_at=now(),
         job_id=CASE WHEN status='needs_reconciliation' THEN NULL ELSE job_id END,
         job_route=CASE WHEN status='needs_reconciliation' THEN NULL ELSE job_route END,
         status=CASE WHEN status='migrated' THEN status ELSE 'imported' END
       WHERE owner_id=$1 AND id=$2 AND attempts=$4 AND status=$5
         AND activity_id IS NOT DISTINCT FROM $6
         AND NOT EXISTS (SELECT 1 FROM sync_records
           WHERE owner_id=$1 AND destination_account=$7 AND lower(activity_id)=$3 AND id<>$2 AND status<>'needs_reconciliation')
       RETURNING ${columns(client)}`,
      [
        ownerId,
        recordId,
        activityId,
        record.attempts,
        record.status,
        record.activityId,
        scope.destinationAccount,
      ],
    );
    if (!result.rows[0]) throw conflict("The record changed or this Endurain activity is already linked");
    await audit(client, ownerId, "fitness.reconciled", recordId);
    return result.rows[0];
  });
}
