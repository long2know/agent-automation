import { z } from "zod";
import { type Approval, type Fields, id, pageSchema } from "../../shared/index.js";
import type { DbClient, Register, RunContext } from "../core.js";
import { audit, jsonEqual, like, lock, sql, transaction } from "../db.js";
import { AppError, conflict, notFound, Suspension } from "../errors.js";
import { page, params } from "../pages.js";
import { assertSafeData } from "../tools/validation.js";
import { whileLeased } from "./progress.js";

const columns = `id,execution_id AS "executionId",action,details,expires_at AS "expiresAt",created_at AS "createdAt"`;
const filter = pageSchema.extend({
  status: z.enum(["pending", "approved", "rejected", "expired"]).optional(),
  executionId: id.optional(),
});
const decision = z.strictObject({ approve: z.boolean() });

async function record(
  client: DbClient,
  ownerId: string,
  executionId: string,
  approvalId: string,
  status: Approval["status"],
) {
  const action = status === "pending" ? "requested" : status;
  await audit(client, ownerId, `approval.${action}`, approvalId, { executionId });
  await client.query(`INSERT INTO execution_events (execution_id,type,message,data) VALUES ($1,$2,$3,$4)`, [
    executionId,
    `approval.${action}`,
    `Approval ${action}`,
    { approvalId },
  ]);
}

type Request = Pick<Approval, "id" | "status"> & { expiresAt: Date };

export async function approve(ctx: RunContext, key: string, action: string, details: Fields): Promise<void> {
  const { app, run } = ctx;
  if (run.dryRun) return;
  assertSafeData({ key, action, details });
  const request = await whileLeased(ctx, async (client): Promise<Request> => {
    const args = [run.ownerId, run.id, key, action, JSON.stringify(details)];
    const { rows } = await client.query<Request & { matches: boolean; overdue: boolean }>(
      `SELECT id,status,expires_at AS "expiresAt",
        expires_at<=clock_timestamp() AS ${sql(client, "overdue", '"bool:overdue"')},
        action=$4 AND ${jsonEqual(client, "details", "$5")} AS ${sql(client, "matches", '"bool:matches"')}
       FROM approvals WHERE owner_id=$1 AND execution_id=$2 AND key=$3 ${lock(client)}`,
      args,
    );
    const existing = rows[0];
    if (existing) {
      if (!existing.matches) throw conflict("Approval does not match the proposed action and inputs");
      if (existing.status !== "pending" || !existing.overdue) return existing;
      await client.query(
        `UPDATE approvals SET status='expired' WHERE owner_id=$1 AND execution_id=$2 AND id=$3`,
        [run.ownerId, run.id, existing.id],
      );
      await record(client, run.ownerId, run.id, existing.id, "expired");
      return { ...existing, status: "expired" };
    }
    const expiry = sql(
      client,
      "clock_timestamp()+$6*interval '1 second'",
      "time_add(clock_timestamp(),$6*1000)",
    );
    const created = await client.query<Request>(
      `INSERT INTO approvals (owner_id,execution_id,key,action,details,expires_at)
       VALUES ($1,$2,$3,$4,$5,${expiry})
       RETURNING id,status,expires_at AS "expiresAt"`,
      [...args, run.spec.approvalSeconds],
    );
    const pending = created.rows[0];
    await app.notifications.send(
      app,
      {
        ownerId: run.ownerId,
        executionId: run.id,
        message: `Approval required for ${run.name}`,
        urgent: true,
        dedupKey: `approval:${pending.id}`,
      },
      client,
    );
    await record(client, run.ownerId, run.id, pending.id, "pending");
    return pending;
  });
  // Suspension and permanent refusals must not roll back the persisted request or expiry.
  switch (request.status) {
    case "pending":
      throw new Suspension(request.expiresAt, "approval");
    case "rejected":
      throw new AppError(403, "approval_rejected", "The proposed action was rejected");
    case "expired":
      throw new AppError(410, "approval_expired", "The approval request expired");
    case "approved":
      return;
  }
}

export const registerApprovalRoutes: Register = (api, app) => {
  api.get("/api/approvals", (request) => {
    const { q, status, executionId } = filter.parse(request.query);
    return page<Approval>(
      app.db,
      `SELECT * FROM (
        SELECT ${columns},CASE WHEN status='pending' AND expires_at<=now() THEN 'expired' ELSE status END AS status
        FROM approvals WHERE owner_id=$1 AND (execution_id=$2 OR $2 IS NULL) AND action ${like(app.db)} $3
       ) a WHERE (status=$4 OR $4 IS NULL) ORDER BY "createdAt" DESC,id`,
      [request.user.id, executionId, `%${q}%`, status],
      request.query,
    );
  });

  api.post("/api/approvals/:id", async (request) => {
    const ownerId = request.user.id;
    const approvalId = params.parse(request.params).id;
    const { approve } = decision.parse(request.body);
    const result = await transaction(app.db, async (client) => {
      // Worker suspension and cancellation lock the execution before its approval.
      const { rows } = await client.query<{ id: string; active: boolean }>(
        `SELECT e.id,e.status IN ('running','approval') AND NOT e.cancel_requested AS ${sql(client, "active", '"bool:active"')}
         FROM approvals a JOIN executions e ON e.id=a.execution_id AND e.owner_id=a.owner_id
         WHERE a.owner_id=$1 AND a.id=$2 ${lock(client, "FOR UPDATE OF e")}`,
        [ownerId, approvalId],
      );
      const run = rows[0];
      if (!run) throw notFound();
      if (!run.active) throw conflict("This execution is no longer awaiting approval");
      const changed = await client.query<Approval>(
        `UPDATE approvals SET status=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE $4 END
         WHERE owner_id=$1 AND execution_id=$2 AND id=$3 AND status='pending' RETURNING ${columns},status`,
        [ownerId, run.id, approvalId, approve ? "approved" : "rejected"],
      );
      const approval = changed.rows[0];
      if (!approval) throw conflict("This request is no longer pending");
      await record(client, ownerId, run.id, approvalId, approval.status);
      await client.query(
        `UPDATE executions SET available_at=now(),updated_at=now()
         WHERE owner_id=$1 AND id=$2 AND status='approval'`,
        [ownerId, run.id],
      );
      return approval;
    });
    if (result.status === "expired") throw conflict("This request has expired");
    return result;
  });
};
