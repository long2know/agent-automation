import { DateTime } from "luxon";
import { type Notification, type Settings, settingsSchema } from "../../shared/index.js";
import type { App, Db, DbClient, Delivery, Notifications } from "../core.js";
import { lock, transaction } from "../db.js";
import { AppError, conflict, invalid, notFound } from "../errors.js";
import { endpoint } from "../network.js";
import { completion } from "./policy.js";
import { notificationText } from "./webhook.js";

export function quietUntil({ quietHours, timezone }: Settings, now = new Date()): Date | null {
  if (!quietHours || quietHours.start === quietHours.end) return null;
  const { start, end } = quietHours;
  const local = DateTime.fromJSDate(now, { zone: timezone });
  const clock = local.toFormat("HH:mm");
  const overnight = start > end;
  if (overnight ? clock < start && clock >= end : clock < start || clock >= end) return null;
  const day = overnight && clock >= start ? local.plus({ days: 1 }) : local;
  const [hour, minute] = end.split(":").map(Number);
  let release = day.set({ hour, minute, second: 0, millisecond: 0 });
  // A spring-forward gap has no exact wall-clock end. Use the first minute after the gap.
  if (release.hour !== hour || release.minute !== minute) {
    while (release > local && release.minus({ minutes: 1 }).offset === release.offset) {
      release = release.minus({ minutes: 1 });
    }
  }
  const first = release.getPossibleOffsets().find((candidate) => candidate > local);
  return (first ?? release).toJSDate();
}

interface Recipient {
  settings: unknown;
  channelId: string | null;
  channelRevision: number | null;
  endpoint: string | null;
}

function inTransaction(db: Db, work: (client: DbClient) => Promise<void>) {
  return "release" in db ? work(db) : transaction(db, work);
}

export type DeliveryEvent = Pick<Notification, "id" | "executionId" | "status">;

// Only an inserted or successfully fenced delivery can write history, in the same transaction.
export async function recordDelivery(
  db: DbClient,
  { id, executionId, status }: DeliveryEvent,
  attempts?: number,
) {
  if (!executionId) return;
  const message = {
    sent: "Notification delivered",
    failed: "Notification failed",
    pending: attempts === undefined ? "Notification queued" : "Notification retry scheduled",
  }[status];
  await db.query(
    `INSERT INTO execution_events (execution_id,type,message,data) VALUES ($1,'notification',$2,$3)`,
    [executionId, message, { notificationId: id, status, attempts }],
  );
}

async function enqueue(app: App, db: DbClient, delivery: Delivery, finalizing: boolean) {
  const { ownerId, executionId, channelId, channelRevision, dedupKey, urgent } = delivery;
  const text = notificationText(delivery.message);
  if (!text || !dedupKey.trim() || dedupKey.includes("\0") || Buffer.byteLength(dedupKey) > 1024) {
    throw invalid("A notification requires a message and a valid deduplication key");
  }
  if (!channelId && channelRevision !== undefined) throw invalid("A webhook connection is required");

  // Check grants without opening credentials or borrowing a second connection from the pool.
  // Keep the approved revision stable through insertion without waiting on an edit or disconnect.
  const { rows } = await db.query<Recipient>(
    `SELECT u.settings,c.id AS "channelId",c.access_revision AS "channelRevision",c.endpoint FROM users u
     LEFT JOIN (
       SELECT id,access_revision,config->>'endpoint' AS endpoint FROM connections c
       WHERE c.id=$3 AND c.kind='webhook' AND c.deleted_at IS NULL
         AND c.status NOT IN ('disconnecting','disconnected','authorization')
         AND (c.owner_id=$1 OR (c.visibility<>'private' AND EXISTS (
           SELECT 1 FROM access_grants WHERE user_id=$1 AND connection_id=c.id)))
         AND EXISTS (SELECT 1 FROM users WHERE id=c.owner_id AND enabled)
       ${lock(db, "FOR SHARE OF c SKIP LOCKED")}
     ) c ON true
     WHERE u.id=$1 AND u.enabled AND (EXISTS (
       SELECT 1 FROM executions WHERE owner_id=u.id AND id=$2 AND NOT dry_run) OR $2 IS NULL)`,
    [ownerId, executionId, channelId],
  );
  const recipient = rows[0];
  if (!recipient) {
    if (finalizing) return;
    throw notFound();
  }

  let error: string | null = null;
  if (channelId) {
    try {
      if (!recipient.channelId || !recipient.endpoint || recipient.channelRevision == null) throw notFound();
      if (channelRevision !== undefined && channelRevision !== recipient.channelRevision) {
        throw conflict("Webhook access changed. Review the destination before sending.");
      }
      endpoint(app.config, recipient.endpoint);
    } catch (cause) {
      if (!finalizing || !(cause instanceof AppError)) throw cause;
      error = "Webhook unavailable. Check the connection and its permissions.";
    }
  }

  const settings = settingsSchema.safeParse(recipient.settings);
  if (!urgent && !settings.success) error = "Invalid notification settings.";
  const available = urgent || error || !settings.success ? null : quietUntil(settings.data);
  const status = error ? "failed" : channelId || available ? "pending" : "sent";
  const queued = await db.query<DeliveryEvent>(
    `INSERT INTO notifications
       (owner_id,execution_id,channel_id,message,dedup_key,available_at,status,attempts,error,channel_revision)
     VALUES ($1,$2,$3,$4,$5,coalesce($6,now()),$7,$8,$9,$10)
     ON CONFLICT (owner_id,dedup_key) DO NOTHING
     RETURNING id,execution_id AS "executionId",status`,
    [
      ownerId,
      executionId,
      recipient.channelId,
      text,
      dedupKey,
      available,
      status,
      status === "sent" ? 1 : 0,
      error,
      recipient.channelRevision,
    ],
  );
  if (queued.rows[0]) await recordDelivery(db, queued.rows[0]);
}

export const send: Notifications["send"] = (app, delivery, db = app.db) =>
  inTransaction(db, (client) => enqueue(app, client, delivery, false));

export const finished: Notifications["finished"] = (app, run, spec, db = app.db) =>
  inTransaction(db, async (client) => {
    const delivery = await completion(
      client,
      run,
      spec,
      `${app.config.publicOrigin ?? ""}${app.config.basePath ?? ""}`,
    );
    if (delivery) await enqueue(app, client, delivery, true);
  });
