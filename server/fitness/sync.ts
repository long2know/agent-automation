import { createHash } from "node:crypto";
import type { Activity, SyncInput, SyncResult } from "../../shared/index.js";
import type { Db, ResolvedConnection, RunContext } from "../core.js";
import { lock, sql, transaction } from "../db.js";
import { AppError, conflict, forbidden, ToolFailure } from "../errors.js";
import { whileLeased } from "../workflow/progress.js";
import type { Endurain, ImportJob } from "./contracts.js";
import { advanceCursor, readSource } from "./discovery.js";
import { endurain } from "./endurain.js";
import { prepareFile } from "./files.js";
import { type Accounts, accounts, importKey, lockAccounts } from "./identifiers.js";
import {
  type Candidate,
  executionPlan,
  type Outcome,
  outcomeKey,
  type PriorImport,
  planSync,
  preview,
  stopReason,
} from "./plan.js";
import { artifactExpiry, runningExecution } from "./records.js";
import { checkSource } from "./strava.js";

interface RecordState extends PriorImport {
  id: string;
  strava_id: string;
  title: string;
  activity: Activity | null;
  job_route: string | null;
  idempotency_key: string;
  file_hash: string | null;
  attempts: number;
  checkpoint: {
    version: string;
    archiveDays: number;
    mappings: Record<string, string>;
    pollAfter?: number;
  } | null;
}
interface StagedFile {
  filename: string;
  bytes: Buffer;
  version: string;
  activity: Activity;
}
const ambiguous = (message: string) => new AppError(409, "needs_reconciliation", message);
const uncertainty = "Upload acceptance is unknown; verify the original import in Endurain";
const replacementRequired = () =>
  new AppError(422, "upload_rejected", "Supply a corrected, different activity file");

function outcome(candidate: Candidate, status: string, activityId?: string | null): Outcome {
  const { stravaId, title } = candidate;
  return { stravaId, title, status, ...(activityId ? { activityId } : {}) };
}

async function claim(
  ctx: RunContext,
  scope: Accounts,
  input: SyncInput,
  item: Candidate,
  metadataOnly: boolean,
): Promise<RecordState | Outcome> {
  const { run } = ctx;
  return whileLeased(ctx, async (client) => {
    await lockAccounts(client, scope);
    const key = [scope.ownerId, scope.sourceAccount, scope.destinationAccount, item.stravaId];
    if (!metadataOnly && !item.previous) {
      await client.query(
        `INSERT INTO sync_records (owner_id,source_account,destination_account,strava_id,
           source_id,destination_id,idempotency_key,title,activity,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'discovered')
         ON CONFLICT (owner_id,source_account,destination_account,strava_id) DO NOTHING`,
        [...key, scope.sourceId, scope.destinationId, importKey(item.stravaId), item.title, item.activity],
      );
    }
    const activityColumns = sql(
      client,
      "activity - '_sync' AS activity,activity->'_sync' AS checkpoint",
      `json_remove(activity,'$._sync') AS "json:activity",activity->'_sync' AS "json:checkpoint"`,
    );
    const { rows } = await client.query<RecordState>(
      `SELECT id,source_id,execution_id,strava_id,title,activity_id,job_id,job_route,idempotency_key,
         file_hash,status,attempts,${activityColumns},${runningExecution(client)}
       FROM sync_records r WHERE owner_id=$1 AND source_account=$2 AND destination_account=$3
         AND strava_id=$4 ${lock(client)}`,
      key,
    );
    const row = rows[0];
    if (!row || (metadataOnly && !row.activity_id))
      throw conflict("Link an existing Endurain activity first");
    const stop = stopReason(row, scope, input, run.id);
    if (stop) return outcome(item, stop, row.activity_id);
    if (row.status === "uploading") {
      await client.query(
        `UPDATE sync_records SET status='needs_reconciliation',error=$3,updated_at=now()
         WHERE owner_id=$1 AND id=$2`,
        [scope.ownerId, row.id, uncertainty],
      );
      return outcome(item, "needs_reconciliation");
    }
    if (
      input.updateExisting &&
      row.activity_id &&
      !["migrated", "verify_activity", "awaiting_import"].includes(row.status)
    ) {
      row.status = "refreshing_metadata";
    }
    if (row.status === "migrated") row.status = "verify_activity";
    await client.query(
      `UPDATE sync_records SET execution_id=$3,automation_id=$4,destination_id=$5,attempts=attempts+1,
         updated_at=now(),error=NULL,status=$6 WHERE owner_id=$1 AND id=$2`,
      [scope.ownerId, row.id, run.id, run.automationId, scope.destinationId, row.status],
    );
    row.attempts++;
    return row;
  });
}

async function save(ctx: RunContext, row: RecordState, status: string, db: Db = ctx.app.db, error?: string) {
  // Keep the original file revision and import options across retries by a different job.
  const activity =
    row.checkpoint && status !== "completed" ? { ...row.activity, _sync: row.checkpoint } : row.activity;
  // Attempts fence stale responses even when a replacement worker resumes the same execution ID.
  const result = await db.query(
    `UPDATE sync_records SET status=$5,title=$6,activity=$7,job_id=$8,job_route=$9,
       activity_id=$10,file_hash=$11,error=$12,idempotency_key=$14,updated_at=now(),
       completed_at=CASE WHEN $5='completed' THEN now() ELSE completed_at END
     WHERE owner_id=$1 AND id=$2 AND execution_id=$3 AND attempts=$4 AND status=$13`,
    [
      ctx.run.ownerId,
      row.id,
      ctx.run.id,
      row.attempts,
      status,
      row.title,
      activity,
      row.job_id,
      row.job_route,
      row.activity_id,
      row.file_hash,
      error,
      row.status,
      row.idempotency_key,
    ],
  );
  if (!result.rowCount) throw conflict("Synchronization ownership changed; reload the saved record");
  row.status = status;
}

async function stagedFile(ctx: RunContext, row: RecordState) {
  const { rows } = await ctx.app.db.query<StagedFile>(
    `SELECT filename,bytes,activity,CAST(created_at AS text) AS version FROM activity_files
     WHERE owner_id=$1 AND source_id=$2 AND strava_id=$3 AND expires_at>now()`,
    [ctx.run.ownerId, row.source_id, row.strava_id],
  );
  if (!rows[0])
    throw new AppError(422, "needs_file", "Metadata only: supply the original exported activity file");
  return rows[0];
}

async function finish(ctx: RunContext, row: RecordState, item: Candidate, scope: Accounts, input: SyncInput) {
  const result = outcome({ ...item, title: row.title }, "completed", row.activity_id);
  await transaction(ctx.app.db, async (client) => {
    await save(ctx, { ...row }, "completed", client);
    // A completed record and its receipt must become visible together, even on worker loss.
    await client.query("INSERT INTO checkpoints (execution_id,key,value) VALUES ($1,$2,$3)", [
      ctx.run.id,
      outcomeKey(ctx, item.stravaId),
      result,
    ]);
    if (item.cursorStart) await advanceCursor(client, ctx, scope, input, item.cursorStart);
    if (!row.checkpoint) return;
    const { version, archiveDays } = row.checkpoint;
    const args = [ctx.run.ownerId, row.source_id, row.strava_id, version];
    const where = "owner_id=$1 AND source_id=$2 AND strava_id=$3 AND created_at=$4";
    if (archiveDays > 0) {
      await client.query(
        `UPDATE activity_files SET expires_at=${artifactExpiry(client, "$5")} WHERE ${where}`,
        [...args, archiveDays],
      );
    } else {
      await client.query(`DELETE FROM activity_files WHERE ${where}`, args);
    }
  });
  return result;
}

async function apply(
  ctx: RunContext,
  source: ResolvedConnection,
  destination: Endurain,
  input: SyncInput,
  row: RecordState,
) {
  const { signal, app } = ctx;
  let job: ImportJob | undefined;
  const refresh = row.status === "refreshing_metadata" || (input.updateExisting && !!row.activity_id);
  if (!row.activity_id && !row.job_id) {
    const original = await stagedFile(ctx, row);
    const rejected = row.status === "upload_rejected";
    if (rejected && (!row.file_hash || !row.checkpoint || row.checkpoint.version === original.version)) {
      throw replacementRequired();
    }
    const activity =
      source.config.auth === "oauth"
        ? await readSource(app, source, row.strava_id, signal)
        : original.activity;
    if (!rejected) await save(ctx, row, "converting");
    const file = await prepareFile(original.filename, original.bytes, activity, app.config.uploadBytes);
    const hash = createHash("sha256").update(file.bytes).digest("hex");
    if (rejected && row.file_hash === hash) throw replacementRequired();
    if (!rejected && row.file_hash && row.file_hash !== hash)
      throw ambiguous("The file changed after the initial import attempt");
    await ctx.event("fitness.file", `Prepared ${file.format} activity file`, { recordId: row.id });
    // Only a definitive refusal and a new revision with different bytes constitute a new operation.
    if (rejected) row.idempotency_key = importKey(row.strava_id);
    row.activity = activity;
    row.title = activity.title;
    row.file_hash = hash;
    row.checkpoint = { version: original.version, mappings: input.mappings, archiveDays: input.archiveDays };
    await whileLeased(ctx, (client) => save(ctx, row, "uploading", client));
    signal.throwIfAborted();
    job = await destination.upload(file, row.idempotency_key);
    row.job_id = job.id;
    row.job_route = job.route;
    row.checkpoint.pollAfter = Date.now() + job.retryAfter * 1000;
    await save(ctx, row, "awaiting_import");
  }
  if (row.job_id && (!row.activity_id || row.status === "awaiting_import")) {
    if (!row.job_route) throw ambiguous("The saved import job has no validated route");
    const retryAfter = Math.max(0, Math.ceil(((row.checkpoint?.pollAfter ?? 0) - Date.now()) / 1000));
    const activityId = await destination.wait(job ?? { id: row.job_id, route: row.job_route, retryAfter });
    if (row.activity_id && activityId !== row.activity_id)
      throw ambiguous("The saved job returned a different activity");
    row.activity_id = activityId;
    await save(ctx, row, "imported");
  }
  if (!row.activity_id) throw ambiguous("The imported activity was not identified");
  if (row.status === "verify_activity") {
    if (!(await destination.matches(row.activity_id, row.strava_id)))
      throw ambiguous("Verify the migrated Endurain activity");
    await save(ctx, row, "imported");
  }
  if (!row.activity || refresh) {
    try {
      row.activity = await readSource(app, source, row.strava_id, signal);
    } catch (error) {
      if (!(error instanceof AppError && error.code === "not_found")) throw error;
      throw new AppError(422, "needs_metadata", "Supply source metadata for this imported activity");
    }
    row.title = row.activity.title;
    if (refresh && row.checkpoint) row.checkpoint.mappings = input.mappings;
  }
  await whileLeased(ctx, (client) => save(ctx, row, "updating_metadata", client));
  signal.throwIfAborted();
  await destination.metadata(row.activity_id, row.activity, row.checkpoint?.mappings ?? input.mappings);
}

const refused = new Set(["upload_rejected", "authorization_required", "rate_limited", "unavailable"]);

export function failureStatus(status: string, error: unknown) {
  const code = error instanceof AppError ? error.code : "";
  if (status === "uploading" && !refused.has(code)) return "needs_reconciliation";
  if (code === "upload_rejected" || status === "upload_rejected") return "upload_rejected";
  if (["needs_reconciliation", "import_failed", "needs_file", "needs_metadata"].includes(code)) return code;
  if (["verify_activity", "awaiting_import", "refreshing_metadata"].includes(status)) return status;
  if (code === "authorization_required") return "needs_authorization";
  return "failed";
}

function identityCollision(error: unknown) {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    (error.constraint === "sync_job_claim" || error.constraint === "sync_activity_claim")
  );
}

async function synchronizeOne(
  ctx: RunContext,
  scope: Accounts,
  source: ResolvedConnection,
  destination: Endurain,
  input: SyncInput,
  item: Candidate,
  metadataOnly: boolean,
) {
  if (item.previous && stopReason(item.previous, scope, input, ctx.run.id) === "skipped") {
    return outcome(item, "skipped", item.previous.activity_id);
  }
  const row = await claim(ctx, scope, input, item, metadataOnly);
  if ("stravaId" in row) return row;
  let result: Outcome;
  try {
    await apply(ctx, source, destination, input, row);
    result = await finish(ctx, row, item, scope, input);
  } catch (failure) {
    const collision = identityCollision(failure);
    const error = collision
      ? ambiguous("Another synchronization record already claims this Endurain job or activity")
      : failure;
    const status =
      !collision && row.status === "uploading" && row.job_id
        ? "awaiting_import"
        : failureStatus(row.status, error);
    if (status === "awaiting_import" && row.checkpoint && error instanceof AppError && error.retryAfter) {
      row.checkpoint.pollAfter = Date.now() + error.retryAfter * 1000;
    }
    const message =
      status === "needs_reconciliation" && row.status === "uploading" && !collision
        ? uncertainty
        : error instanceof AppError
          ? error.message
          : "Synchronization interrupted; inspect the saved checkpoint";
    await save(ctx, row, status, ctx.app.db, message);
    if (!(error instanceof AppError) || error.retryable || error.code === "authorization_required")
      throw error;
    await ctx.event("fitness.error", message, { recordId: row.id, status });
    return outcome(item, status, row.activity_id);
  }
  await ctx.event("fitness.completed", "Verified imported activity metadata", { recordId: row.id });
  return result;
}

export async function syncActivities(
  ctx: RunContext,
  source: ResolvedConnection,
  input: SyncInput,
  options: { preview?: boolean; stravaId?: string; metadataOnly?: boolean } = {},
): Promise<SyncResult> {
  const { app, run, signal } = ctx;
  if (source.ownerId !== run.ownerId) throw forbidden();
  checkSource(app, source);
  const target = await app.connections.get(run.ownerId, input.destinationId, "endurain");
  const scope = accounts(run.ownerId, source, target);
  const destination = endurain(app, target, signal);
  const dryRun = options.preview || run.dryRun;
  const { items, completed } = dryRun
    ? {
        items: await planSync(ctx, source, scope, input, options.stravaId),
        completed: new Map<string, Outcome>(),
      }
    : await executionPlan(ctx, source, scope, input, options.stravaId);
  if (dryRun && options.metadataOnly && items.some((item) => !item.previous?.activity_id)) {
    throw conflict("Link an existing Endurain activity first");
  }
  const result: SyncResult = { syncedCount: 0, skippedCount: 0, errorCount: 0, activities: [] };
  for (const item of items) {
    signal.throwIfAborted();
    let activity = completed.get(item.stravaId);
    if (dryRun) {
      activity = outcome(item, preview(item, scope, input, run.id), item.previous?.activity_id);
    } else if (!activity) {
      try {
        activity = await synchronizeOne(
          ctx,
          scope,
          source,
          destination,
          input,
          item,
          options.metadataOnly ?? false,
        );
      } catch (error) {
        if (!(error instanceof AppError) || !(error.retryable || error.code === "authorization_required"))
          throw error;
        result.errorCount++;
        result.activities.push(
          outcome(item, error.code === "authorization_required" ? "needs_authorization" : "failed"),
        );
        throw new ToolFailure(error, result);
      }
      if (activity.status !== "completed") await ctx.save(outcomeKey(ctx, item.stravaId), activity);
    }
    result.activities.push(activity);
    if (!dryRun && activity.status === "completed") result.syncedCount++;
    else if (["in_progress", "skipped"].includes(activity.status)) result.skippedCount++;
    else if (!dryRun || !["ready", "pending_metadata", "awaiting_import"].includes(activity.status))
      result.errorCount++;
  }
  return result;
}
