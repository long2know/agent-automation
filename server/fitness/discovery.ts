import { createHash } from "node:crypto";
import { z } from "zod";
import { type Activity, activitySchema, type SyncInput, syncSchema } from "../../shared/index.js";
import type { App, Db, ResolvedConnection, RunContext } from "../core.js";
import { sql } from "../db.js";
import { AppError, invalid, notFound } from "../errors.js";
import type { Accounts } from "./identifiers.js";
import { checkSource, getStrava, listStrava } from "./strava.js";

const DAY = 86_400_000;
const PAGE_SIZE = 200;
const MAX_SCAN = 10000;
const filters = syncSchema.pick({ after: true, before: true, days: true, include: true, exclude: true });
export const listSchema = filters.extend({
  page: z.int().min(1).max(MAX_SCAN).default(1),
  limit: z.int().min(1).max(PAGE_SIZE).default(20),
});
export const summarySchema = filters.omit({ after: true }).extend({
  days: z.int().min(1).max(365).default(7),
});
type Filters = z.infer<typeof filters>;
export interface Bounds {
  after?: number;
  before?: number;
}

export function dateRange(options: Filters, now = Date.now()): Bounds {
  const before = options.before ? Date.parse(options.before) : options.days ? now : undefined;
  let after = options.after ? Date.parse(options.after) : undefined;
  if (options.days) {
    after = Math.max(after ?? -Infinity, (before ?? now) - options.days * DAY);
  }
  if (after !== undefined && before !== undefined && after >= before) {
    throw invalid("The start of the activity date range must precede the end");
  }
  return { after, before };
}

function sportName(type: string) {
  const sport = type.toLowerCase().replace(/[\s_-]/g, "");
  if (sport === "swimming") return "swim";
  if (sport === "strengthtraining") return "weighttraining";
  return sport;
}

export function activityFilter(options: Filters, bounds: Bounds) {
  const include = new Set(options.include.map(sportName));
  const exclude = new Set(options.exclude.map(sportName));
  return (activity: Activity) => {
    const start = Date.parse(activity.start);
    const sport = sportName(activity.type);
    return (
      (bounds.after === undefined || start >= bounds.after) &&
      (bounds.before === undefined || start < bounds.before) &&
      (!include.size || include.has(sport)) &&
      !exclude.has(sport)
    );
  };
}

// A staged original may expire after an import. Retain discoverability of the owner's
// saved metadata without retaining location files or counting multiple destinations twice.
function exportedActivities(db: Db) {
  const metadata = sql(db, "activity - '_sync'", "json_remove(activity,'$._sync')");
  return `SELECT ${sql(db, "activity", 'activity AS "json:activity"')} FROM (
    SELECT strava_id,activity,row_number() OVER (PARTITION BY strava_id ORDER BY priority,saved DESC) AS rn
    FROM (
      SELECT strava_id,activity,0 AS priority,created_at AS saved FROM activity_files
      WHERE owner_id=$1 AND source_id=$2 AND expires_at>now()
      UNION ALL
      SELECT strava_id,${metadata},1,updated_at FROM sync_records
      WHERE owner_id=$1 AND source_id=$2 AND activity IS NOT NULL
    ) AS exports
  ) AS ranked WHERE rn=1`;
}

async function exportPage(
  app: App,
  source: ResolvedConnection,
  bounds: Bounds,
  limit: number,
  offset: number,
) {
  // Export metadata can use any ISO offset; compare instants, not the original strings.
  const start = sql(app.db, "(activity->>'start')::timestamptz", "time_add(activity->>'start',0)");
  const { rows } = await app.db.query<{ activity: Activity }>(
    `${exportedActivities(app.db)}
     AND (${start} >= $3 OR $3 IS NULL) AND (${start} < $4 OR $4 IS NULL)
     ORDER BY ${start} DESC,strava_id DESC LIMIT $5 OFFSET $6`,
    [
      source.ownerId,
      source.id,
      bounds.after === undefined ? null : new Date(bounds.after),
      bounds.before === undefined ? null : new Date(bounds.before),
      limit,
      offset,
    ],
  );
  return rows.map(({ activity }) => activitySchema.parse(activity));
}

export async function readSource(
  app: App,
  source: ResolvedConnection,
  stravaId: string,
  signal: AbortSignal,
) {
  checkSource(app, source);
  signal.throwIfAborted();
  if (source.config.auth === "oauth") return getStrava(app, source, stravaId, signal);
  const { rows } = await app.db.query<{ activity: Activity }>(
    `${exportedActivities(app.db)} AND strava_id=$3`,
    [source.ownerId, source.id, stravaId],
  );
  if (!rows[0]) throw notFound();
  return activitySchema.parse(rows[0].activity);
}

export async function discover(
  app: App,
  source: ResolvedConnection,
  options: Filters,
  signal: AbortSignal,
  bounds = dateRange(options),
  count?: number,
  offset = 0,
): Promise<Activity[]> {
  checkSource(app, source);
  const accept = activityFilter(options, bounds);
  const selected: Activity[] = [];
  const seen = new Set<string>();
  const limit =
    !options.include.length && !options.exclude.length && count && count < PAGE_SIZE ? count : PAGE_SIZE;
  for (let page = 1; (page - 1) * limit <= MAX_SCAN; page++) {
    signal.throwIfAborted();
    const activities =
      source.config.auth === "oauth"
        ? await listStrava(app, source, page, limit, bounds, signal)
        : await exportPage(app, source, bounds, limit, (page - 1) * limit);
    if (!activities.length) return selected;
    const previous = seen.size;
    for (const activity of activities) {
      if (seen.has(activity.stravaId)) continue;
      seen.add(activity.stravaId);
      if (seen.size > MAX_SCAN) throw invalid("Narrow the date range to at most 10,000 source activities");
      if (!accept(activity)) continue;
      if (offset) {
        offset--;
        continue;
      }
      selected.push(activity);
      if (selected.length === count) return selected;
    }
    if (seen.size === previous) {
      throw new AppError(502, "pagination", "The activity source repeated a page without advancing");
    }
    // The official API can return a short page before the end of the requested time span.
    if (source.config.auth === "export" && activities.length < limit) return selected;
  }
  throw invalid("Narrow the date range to at most 10,000 source activities");
}

export async function listActivities(
  app: App,
  source: ResolvedConnection,
  input: z.infer<typeof listSchema>,
  signal: AbortSignal,
) {
  const offset = (input.page - 1) * input.limit;
  const bounds = dateRange(input);
  if (!input.include.length && !input.exclude.length) {
    checkSource(app, source);
    signal.throwIfAborted();
    return source.config.auth === "oauth"
      ? listStrava(app, source, input.page, input.limit, bounds, signal)
      : exportPage(app, source, bounds, input.limit, offset);
  }
  return discover(app, source, input, signal, bounds, input.limit, offset);
}

function totals(activities: Activity[]) {
  function sum(key: "distance" | "duration" | "elevation") {
    let total = 0;
    for (const activity of activities) {
      const value = activity[key];
      if (value === undefined) return null;
      total += value;
    }
    return total;
  }
  return {
    count: activities.length,
    distanceMeters: sum("distance"),
    durationSeconds: sum("duration"),
    elevationMeters: sum("elevation"),
  };
}

export function trainingPeriod(activities: Activity[], start: number, end: number) {
  const selected = activities.filter(
    (item) => Date.parse(item.start) >= start && Date.parse(item.start) < end,
  );
  const groups = Map.groupBy(selected, (item) => item.type);
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    ...totals(selected),
    byType: Array.from(groups, ([type, items]) => ({ type, ...totals(items) })),
  };
}

export async function trainingSummary(
  app: App,
  source: ResolvedConnection,
  input: z.infer<typeof summarySchema>,
  signal: AbortSignal,
) {
  const end = input.before ? Date.parse(input.before) : Date.now();
  const start = end - input.days * DAY;
  const previous = start - input.days * DAY;
  const activities = await discover(app, source, input, signal, { after: previous, before: end });
  return {
    current: trainingPeriod(activities, start, end),
    previous: trainingPeriod(activities, previous, start),
  };
}

function cursorScope(scope: Accounts, options: SyncInput) {
  const sports = (types: string[]) => [...new Set(types.map(sportName))].sort();
  // Use a bounded index key; the type lists can exceed a PostgreSQL index entry.
  return createHash("sha256")
    .update(
      JSON.stringify([
        scope.sourceAccount,
        scope.destinationAccount,
        scope.sourceId,
        scope.destinationId,
        options.days,
        options.after && Date.parse(options.after),
        options.before && Date.parse(options.before),
        sports(options.include),
        sports(options.exclude),
      ]),
    )
    .digest("hex");
}

export async function incrementalRange(ctx: RunContext, scope: Accounts, options: SyncInput) {
  const bounds = dateRange(options);
  if (!options.incremental) return { bounds, incremental: false };
  const automation = sql(
    ctx.app.db,
    "automation_id IS NOT DISTINCT FROM $2::uuid",
    "coalesce(automation_id,'')=coalesce($2,'')",
  );
  const { rows } = await ctx.app.db.query<{ watermark: Date }>(
    `SELECT watermark FROM sync_cursors WHERE owner_id=$1 AND ${automation} AND scope=$3`,
    [scope.ownerId, ctx.run.automationId, cursorScope(scope, options)],
  );
  const watermark = rows[0]?.watermark;
  if (!watermark) return { bounds, incremental: false };
  bounds.after = Math.max(bounds.after ?? -Infinity, watermark.getTime() - options.overlapHours * 3_600_000);
  return { bounds, incremental: true };
}

export async function advanceCursor(
  db: Db,
  ctx: RunContext,
  scope: Accounts,
  input: SyncInput,
  start: string,
) {
  if (!input.incremental) return;
  await db.query(
    `INSERT INTO sync_cursors (owner_id,automation_id,scope,watermark) VALUES ($1,$2,$3,$4)
     ON CONFLICT${sql(db, " (owner_id,automation_id,scope)", "")} DO UPDATE
       SET watermark=greatest(sync_cursors.watermark,excluded.watermark),updated_at=now()`,
    [scope.ownerId, ctx.run.automationId, cursorScope(scope, input), new Date(start)],
  );
}
