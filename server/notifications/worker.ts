import { type Notification, settingsSchema } from "../../shared/index.js";
import type { App, Notifications } from "../core.js";
import { lock, sql, transaction } from "../db.js";
import { AppError } from "../errors.js";
import { type DeliveryEvent, quietUntil, recordDelivery } from "./outbox.js";
import { type PendingDelivery, webhook } from "./webhook.js";

const MAX_ATTEMPTS = 5;
const LEASE_MS = 90_000;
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
  const applied = await transaction(app.db, async (client) => {
    const { rows } = await client.query<DeliveryEvent>(
      `UPDATE notifications SET status=$4,error=$5,available_at=coalesce($6,now()),attempts=$7
       WHERE owner_id=$1 AND id=$2 AND status='pending' AND attempts=$3 AND available_at=$8
       RETURNING id,execution_id AS "executionId",status`,
      [claim.ownerId, claim.id, claim.attempts, status, error, available, attempts, claim.lease],
    );
    if (!rows[0]) return false;
    if (!deferred) await recordDelivery(client, rows[0], attempts);
    return true;
  });
  if (applied && error) {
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
  const { db } = app;
  const { rows } = await db.query<Claim>(
    `WITH due AS MATERIALIZED (
       SELECT n.owner_id,n.id,u.enabled,u.settings FROM notifications n JOIN users u ON u.id=n.owner_id
       WHERE n.status='pending' AND n.available_at<=now()
       ORDER BY n.available_at,n.id LIMIT $1 ${lock(db, "FOR UPDATE OF n SKIP LOCKED")}
     )
     UPDATE notifications SET attempts=attempts+1,
       available_at=${sql(db, "now()+$2*interval '1 millisecond'", "time_add(now(),$2)")}
     WHERE (owner_id,id) IN (SELECT owner_id,id FROM due)
     RETURNING id,owner_id AS "ownerId",execution_id AS "executionId",
       channel_id AS "channelId",channel_revision AS "channelRevision",
       message,attempts,CAST(available_at AS text) AS lease,
       (SELECT enabled FROM due WHERE due.id=notifications.id) AS ${sql(db, "enabled", '"bool:enabled"')},
       (SELECT settings FROM due WHERE due.id=notifications.id) AS ${sql(db, "settings", '"json:settings"')}`,
    [app.config.workerConcurrency, LEASE_MS],
  );
  await Promise.all(rows.map((row) => processClaim(app, row, signal)));
};
