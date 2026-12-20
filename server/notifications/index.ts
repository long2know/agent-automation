import { type Notification, pageSchema } from "../../shared/index.js";
import type { Notifications, Register } from "../core.js";
import { like } from "../db.js";
import { notFound } from "../errors.js";
import { page, params } from "../pages.js";
import { finished, send } from "./outbox.js";
import { deliver } from "./worker.js";

export const notifications: Notifications = { send, finished, deliver };

// Quiet in-app messages enter the inbox only on delivery. External delivery history includes retries.
const visible = `owner_id=$1 AND (channel_id IS NOT NULL OR status<>'pending')`;

export const registerNotificationRoutes: Register = (api, app) => {
  api.get("/api/notifications", (request) => {
    const { q } = pageSchema.parse(request.query);
    return page<Notification>(
      app.db,
      `SELECT id,execution_id AS "executionId",channel_id AS "channelId",
         message,read,status,attempts,error,created_at AS "createdAt"
       FROM notifications WHERE ${visible} AND message ${like(app.db)} $2 ORDER BY created_at DESC,id`,
      [request.user.id, `%${q}%`],
      request.query,
    );
  });
  api.post("/api/notifications/:id/read", async (request, reply) => {
    const { id } = params.parse(request.params);
    const result = await app.db.query(`UPDATE notifications SET read=true WHERE ${visible} AND id=$2`, [
      request.user.id,
      id,
    ]);
    if (!result.rowCount) throw notFound();
    return reply.code(204).send();
  });
};
