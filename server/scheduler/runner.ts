import { type ExecutionStatus, platformSchema } from "../../shared/index.js";
import type { App, Queryable, RunContext, Scheduler } from "../core.js";
import { lock, sql, transaction } from "../db.js";
import { AppError, Suspension } from "../errors.js";
import { approve } from "../workflow/index.js";
import { whileLeased } from "../workflow/progress.js";
import { failure, type Outcome, record, timeout, transition } from "./lifecycle.js";
import { type ExecutionRow, toExecution } from "./rows.js";

const LEASE_MS = 30_000;
const HEARTBEAT_MS = 1_000;
const DEFAULT_CONCURRENCY = platformSchema.parse({}).concurrency;
type Claim = ExecutionRow & { lease_token: string; prior: ExecutionStatus };

const eligible = `
  FROM executions e JOIN users u ON u.id=e.owner_id JOIN platform p ON p.id=1
  WHERE (
    (e.status IN ('queued','waiting','approval') AND e.available_at<=statement_timestamp())
    OR (e.status='running' AND e.lease_until<=statement_timestamp())
    OR (e.status='approval' AND NOT EXISTS (
      SELECT 1 FROM approvals WHERE owner_id=e.owner_id AND execution_id=e.id
        AND status='pending' AND expires_at>statement_timestamp()))
  ) AND (e.cancel_requested OR (u.enabled AND (
    SELECT count(*) FROM executions r WHERE r.owner_id=e.owner_id
      AND r.status='running' AND r.lease_until>statement_timestamp()
  ) < coalesce(CAST(p.settings->>'concurrency' AS int),${DEFAULT_CONCURRENCY})))`;
const priority = "ORDER BY e.priority DESC,e.available_at,e.created_at,e.id LIMIT 1";

function leaseUntil(db: Queryable, duration: string) {
  return sql(
    db,
    `statement_timestamp()+${duration}*interval '1 millisecond'`,
    `time_add(statement_timestamp(),${duration})`,
  );
}

async function claim(app: App, workerId: string) {
  return transaction(app.db, async (client) => {
    // Serialize admission per owner. Re-evaluate capacity in a fresh READ COMMITTED
    // statement after taking the lock, so simultaneous workers cannot overbook it.
    const owner = await client.query<{ id: string }>(
      `SELECT u.id ${eligible} ${priority} ${lock(client, "FOR NO KEY UPDATE OF u")}`,
    );
    if (!owner.rowCount) return;
    const interrupted = sql(
      client,
      "greatest(0,extract(epoch FROM e.lease_until-e.updated_at)*1000)::int",
      "greatest(0,elapsed_ms(e.lease_until,e.updated_at))",
    );
    // SQLite RETURNING cannot see FROM aliases. Materialize the prior state before replacing the lease.
    const returning = sql(client, "e.*,ready.status AS prior", "*,(SELECT status FROM ready) AS prior");
    const { rows } = await client.query<Claim>(
      `WITH ready AS MATERIALIZED (
         SELECT e.id,e.status ${eligible} AND e.owner_id=$1 ${priority} ${lock(client, "FOR UPDATE OF e SKIP LOCKED")}
       )
       UPDATE executions AS e SET status='running',lease_token=gen_random_uuid(),worker_id=$2,
         lease_until=${leaseUntil(client, "$3")},
         started_at=coalesce(e.started_at,statement_timestamp()),updated_at=statement_timestamp(),
         attempt=CASE WHEN ready.status='queued' THEN e.attempt+1 ELSE greatest(e.attempt,1) END,
         elapsed_ms=e.elapsed_ms+CASE WHEN ready.status='running' THEN ${interrupted} ELSE 0 END,
         error=NULL
       FROM ready WHERE e.owner_id=$1 AND e.id=ready.id RETURNING ${returning}`,
      [owner.rows[0].id, workerId, LEASE_MS],
    );
    const run = rows[0];
    if (!run) return;
    const message =
      run.prior === "running"
        ? "Recovering an interrupted execution"
        : run.prior === "queued"
          ? "Execution started"
          : "Execution resumed";
    await record(client, run.id, "running", message, { attempt: run.attempt });
    return run;
  });
}

function context(app: App, row: Claim, signal: AbortSignal): RunContext {
  const ctx: RunContext = {
    app,
    run: { ...toExecution(row), spec: row.spec, leaseToken: row.lease_token, ancestry: row.ancestry },
    signal,
    key: "workflow",
    event: (type, message, data) => whileLeased(ctx, (client) => record(client, row.id, type, message, data)),
    load: (key) =>
      whileLeased(ctx, async (client) => {
        const { rows } = await client.query<{ value: unknown }>(
          "SELECT value FROM checkpoints WHERE execution_id=$1 AND key=$2",
          [row.id, key],
        );
        return rows[0]?.value;
      }),
    save: (key, value) =>
      whileLeased(ctx, async (client) => {
        await client.query(
          `INSERT INTO checkpoints (execution_id,key,value) VALUES ($1,$2,$3)
           ON CONFLICT (execution_id,key) DO UPDATE SET value=excluded.value`,
          [row.id, key, JSON.stringify(value ?? null)],
        );
      }),
    approve: (key, action, details) => approve(ctx, key, action, details),
  };
  return ctx;
}

async function execute(ctx: RunContext) {
  // Also stop waiting for an adapter that fails to observe cancellation promptly.
  ctx.signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  const stop = () => interrupted.reject(ctx.signal.reason);
  ctx.signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([ctx.app.executeWorkflow(ctx), interrupted.promise]);
  } finally {
    ctx.signal.removeEventListener("abort", stop);
  }
}

const leased = `owner_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp()`;

export const runNext: Scheduler["runNext"] = async (app, workerId, shutdown) => {
  if (shutdown.aborted) return false;
  const run = await claim(app, workerId);
  if (!run) return false;

  const args = [run.owner_id, run.id, run.lease_token];
  const started = performance.now();
  const elapsed = () => run.elapsed_ms + Math.ceil(performance.now() - started);
  const budget = run.spec.timeoutSeconds * 1000;
  const controller = new AbortController();
  const ctx = context(app, run, AbortSignal.any([shutdown, controller.signal]));
  const info = { workerId, executionId: run.id, automationId: run.automation_id };
  app.log.info({ ...info, source: run.source, attempt: run.attempt }, "Execution claimed");
  let lost = false;
  const renew = async () => {
    try {
      const { rows } = await app.db.query<{ cancel_requested: boolean }>(
        `UPDATE executions SET elapsed_ms=$4,updated_at=statement_timestamp(),
           lease_until=${leaseUntil(app.db, "$5")}
         WHERE ${leased} RETURNING cancel_requested`,
        [...args, elapsed(), LEASE_MS],
      );
      lost = !rows[0];
      if (lost || rows[0].cancel_requested) controller.abort();
    } catch {
      app.log.error(info, "Lease renewal failed; stopping execution");
      lost = true;
      controller.abort();
    }
  };
  let renewing: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    renewing ??= renew().finally(() => {
      renewing = undefined;
    });
  }, HEARTBEAT_MS);
  const deadline = setTimeout(() => controller.abort(timeout()), Math.max(1, budget - run.elapsed_ms));
  let outcome: Outcome;
  try {
    if (run.cancel_requested) outcome = { status: "cancelled" };
    else if (run.elapsed_ms >= budget) outcome = { status: "failed", error: timeout() };
    else outcome = { status: "succeeded", result: await execute(ctx) };
  } catch (error) {
    if (shutdown.aborted) {
      outcome = { status: "waiting", until: new Date() };
    } else if (controller.signal.aborted) {
      outcome =
        controller.signal.reason instanceof AppError
          ? { status: "failed", error: controller.signal.reason }
          : { status: "cancelled" };
    } else {
      if (!(error instanceof AppError || error instanceof Suspension)) {
        app.log.error(info, "Unexpected workflow failure");
      }
      outcome = failure(error, run.attempt, run.spec.retryLimit, new Date());
    }
  } finally {
    clearTimeout(deadline);
    clearInterval(heartbeat);
    await renewing;
  }
  if (lost) return true;

  const duration = elapsed();
  await transaction(app.db, async (client) => {
    const { rows } = await client.query<ExecutionRow>(
      `SELECT * FROM executions WHERE ${leased} ${lock(client)}`,
      args,
    );
    if (!rows[0]) return;
    if (rows[0].cancel_requested) outcome = { status: "cancelled" };
    else if (duration >= budget) outcome = { status: "failed", error: timeout() };
    await transition(app, client, rows[0], outcome, duration);
  });
  return true;
};
