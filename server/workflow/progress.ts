import type { PoolClient } from "pg";
import type { ExecutionStep, Step } from "../../shared/index.js";
import type { RunContext } from "../core.js";
import { transaction } from "../db.js";
import { conflict } from "../errors.js";

// Serialize short writes with lease replacement/cancellation, never with a remote call.
const lease = `
  SELECT id FROM executions
  WHERE id=$1 AND owner_id=$2 AND lease_token=$3 AND status='running'
    AND NOT cancel_requested AND lease_until>clock_timestamp()
  FOR UPDATE`;

function identity({ run }: RunContext) {
  return [run.id, run.ownerId, run.leaseToken];
}

export async function whileLeased<T>(ctx: RunContext, work: (db: PoolClient) => Promise<T>): Promise<T> {
  ctx.signal.throwIfAborted();
  return transaction(ctx.app.db, async (client) => {
    const locked = await client.query(lease, identity(ctx));
    if (!locked.rowCount) throw conflict("Execution lease lost");
    ctx.signal.throwIfAborted();
    return work(client);
  });
}

export async function completedSteps(ctx: RunContext) {
  const { rows } = await ctx.app.db.query<Pick<ExecutionStep, "key" | "status" | "output">>(
    `SELECT s.key,s.status,s.output FROM execution_steps s
     JOIN executions e ON e.id=s.execution_id
     WHERE e.id=$1 AND e.owner_id=$2 AND e.lease_token=$3 AND s.status IN ('succeeded','partial','skipped')`,
    identity(ctx),
  );
  return new Map(rows.map((row) => [row.key, row.status === "skipped" ? undefined : row.output]));
}

export async function previousResult({ app, run }: RunContext): Promise<unknown> {
  if (
    !run.automationId ||
    !run.spec.steps.some(
      (s) => s.when?.operator === "changed" || (s.kind === "condition" && s.condition.operator === "changed"),
    )
  ) {
    return undefined;
  }
  const { rows } = await app.db.query<{ result: unknown }>(
    `SELECT result FROM executions WHERE owner_id=$1 AND automation_id=$2 AND id<>$3
     AND status='succeeded' AND NOT dry_run ORDER BY finished_at DESC, id DESC LIMIT 1`,
    [run.ownerId, run.automationId, run.id],
  );
  return rows[0]?.result;
}

type Status = "running" | "succeeded" | "skipped" | "waiting" | "approval" | "failed";

export async function saveStep(
  ctx: RunContext,
  step: Step,
  status: Status,
  output?: unknown,
  error?: string,
) {
  ctx.signal.throwIfAborted();
  const { rows } = await ctx.app.db.query<{ started_at: Date; output: unknown; status: Status | "partial" }>(
    `WITH lease AS (${lease})
     INSERT INTO execution_steps AS s (execution_id,key,status,input,output,error,duration_ms)
     SELECT id,$4,CASE WHEN $5='succeeded' AND EXISTS (
       SELECT FROM tool_invocations WHERE execution_id=$1 AND status='partial'
         AND (key=$4 OR starts_with(key,$4||':turn:'))
     ) THEN 'partial' ELSE $5 END,$6::jsonb,$7::jsonb,$8,CASE WHEN $5='running' THEN NULL ELSE 0 END FROM lease
     ON CONFLICT (execution_id,key) DO UPDATE SET
       status=excluded.status,output=excluded.output,error=excluded.error,
       duration_ms=CASE WHEN excluded.status='running' THEN NULL ELSE
         least(2147483647,extract(epoch FROM clock_timestamp()-s.started_at)*1000)::int END
     WHERE s.status NOT IN ('succeeded','partial','skipped') AND s.input=excluded.input
     RETURNING started_at,output,status`,
    [...identity(ctx), step.id, status, JSON.stringify(step), JSON.stringify(output), error],
  );
  if (!rows[0]) throw conflict("Execution lease or step input changed");
  return rows[0];
}
