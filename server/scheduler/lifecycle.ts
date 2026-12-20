import type { PoolClient } from "pg";
import type { App, Scheduler } from "../core.js";
import { audit, transaction } from "../db.js";
import { AppError, notFound, Suspension } from "../errors.js";
import { enqueueDependents } from "./queue.js";
import { type ExecutionRow, toExecution } from "./rows.js";

export type Outcome =
  | { status: "succeeded"; result: unknown }
  | { status: "failed"; error: AppError }
  | { status: "cancelled" }
  | { status: "queued"; until: Date; error: AppError }
  | { status: "approval" | "waiting"; until: Date };

export const timeout = () => new AppError(408, "execution_timeout", "Execution timed out");

export function failure(error: unknown, attempt: number, retryLimit: number, now: Date): Outcome {
  if (error instanceof Suspension) return { status: error.reason, until: error.until };
  if (!(error instanceof AppError)) {
    return {
      status: "failed",
      error: new AppError(500, "execution_failed", "Execution failed unexpectedly"),
    };
  }
  if (error.retryable && attempt <= retryLimit) {
    const backoff = Math.min(300, 2 ** (attempt - 1)) * (1 + Math.random());
    const delay = Math.max(backoff, error.retryAfter ?? 0);
    const until = new Date(now.getTime() + Math.ceil(delay * 1000));
    if (Number.isFinite(until.getTime())) return { status: "queued", until, error };
  }
  return { status: "failed", error };
}

export async function record(
  client: PoolClient,
  executionId: string,
  type: string,
  message: string,
  data?: unknown,
) {
  await client.query(
    `INSERT INTO execution_events (execution_id,type,message,data) VALUES ($1,$2,$3,$4::jsonb)`,
    [executionId, type, message, JSON.stringify(data)],
  );
}

const messages = {
  succeeded: "Execution completed",
  failed: "Execution failed",
  cancelled: "Execution cancelled",
  queued: "Retry scheduled",
  waiting: "Execution paused",
  approval: "Awaiting approval",
};

type Terminal = Exclude<Outcome, { until: Date }>;

async function closeOutstanding(client: PoolClient, run: ExecutionRow, outcome: Terminal): Promise<Terminal> {
  const reconcile = "A tool may have made changes. Verify its outcome before starting another run.";
  const incomplete = "Execution ended without a confirmed result";
  const reason =
    outcome.status === "failed"
      ? outcome.error.message
      : outcome.status === "cancelled"
        ? messages.cancelled
        : incomplete;
  // A pending approval has not dispatched. An interrupted write without a replay guarantee
  // may have committed externally, even if the caller cancelled or timed out.
  const { rows } = await client.query<{ uncertain: boolean; incomplete: boolean; partial: boolean }>(
    `WITH pending AS (
       SELECT key,status='running' AND NOT $2 AND effect IS DISTINCT FROM 'read' AND NOT resumable AS uncertain
       FROM tool_invocations WHERE execution_id=$1 AND status IN ('running','approval','waiting')
     ), tools AS (
       UPDATE tool_invocations t SET
         status=CASE WHEN p.uncertain THEN 'needs_reconciliation' ELSE $3 END,
         error=CASE WHEN p.uncertain THEN $5 ELSE $4 END,
         duration_ms=least(2147483647,greatest(0,extract(epoch FROM statement_timestamp()-t.created_at)*1000))::int
       FROM pending p WHERE t.execution_id=$1 AND t.key=p.key RETURNING t.status
     ), steps AS (
       UPDATE execution_steps SET status=$3,error=$4,
         duration_ms=least(2147483647,greatest(0,extract(epoch FROM statement_timestamp()-started_at)*1000))::int
       WHERE execution_id=$1 AND status IN ('running','approval','waiting') RETURNING key
     )
     SELECT EXISTS (SELECT FROM tools WHERE status='needs_reconciliation') AS uncertain,
       EXISTS (SELECT FROM tools) OR EXISTS (SELECT FROM steps) AS incomplete,
       EXISTS (SELECT FROM tool_invocations WHERE execution_id=$1 AND status='partial') AS partial`,
    [run.id, run.dry_run, outcome.status === "cancelled" ? "cancelled" : "failed", reason, reconcile],
  );
  const work = rows[0];
  if (work.uncertain) await record(client, run.id, "tool.needs_reconciliation", reconcile);
  if (outcome.status !== "succeeded") return outcome;
  if (work.uncertain)
    return { status: "failed", error: new AppError(409, "needs_reconciliation", reconcile) };
  if (work.incomplete)
    return { status: "failed", error: new AppError(500, "execution_incomplete", incomplete) };
  if (work.partial) {
    return {
      status: "failed",
      error: new AppError(
        422,
        "partial_failure",
        "An operation completed only partially. Review the execution details.",
      ),
    };
  }
  return outcome;
}

// The caller holds the execution row lock, including through outbox and dependency writes.
export async function transition(
  app: App,
  client: PoolClient,
  run: ExecutionRow,
  outcome: Outcome,
  elapsed: number,
) {
  const result = outcome.status === "succeeded" ? JSON.stringify(outcome.result) : null;
  if (!("until" in outcome)) outcome = await closeOutstanding(client, run, outcome);
  const { status } = outcome;
  const args = [run.owner_id, run.id];
  let until = "until" in outcome ? outcome.until : null;
  if (status === "approval") {
    // The user may already have decided between the approval commit and Suspension.
    // A later decision takes this same lock and wakes the suspended row itself.
    const pending = await client.query(
      "SELECT 1 FROM approvals WHERE owner_id=$1 AND execution_id=$2 AND status='pending' LIMIT 1",
      args,
    );
    if (!pending.rowCount) until = null;
  }
  const error = "error" in outcome ? outcome.error : undefined;
  const terminal = !("until" in outcome);
  const { rows } = await client.query<ExecutionRow>(
    `UPDATE executions SET status=$3,elapsed_ms=$4,error=$5,result=$6::jsonb,
       lease_token=NULL,lease_until=NULL,worker_id=NULL,cancel_requested=($3='cancelled'),
       available_at=coalesce($7,now()),updated_at=clock_timestamp(),
       finished_at=CASE WHEN $8 THEN clock_timestamp() END
     WHERE owner_id=$1 AND id=$2 RETURNING *`,
    [...args, status, elapsed, error?.message, result, until, terminal],
  );
  const finished = rows[0];
  app.log.info(
    {
      executionId: run.id,
      automationId: run.automation_id,
      workerId: run.worker_id,
      status,
      durationMs: elapsed,
      attempt: run.attempt,
      code: error?.code,
    },
    "Execution transitioning",
  );
  await record(
    client,
    run.id,
    status,
    outcome.status === "failed" ? outcome.error.message : messages[status],
    {
      attempt: run.attempt,
      code: error?.code,
      availableAt: until ?? undefined,
    },
  );
  if (!terminal) return;

  await client.query(
    "UPDATE approvals SET status='expired' WHERE owner_id=$1 AND execution_id=$2 AND status='pending'",
    args,
  );
  if (run.automation_id && !run.dry_run) {
    await client.query(
      `UPDATE automations SET last_run=$3,last_status=$4,last_duration_ms=$5 WHERE owner_id=$1 AND id=$2`,
      [run.owner_id, run.automation_id, run.started_at ?? run.created_at, status, elapsed],
    );
  }
  await app.notifications.finished(app, toExecution(finished), finished.spec, client);
  await enqueueDependents(client, finished);
}

export async function cancelOwnerRuns(app: App, client: PoolClient, ownerId: string) {
  const { rows } = await client.query<ExecutionRow>(
    `SELECT * FROM executions WHERE owner_id=$1 AND finished_at IS NULL
      ORDER BY id FOR UPDATE`,
    [ownerId],
  );
  for (const run of rows) {
    if (run.status === "running") continue;
    await transition(app, client, run, { status: "cancelled" }, run.elapsed_ms);
  }
  await client.query("UPDATE executions SET cancel_requested=true WHERE owner_id=$1 AND status='running'", [
    ownerId,
  ]);
}

export const cancel: Scheduler["cancel"] = async (app, ownerId, executionId) => {
  await transaction(app.db, async (client) => {
    const args = [ownerId, executionId];
    const { rows } = await client.query<ExecutionRow & { leased: boolean }>(
      `SELECT *,status='running' AND lease_until>clock_timestamp() AS leased
       FROM executions WHERE owner_id=$1 AND id=$2 FOR UPDATE`,
      args,
    );
    const run = rows[0];
    if (!run) throw notFound();
    if (run.finished_at || (run.leased && run.cancel_requested)) return;
    await audit(client, ownerId, "execution.cancelled", executionId);
    if (run.leased) {
      await client.query("UPDATE executions SET cancel_requested=true WHERE owner_id=$1 AND id=$2", args);
      await record(client, executionId, "cancel.requested", "Cancellation requested");
    } else {
      await transition(app, client, run, { status: "cancelled" }, run.elapsed_ms);
    }
  });
};
