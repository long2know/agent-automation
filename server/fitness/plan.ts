import { z } from "zod";
import { type Activity, activitySchema, id, type SyncInput, type SyncResult } from "../../shared/index.js";
import type { ResolvedConnection, RunContext } from "../core.js";
import { inList, sql } from "../db.js";
import { AppError, conflict, notFound } from "../errors.js";
import { activityFilter, dateRange, discover, incrementalRange, readSource } from "./discovery.js";
import { type Accounts, activityId, stravaId } from "./identifiers.js";
import { runningExecution } from "./records.js";

export interface PriorImport {
  source_id: string;
  execution_id: string | null;
  activity_id: string | null;
  job_id: string | null;
  status: string;
  running: boolean;
}

interface Summary extends PriorImport {
  strava_id: string;
  title: string;
  activity: Activity | null;
  file_version: string | null;
}

export interface Candidate {
  stravaId: string;
  title: string;
  activity?: Activity;
  previous?: PriorImport;
  hasFile: boolean;
  restaged?: boolean;
  cursorStart?: string;
}

export function stopReason(previous: PriorImport, scope: Accounts, input: SyncInput, executionId: string) {
  if (["completed", "migrated"].includes(previous.status) && !input.updateExisting) return "skipped";
  if (previous.running && previous.execution_id !== executionId) return "in_progress";
  if (previous.status === "import_failed") return "import_failed";
  if (
    previous.source_id !== scope.sourceId ||
    previous.status === "needs_reconciliation" ||
    (["completed", "migrated"].includes(previous.status) && !previous.activity_id)
  ) {
    return "needs_reconciliation";
  }
}

export function preview(candidate: Candidate, scope: Accounts, options: SyncInput, executionId: string) {
  const previous = candidate.previous;
  if (previous) {
    const stop = stopReason(previous, scope, options, executionId);
    if (stop) return stop;
    if (previous.status === "uploading") return "needs_reconciliation";
    if (previous.status === "upload_rejected" && !candidate.restaged) return "upload_rejected";
    if (previous.activity_id) return "pending_metadata";
    if (previous.job_id) return "awaiting_import";
  }
  return candidate.hasFile ? "ready" : "needs_file";
}

async function selectedActivity(ctx: RunContext, source: ResolvedConnection, id: string) {
  try {
    return [await readSource(ctx.app, source, id, ctx.signal)];
  } catch (error) {
    if (!(error instanceof AppError && error.code === "not_found")) throw error;
    // An already accepted import can still have a resumable job after the source disappears.
    return [];
  }
}

export async function planSync(
  ctx: RunContext,
  source: ResolvedConnection,
  scope: Accounts,
  input: SyncInput,
  selectedId?: string,
): Promise<Candidate[]> {
  const { app, run, signal } = ctx;
  const { bounds, incremental } = await incrementalRange(ctx, scope, input);
  const discovered = selectedId
    ? await selectedActivity(ctx, source, selectedId)
    : await discover(app, source, input, signal, bounds, incremental ? undefined : input.count);
  const ids = selectedId ? [selectedId] : discovered.map((item) => item.stravaId);
  const activityColumn = sql(
    app.db,
    "activity - 'description' - '_sync' AS activity",
    `json_remove(activity,'$.description','$._sync') AS "json:activity"`,
  );
  const { rows } = await app.db.query<Summary>(
    `SELECT strava_id,title,source_id,execution_id,status,activity_id,job_id,
       ${activityColumn},activity->'_sync'->>'version' AS file_version,${runningExecution(app.db)}
     FROM sync_records r WHERE owner_id=$1 AND source_account=$2 AND destination_account=$3
       AND (strava_id${inList(app.db, "$4", "text")} OR ($5 AND source_id=$6 AND (
         status IN ('awaiting_import','imported','updating_metadata','uploading',
           'refreshing_metadata','verify_activity')
         OR (status IN ('failed','needs_authorization') AND (activity_id IS NOT NULL OR job_id IS NOT NULL))
         OR (status IN ('needs_file','needs_metadata','needs_authorization','failed','upload_rejected')
           AND EXISTS (SELECT 1 FROM activity_files f WHERE f.owner_id=$1
             AND f.source_id=$6 AND f.strava_id=r.strava_id AND f.expires_at>now()
             AND (r.status<>'upload_rejected' OR CAST(f.created_at AS text)<>r.activity->'_sync'->>'version')))
       ))) ORDER BY updated_at,id`,
    [scope.ownerId, scope.sourceAccount, scope.destinationAccount, ids, !selectedId, source.id],
  );
  const previous = new Map(rows.map((row) => [row.strava_id, row]));
  const available = await app.db.query<{ strava_id: string; version: string }>(
    `SELECT strava_id,CAST(created_at AS text) AS version FROM activity_files
     WHERE owner_id=$1 AND source_id=$2 AND expires_at>now() AND strava_id${inList(app.db, "$3", "text")}`,
    [scope.ownerId, source.id, [...ids, ...previous.keys()]],
  );
  const files = new Map(available.rows.map((row) => [row.strava_id, row.version]));
  const candidates: Candidate[] = [];
  const deferred: Candidate[] = [];
  // Process outages oldest-first so that a bounded batch never advances the watermark past a gap.
  if (incremental) discovered.reverse();
  for (const activity of discovered) {
    const { stravaId, title } = activity;
    const record = previous.get(stravaId);
    previous.delete(stravaId);
    const candidate: Candidate = {
      stravaId,
      title,
      activity,
      previous: record,
      hasFile: files.has(stravaId),
      restaged: !!record?.file_version && files.has(stravaId) && files.get(stravaId) !== record.file_version,
      cursorStart: input.incremental ? activity.start : undefined,
    };
    if (incremental && record) {
      const reason = stopReason(record, scope, input, run.id);
      if (reason === "skipped") continue;
      // Previously reported blockers and overlap refreshes must not crowd new imports out of every batch.
      if (
        reason ||
        record.status === "completed" ||
        record.status === "migrated" ||
        (record.status === "upload_rejected" && !candidate.restaged) ||
        (record.status === "needs_file" && !candidate.hasFile)
      ) {
        deferred.push(candidate);
        continue;
      }
    }
    candidates.push(candidate);
  }
  const pending: Candidate[] = [];
  const inRange = activityFilter(input, dateRange(input));
  for (const [stravaId, record] of previous) {
    if (record.source_id !== scope.sourceId) continue;
    if (record.activity && !inRange(record.activity)) continue;
    if (
      !record.activity &&
      (input.include.length || input.exclude.length || input.after || input.before || input.days)
    ) {
      continue;
    }
    pending.push({
      stravaId,
      title: record.title,
      previous: record,
      activity: record.activity ?? undefined,
      hasFile: files.has(stravaId),
      restaged:
        record.status === "upload_rejected" &&
        files.has(stravaId) &&
        files.get(stravaId) !== record.file_version,
    });
  }
  if (selectedId && !(pending.length || candidates.length)) throw notFound();
  return [...pending, ...candidates, ...deferred].slice(0, input.count);
}

export type Outcome = SyncResult["activities"][number];
export const outcomeKey = (ctx: RunContext, stravaId: string) => `fitness:${ctx.key}:item:${stravaId}`;
const savedPlan = z.object({
  sourceId: id,
  destinationId: id,
  items: z.array(
    z.object({
      stravaId,
      title: activitySchema.shape.title,
      hasFile: z.boolean(),
      cursorStart: activitySchema.shape.start.optional(),
      activity: activitySchema.omit({ description: true }).strip().optional(),
    }),
  ),
});
const savedOutcome = z.object({
  stravaId,
  title: activitySchema.shape.title,
  status: z.string(),
  activityId: activityId.optional(),
});

export async function executionPlan(
  ctx: RunContext,
  source: ResolvedConnection,
  scope: Accounts,
  input: SyncInput,
  selectedId?: string,
): Promise<{ items: Candidate[]; completed: Map<string, Outcome> }> {
  const key = `fitness:${ctx.key}:plan`;
  const prior = await ctx.load(key);
  const completed = new Map<string, Outcome>();
  if (prior == null) {
    const items = await planSync(ctx, source, scope, input, selectedId);
    // Freeze the ordered batch before claiming anything. Do not copy private descriptions,
    // stale import state or any file bytes into execution checkpoints.
    await ctx.save(key, savedPlan.parse({ sourceId: source.id, destinationId: scope.destinationId, items }));
    return { items, completed };
  }
  const plan = savedPlan.parse(prior);
  if (
    plan.sourceId !== source.id ||
    plan.destinationId !== scope.destinationId ||
    plan.items.length > input.count ||
    (selectedId && (plan.items.length !== 1 || plan.items[0].stravaId !== selectedId))
  ) {
    throw conflict("Saved synchronization plan no longer matches this step");
  }
  const items = plan.items.map((item) => ({
    ...item,
    activity: item.activity && { ...item.activity, description: "" },
  }));
  const { rows } = await ctx.app.db.query<{ key: string; value: unknown }>(
    `SELECT c.key,c.value FROM checkpoints c JOIN executions e ON e.id=c.execution_id
     WHERE e.id=$1 AND e.owner_id=$2 AND c.key${inList(ctx.app.db, "$3", "text")}`,
    [ctx.run.id, scope.ownerId, items.map((item) => outcomeKey(ctx, item.stravaId))],
  );
  for (const row of rows) {
    const outcome = savedOutcome.parse(row.value);
    if (outcomeKey(ctx, outcome.stravaId) !== row.key) throw conflict("Invalid synchronization checkpoint");
    completed.set(outcome.stravaId, outcome);
  }
  return { items, completed };
}
