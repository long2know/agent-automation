import type { AutomationInput, Execution, NotificationPolicy } from "../../shared/index.js";
import type { Db, Delivery } from "../core.js";
import { sql } from "../db.js";

type Outcome = Pick<Execution, "status" | "result" | "error">;
type SyncCall = { output: unknown };

const syncInvocation = `t.name IN ('fitness.syncActivities','endurain.importActivity','endurain.updateActivity')
  AND t.status IN ('succeeded','partial','failed') AND t.output IS NOT NULL`;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function describe(spec: AutomationInput, outcome: Outcome, syncCalls: SyncCall[] = []) {
  const { result, status, error } = outcome;
  const activities = new Map<string, string>();
  const states: string[] = [status];
  let syncedCount = 0;
  let errorCount = 0;
  let skippedCount = 0;
  let summary = "";
  let health: string | undefined;
  let changed = false;
  let actionable = status === "failed";
  let authorization =
    /reauthori[sz]|authori[sz]ation[_ ]required|reconnect|expired (token|credentials)/i.test(error ?? "");

  for (const step of spec.steps) {
    if (step.kind === "transform" || (step.kind === "tool" && step.tool === "fitness.previewSync")) continue;
    const value =
      record(result) && Object.hasOwn(result, step.id)
        ? result[step.id]
        : spec.steps.length === 1
          ? result
          : undefined;
    if (step.kind === "agent") {
      const text = record(value) ? value.summary : value;
      if (typeof text === "string" && text.trim()) summary = text.trim();
    }
    if (!record(value)) continue;
    if (typeof value.healthy === "boolean") {
      health = value.healthy ? "healthy" : "unhealthy";
      states.push(health);
    }
    const state = value.state ?? value.status;
    if (typeof state === "string") states.push(state);
    if (state === "needs_authorization" || value.needsAuthorization === true) authorization = true;
    if (
      value.actionable === true ||
      value.healthy === false ||
      state === "unhealthy" ||
      state === "needs_reconciliation" ||
      state === "failed"
    ) {
      actionable = true;
    }
    if (value.changed === true || count(value.changedCount)) changed = true;
  }

  // A result can copy one tool output into many steps, or omit it entirely after a failure.
  // Only the invocation ledger has one validated sync outcome per execution/key.
  for (const { output: value } of syncCalls) {
    if (!record(value)) continue;
    syncedCount += count(value.syncedCount);
    errorCount += count(value.errorCount);
    skippedCount += count(value.skippedCount);
    if (!Array.isArray(value.activities)) continue;
    for (const item of value.activities) {
      if (!record(item)) continue;
      if (item.status === "needs_authorization") authorization = true;
      if (item.status === "needs_reconciliation" || item.status === "failed") actionable = true;
      if (
        item.status === "completed" &&
        typeof item.title === "string" &&
        typeof item.stravaId === "string" &&
        /^\d{1,24}$/.test(item.stravaId)
      ) {
        activities.set(item.stravaId, item.title);
      }
    }
  }

  return {
    state: JSON.stringify(states),
    health,
    changed: changed || syncedCount > 0,
    actionable: actionable || authorization || syncedCount > 0 || errorCount > 0,
    authorization,
    syncedCount,
    errorCount,
    skippedCount,
    activities: Array.from(activities, ([id, title]) => `${title} (Strava ${id})`).join(", "),
    summary,
  };
}

type Details = ReturnType<typeof describe>;

function selected(policy: NotificationPolicy["policy"], status: Execution["status"], details: Details) {
  switch (policy) {
    case "never":
      return false;
    case "success":
      return status === "succeeded";
    case "failure":
      return status === "failed";
    case "changed":
      return details.changed;
    case "actionable":
      return details.actionable;
    case "summary":
      return !!details.summary;
    case "state":
    case "always":
      return true;
  }
}

function render(spec: AutomationInput, run: Execution, details: Details, origin: string) {
  const { syncedCount, errorCount, skippedCount, activities, summary, authorization } = details;
  const url = `${origin}/history/${run.id}`;
  const error = run.error || (authorization ? "Reauthorize your Strava or Endurain connection." : "");
  const parts: string[] = [];
  if (syncedCount) parts.push(`Synchronized ${syncedCount}${activities ? `: ${activities}` : ""}.`);
  if (errorCount)
    parts.push(`${errorCount} sync ${errorCount === 1 ? "error needs" : "errors need"} attention.`);
  if (error) parts.push(error);
  if (run.status === "failed" || errorCount || authorization) parts.push(url);
  const description = parts.join(" ");
  const values: Record<string, string | number> = {
    name: run.name,
    status: run.status,
    executionId: run.id,
    url,
    summary: summary || description,
    error,
    syncedCount,
    errorCount,
    skippedCount,
    activities,
  };
  // Never serialize whole results or dereference arbitrary paths into provider/tool data.
  const custom = spec.notification.template?.replace(/\{\{\s*(\w+)\s*\}\}/g, (token, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]).slice(0, 16000) : token,
  );
  if (custom?.trim()) return custom.trim();
  if (spec.notification.policy === "summary") return `${run.name}: ${summary}`;
  if (description) return `${run.name}: ${description}`;
  if (details.health) return `${run.name}: ${details.health}`;
  if (spec.notification.policy === "actionable")
    return `${run.name}: ${summary || "Review required."} ${url}`;
  return `${run.name}: ${run.status}`;
}

export async function completion(
  db: Db,
  run: Execution,
  spec: AutomationInput,
  origin: string,
): Promise<Delivery | undefined> {
  const { policy, channelId } = spec.notification;
  if (run.dryRun || policy === "never" || !["succeeded", "failed", "cancelled"].includes(run.status)) return;

  let syncCalls: SyncCall[] = [];
  if (spec.steps.some((step) => step.kind === "tool" || step.kind === "agent")) {
    const { rows } = await db.query<SyncCall>(
      `SELECT t.output FROM tool_invocations t JOIN executions e ON e.id=t.execution_id
       WHERE e.owner_id=$1 AND e.id=$2 AND ${syncInvocation}
       ORDER BY t.created_at,t.key`,
      [run.ownerId, run.id],
    );
    syncCalls = rows;
  }
  const details = describe(spec, run, syncCalls);
  if (!selected(policy, run.status, details)) return;
  if (
    policy === "state" ||
    (policy === "actionable" && (details.authorization || run.status === "failed") && !details.syncedCount)
  ) {
    const needsAuthorization = sql(
      db,
      `t.output->'activities' @> '[{"status":"needs_authorization"}]'::jsonb`,
      `json_type(t.output,'$.activities')='array' AND EXISTS (
         SELECT 1 FROM json_each(t.output,'$.activities') a
         WHERE CASE WHEN a.type='object' THEN a.value->>'status' END='needs_authorization'
       )`,
    );
    const { rows } = await db.query<Outcome & { authorization: boolean }>(
      `SELECT prior.status,prior.result,prior.error,EXISTS (
         SELECT 1 FROM execution_events v WHERE v.execution_id=prior.id
           AND v.type='failed' AND v.data->>'code'='authorization_required'
       ) OR EXISTS (
         SELECT 1 FROM tool_invocations t WHERE t.execution_id=prior.id AND ${syncInvocation}
           AND ${needsAuthorization}
       ) AS ${sql(db, "authorization", '"bool:authorization"')} FROM executions prior
       WHERE prior.owner_id=$1 AND prior.automation_id=$2 AND prior.id<>$3 AND NOT prior.dry_run
         AND prior.status IN ('succeeded','failed','cancelled')
       ORDER BY prior.created_at DESC,prior.id DESC LIMIT 1`,
      [run.ownerId, run.automationId, run.id],
    );
    const previous = rows[0] && describe(spec, rows[0]);
    if (policy === "state") {
      if (!previous || previous.state === details.state) return;
    } else if (previous && (previous.authorization || rows[0].authorization) && rows[0].error === run.error) {
      return;
    }
  }
  if (policy === "actionable" && details.syncedCount && !details.errorCount && run.status === "succeeded") {
    const sent = await db.query(
      `SELECT 1 FROM notifications WHERE owner_id=$1 AND execution_id=$2 AND status<>'failed'
       AND channel_id IS NOT DISTINCT FROM $3 AND dedup_key NOT LIKE 'approval:%' LIMIT 1`,
      [run.ownerId, run.id, channelId],
    );
    if (sent.rowCount) return;
  }
  return {
    ownerId: run.ownerId,
    executionId: run.id,
    channelId,
    message: render(spec, run, details, origin),
    dedupKey: `finished:${run.id}`,
  };
}
