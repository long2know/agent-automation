import { z } from "zod";
import { type Activity, activitySchema, type MigrationResult } from "../../shared/index.js";
import type { App, DbClient } from "../core.js";
import { audit, inList, lock, sql, transaction } from "../db.js";
import { conflict, invalid } from "../errors.js";
import {
  type Accounts,
  accounts,
  activityId,
  importKey,
  lockAccounts,
  numericId,
  parseJson,
  stravaId,
} from "./identifiers.js";
import { checkSource } from "./strava.js";

const stateSchema = z
  .object({
    processedStravaIds: z.array(numericId).max(100_000).optional(),
    pendingImports: z.record(stravaId, z.unknown()).optional(),
    history: z.array(z.unknown()).max(100_000).default([]),
    lastRun: z.iso.datetime({ offset: true }).nullish(),
  })
  .refine((value) => value.processedStravaIds !== undefined || value.pendingImports !== undefined);

type MigrationStatus = "migrated" | "awaiting_import" | "verify_activity" | "needs_reconciliation";
interface LegacyRecord {
  strava_id: string;
  title: string;
  activity: Activity | null;
  activity_id: string | null;
  job_id: string | null;
  job_route: string | null;
  idempotency_key: string;
  status: MigrationStatus;
}
const object = z.record(z.string(), z.unknown());
const legacyId = activityId.or(numericId);
const legacyActivity = activitySchema.strip();
const uuid = z.uuid();

function readId(value: unknown) {
  if (value == null) return null;
  const parsed = legacyId.safeParse(value);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

function legacyRecord(id: string, raw: unknown, processed: boolean): LegacyRecord {
  // Copy an allowlist of typed fields only. Never persist arbitrary desktop state.
  const item = raw === undefined ? {} : (object.safeParse(raw).data ?? {});
  const source = item.activity ? (object.safeParse(item.activity).data ?? item) : item;
  const activity = source.start ? (legacyActivity.safeParse({ ...source, stravaId: id }).data ?? null) : null;
  const label = item.title ?? item.name;
  const title = activity?.title ?? (label ? activitySchema.shape.title.safeParse(label).data : undefined);
  const remoteId = readId(item.activityId ?? item.endurainActivityId);
  const jobId = readId(item.jobId ?? item.ingestionJobId);
  const current = jobId && `/api/v1/jobs/${jobId}`;
  const legacy = jobId && `/api/v1/activities/ingestion-jobs/${jobId}`;
  const rawRoute = item.jobRoute ?? item.jobPath ?? current;
  const route =
    typeof rawRoute === "string" ? rawRoute.replace(/[0-9a-f-]{36}$/i, (value) => value.toLowerCase()) : null;
  const safeRoute = typeof route === "string" && (route === current || route === legacy) ? route : null;
  const key = typeof item.idempotencyKey === "string" ? item.idempotencyKey.replace(/^"([^"]+)"$/, "$1") : "";
  const validKey = key.startsWith(`strava-${id}-`) && /^[\w.-]{1,200}$/.test(key);
  const mismatch = [item.stravaId, source.stravaId].some((value) => value != null && readId(value) !== id);
  let status: MigrationStatus = "needs_reconciliation";
  if (processed) {
    status = "migrated";
  } else if (!mismatch && (!item.idempotencyKey || validKey)) {
    if (jobId && uuid.safeParse(jobId).success && safeRoute === current) status = "awaiting_import";
    else if (!jobId && uuid.safeParse(remoteId).success) status = "verify_activity";
  }
  return {
    strava_id: id,
    title: title ?? `Strava activity ${id}`,
    activity: mismatch ? null : activity,
    activity_id: mismatch ? null : remoteId,
    job_id: jobId,
    job_route: safeRoute,
    idempotency_key: validKey ? key : importKey(id),
    status,
  };
}

export function parseState(bytes: Buffer) {
  let input: unknown;
  try {
    input = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid("Upload a valid UTF-8 state.json file");
  }
  const parsed = stateSchema.safeParse(input);
  if (!parsed.success)
    throw invalid("Check the processed Strava IDs, pending imports and state.json structure");
  const state = parsed.data;
  const history = new Map<string, Record<string, unknown>>();
  for (const raw of state.history) {
    const item = object.safeParse(raw).data;
    if (!item) continue;
    const id = numericId.safeParse(item.stravaId);
    if (id.success) history.set(id.data, item);
  }
  const records = new Map<string, LegacyRecord>();
  let duplicates = 0;
  for (const id of state.processedStravaIds ?? []) {
    if (records.has(id)) duplicates++;
    else records.set(id, legacyRecord(id, history.get(id), true));
  }
  for (const [id, pending] of Object.entries(state.pendingImports ?? {})) {
    if (records.has(id)) duplicates++;
    else records.set(id, legacyRecord(id, pending, false));
  }
  if (records.size > 100_000)
    throw invalid("Split large state files into batches of at most 100,000 activities");
  // Two source IDs cannot safely share a single-file ingestion job or destination activity.
  for (const field of ["activity_id", "job_id"] as const) {
    const seen = new Map<string, LegacyRecord>();
    for (const row of records.values()) {
      const key = row[field];
      if (!key) continue;
      const previous = seen.get(key);
      if (previous) {
        previous.status = "needs_reconciliation";
        row.status = "needs_reconciliation";
      } else seen.set(key, row);
    }
  }
  return { records, duplicates };
}

interface Stored {
  id: string;
  source_account: string;
  strava_id: string;
  activity_id: string | null;
  job_id: string | null;
  status: string;
  file_hash: string | null;
  active: boolean;
}

function checkInactive(row: Stored) {
  if (row.active) throw conflict("Finish active synchronization before importing this history");
}

async function mergeExisting(
  client: DbClient,
  scope: Accounts,
  records: Map<string, LegacyRecord>,
  result: MigrationResult,
) {
  const incoming = [...records.values()];
  const existing = await client.query<Stored>(
    `
    SELECT r.id,r.source_account,r.strava_id,r.status,r.file_hash,lower(r.job_id) AS job_id,
      lower(r.activity_id) AS activity_id,
      EXISTS(SELECT 1 FROM executions e WHERE e.id=r.execution_id AND e.owner_id=r.owner_id
        AND e.finished_at IS NULL) AS ${sql(client, "active", '"bool:active"')}
    FROM sync_records r WHERE r.owner_id=$1 AND r.destination_account=$2 AND
      ((r.source_account=$3 AND r.strava_id${inList(client, "$4", "text")})
        OR lower(r.job_id)${inList(client, "$5", "text")}
        OR lower(r.activity_id)${inList(client, "$6", "text")})
    ORDER BY r.id ${lock(client, "FOR UPDATE OF r")}`,
    [
      scope.ownerId,
      scope.destinationAccount,
      scope.sourceAccount,
      [...records.keys()],
      incoming.flatMap((r) => (r.job_id ? [r.job_id] : [])),
      incoming.flatMap((r) => (r.activity_id ? [r.activity_id] : [])),
    ],
  );
  const claims = new Map<string, LegacyRecord[]>();
  for (const row of incoming) {
    for (const key of [row.job_id && `job:${row.job_id}`, row.activity_id && `activity:${row.activity_id}`]) {
      if (key) {
        const list = claims.get(key) ?? [];
        list.push(row);
        claims.set(key, list);
      }
    }
  }
  const quarantine = new Set<string>();
  for (const row of existing.rows) {
    const same = row.source_account === scope.sourceAccount ? records.get(row.strava_id) : undefined;
    const final = ["completed", "migrated"].includes(row.status);
    for (const key of [row.job_id && `job:${row.job_id}`, row.activity_id && `activity:${row.activity_id}`]) {
      if (!key) continue;
      for (const claim of claims.get(key) ?? []) {
        if (claim === same) continue;
        claim.status = "needs_reconciliation";
        if (!final && row.status !== "needs_reconciliation") {
          checkInactive(row);
          quarantine.add(row.id);
        }
      }
    }
    if (!same) continue;
    checkInactive(row);
    // A local discovery without a remote attempt must not override evidence of a historical import.
    const beforeUpload =
      !row.activity_id &&
      !row.job_id &&
      (!row.file_hash || row.status === "upload_rejected") &&
      !["uploading", "needs_reconciliation", "import_failed"].includes(row.status);
    if (beforeUpload && !final) continue;
    if (
      !final &&
      row.status !== "needs_reconciliation" &&
      (same.status === "migrated" ||
        same.status === "needs_reconciliation" ||
        (same.job_id && same.job_id !== row.job_id) ||
        (same.activity_id && same.activity_id !== row.activity_id))
    ) {
      quarantine.add(row.id);
    } else result.duplicates++;
    records.delete(row.strava_id);
  }
  result.ambiguous += quarantine.size;
  if (quarantine.size && !result.dryRun) {
    await client.query(
      `UPDATE sync_records SET status='needs_reconciliation',updated_at=now(),
      error='Conflicting historical import evidence; verify the destination'
      WHERE owner_id=$1 AND id${inList(client, "$2")}`,
      [scope.ownerId, [...quarantine]],
    );
  }
}

function batchRows(client: DbClient) {
  // SQLite requires a WHERE clause to disambiguate INSERT ... SELECT ... ON CONFLICT.
  return sql(
    client,
    `jsonb_to_recordset($6::jsonb) AS r(
      strava_id text,title text,activity jsonb,activity_id text,job_id text,job_route text,
      idempotency_key text,status text
    )`,
    `(SELECT value->>'strava_id' AS strava_id,value->>'title' AS title,value->>'activity' AS activity,
       value->>'activity_id' AS activity_id,value->>'job_id' AS job_id,value->>'job_route' AS job_route,
       value->>'idempotency_key' AS idempotency_key,value->>'status' AS status
      FROM json_each($6)) AS r WHERE true`,
  );
}

export async function migrateState(
  app: App,
  ownerId: string,
  sourceId: string,
  destinationId: string,
  bytes: Buffer,
  dryRun: boolean,
): Promise<MigrationResult> {
  const [source, destination] = await Promise.all([
    app.connections.get(ownerId, sourceId, "strava"),
    app.connections.get(ownerId, destinationId, "endurain"),
  ]);
  checkSource(app, source);
  const scope = accounts(ownerId, source, destination);
  const { sourceAccount, destinationAccount } = scope;
  const { records, duplicates } = parseState(bytes);
  return transaction(app.db, async (client) => {
    const result: MigrationResult = { processed: 0, pending: 0, ambiguous: 0, duplicates, dryRun };
    const args = [ownerId, sourceAccount, destinationAccount];
    await lockAccounts(client, scope);
    await mergeExisting(client, scope, records, result);
    const planned = [...records.values()];
    for (let start = 0; start < planned.length; start += 1000) {
      const batch = planned.slice(start, start + 1000);
      const inserted = dryRun
        ? batch
        : (
            await client.query<{ status: MigrationStatus }>(
              `INSERT INTO sync_records (
           owner_id,source_account,destination_account,source_id,destination_id,
           strava_id,title,activity,activity_id,job_id,job_route,idempotency_key,status,error
         )
         SELECT $1,$2,$3,$4,$5,strava_id,title,activity,activity_id,job_id,job_route,idempotency_key,status,
           CASE WHEN status='needs_reconciliation' THEN 'Verify the previous import in Endurain' END
         FROM ${batchRows(client)}
         ON CONFLICT (owner_id,source_account,destination_account,strava_id) DO UPDATE SET
           status=excluded.status,source_id=excluded.source_id,destination_id=excluded.destination_id,
           activity=coalesce(excluded.activity,sync_records.activity),
           title=CASE WHEN excluded.activity IS NULL THEN sync_records.title ELSE excluded.title END,
           activity_id=excluded.activity_id,job_id=excluded.job_id,job_route=excluded.job_route,
           idempotency_key=excluded.idempotency_key,error=excluded.error,updated_at=now()
         WHERE sync_records.job_id IS NULL AND sync_records.activity_id IS NULL
           AND (sync_records.file_hash IS NULL OR sync_records.status='upload_rejected')
           AND sync_records.status NOT IN ('completed','migrated','uploading','needs_reconciliation','import_failed')
         RETURNING status`,
              [...args, source.id, destination.id, JSON.stringify(batch)],
            )
          ).rows;
      result.duplicates += batch.length - inserted.length;
      for (const { status } of inserted) {
        if (status === "migrated") result.processed++;
        else if (status === "needs_reconciliation") result.ambiguous++;
        else result.pending++;
      }
    }
    if (!dryRun) await audit(client, ownerId, "fitness.migrated", source.id, { ...result, destinationId });
    return result;
  });
}
