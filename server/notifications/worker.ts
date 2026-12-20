import { type Notification, settingsSchema } from "../../shared/index.js";
import type { App, Notifications } from "../core.js";
import { AppError } from "../errors.js";
import { quietUntil } from "./outbox.js";
import { type PendingDelivery, webhook } from "./webhook.js";

const MAX_ATTEMPTS = 5;
const RETRY_WINDOW_SECONDS = 7 * 86400;

interface Claim extends PendingDelivery, Pick<Notification, "executionId" | "attempts"> {
  enabled: boolean;
  settings: unknown;
  lease: string;
}

interface Outcome {
  status: Notification["status"];
  error?: string;
  available?: Date;
  deferred?: boolean;
}

function failure(cause: unknown, attempt: number, interrupted: boolean): Outcome {
  const problem = cause instanceof AppError ? cause : undefined;
  if (problem?.code === "conflict") {
    return { status: "failed", error: "Webhook access changed. Review the destination before resending." };
  }
  const transient = !problem || problem.retryable || problem.status === 500 || problem.status === 425;
  const error = interrupted
    ? "Delivery interrupted before confirmation."
    : problem?.code === "webhook_response"
      ? `Webhook returned HTTP ${problem.status}.`
      : transient
        ? "Webhook temporarily unavailable."
        : "Webhook unavailable. Check the connection and permissions.";
  const minimum = problem?.retryAfter ?? 0;
  if (transient && attempt < MAX_ATTEMPTS && minimum <= RETRY_WINDOW_SECONDS) {
    const delay = Math.max(minimum, 5 * 2 ** (attempt - 1) * (1 + Math.random()));
    return { status: "pending", error, available: new Date(Date.now() + delay * 1000) };
  }
  return { status: "failed", error };
}

async function attempt(app: App, claim: Claim, signal: AbortSignal): Promise<Outcome> {
  if (!claim.enabled) return { status: "failed", error: "Notification account disabled." };
  if (claim.attempts > MAX_ATTEMPTS) {
    return { status: "failed", error: "Delivery interrupted. Check the destination before resending." };
  }
  if (signal.aborted) return { status: "pending", deferred: true };
  const settings = settingsSchema.safeParse(claim.settings);
  if (!settings.success) return { status: "failed", error: "Invalid notification settings." };
  const available = quietUntil(settings.data);
  if (available) return { status: "pending", deferred: true, available };
  if (claim.channelId || claim.channelRevision != null) {
    try {
      await webhook(app, claim, signal);
    } catch (cause) {
      return failure(cause, claim.attempts, signal.aborted);
    }
  }
  return { status: "sent" };
}

async function processClaim(app: App, claim: Claim, signal: AbortSignal) {
  const { status, error, available, deferred } = await attempt(app, claim, signal);
  const attempts = Math.min(MAX_ATTEMPTS, claim.attempts - (deferred ? 1 : 0));
  await app.db.query(
    `WITH applied AS (
       UPDATE notifications SET status=$4,error=$5,available_at=coalesce($6::timestamptz,now()),attempts=$7
       WHERE owner_id=$1 AND id=$2 AND status='pending' AND attempts=$3 AND available_at=$9::timestamptz
       RETURNING id,execution_id,status,attempts
     )
     INSERT INTO execution_events (execution_id,type,message,data)
     SELECT execution_id,'notification',
       CASE status WHEN 'sent' THEN 'Notification delivered' WHEN 'failed' THEN 'Notification failed'
         ELSE 'Notification retry scheduled' END,
       jsonb_build_object('notificationId',id,'status',status,'attempts',attempts)
     FROM applied WHERE execution_id IS NOT NULL AND NOT $8::boolean`,
    [claim.ownerId, claim.id, claim.attempts, status, error, available, attempts, !!deferred, claim.lease],
  );
  if (error) {
    app.log.warn(
      { notificationId: claim.id, executionId: claim.executionId, status, attempts },
      "Notification delivery did not complete",
    );
  }
}

export const deliver: Notifications["deliver"] = async (app, signal) => {
  if (signal.aborted) return;
  // Commit the lease before doing external I/O. A crashed worker consumes one attempt; a late
  // response cannot overwrite a newer claim. Retries carry the same provider idempotency key.
  const { rows } = await app.db.query<Claim>(
    `WITH due AS (
       SELECT n.owner_id,n.id,u.enabled,u.settings FROM notifications n JOIN users u ON u.id=n.owner_id
       WHERE n.status='pending' AND n.available_at<=now()
       ORDER BY n.available_at,n.id LIMIT $1 FOR UPDATE OF n SKIP LOCKED
     )
     UPDATE notifications n SET available_at=now()+interval '90 seconds',attempts=n.attempts+1
     FROM due WHERE n.id=due.id AND n.owner_id=due.owner_id
     RETURNING n.id,n.owner_id AS "ownerId",n.execution_id AS "executionId",
       n.channel_id AS "channelId",n.channel_revision AS "channelRevision",
       n.message,n.attempts,n.available_at::text AS lease,due.enabled,due.settings`,
    [app.config.workerConcurrency],
  );
  await Promise.all(rows.map((row) => processClaim(app, row, signal)));
};
