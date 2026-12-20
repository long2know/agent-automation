import { z } from "zod";
import {
  type Audit,
  type ManagedUser,
  pageSchema,
  platformSchema,
  type SearchHit,
  type Session,
  settingsSchema,
} from "../shared/index.js";
import { requireAdmin } from "./auth.js";
import { verifyModel } from "./connections.js";
import type { Register } from "./core.js";
import { canViewCredit } from "./credit.js";
import { audit, like, transaction } from "./db.js";
import { invalid, notFound } from "./errors.js";
import { managedDefault } from "./managed.js";
import { page, params } from "./pages.js";
import { cancelOwnerRuns } from "./scheduler/lifecycle.js";

const publicUser = "id,name,enabled,admin";

export const registerPlatformRoutes: Register = (api, app) => {
  const match = like(app.db);
  api.get("/api/session", async (request) => {
    return {
      user: request.user,
      copilotEnabled: Boolean(app.config.githubClientId),
      logoutUrl: app.config.logoutUrl && new URL(app.config.logoutUrl, request.publicOrigin).href,
      canViewAzureCredit: await canViewCredit(app, request.user.id),
      azureDefault: await managedDefault(app, request.user.id),
      stravaEnabled: Boolean(
        app.config.allowStravaApi && app.config.stravaClientId && app.config.stravaClientSecret,
      ),
    } satisfies Session;
  });
  api.put("/api/settings", async (request) => {
    const settings = settingsSchema.parse(request.body);
    if (settings.model) await verifyModel(app, request.user.id, settings.model);
    await app.db.query("UPDATE users SET settings=$2 WHERE id=$1", [request.user.id, settings]);
    return { ...request.user, settings };
  });
  api.get("/api/search", async (request) => {
    const { q } = pageSchema.parse(request.query);
    if (!q) return [];
    const { rows } = await app.db.query<SearchHit>(
      `
      SELECT * FROM (
        SELECT id,config->>'name' AS label,'agents' AS area FROM agents WHERE owner_id=$1
        UNION ALL SELECT id,config->>'name','skills' FROM skills WHERE owner_id=$1
        UNION ALL SELECT id,name,'automations' FROM automations WHERE owner_id=$1
        UNION ALL SELECT id,title,'chat' FROM conversations WHERE owner_id=$1
        UNION ALL SELECT id,name,'connections' FROM connections WHERE owner_id=$1 AND deleted_at IS NULL
        UNION ALL SELECT id,name,'history' FROM executions WHERE owner_id=$1
      ) hits WHERE label ${match} $2 ORDER BY area,label LIMIT 25`,
      [request.user.id, `%${q}%`],
    );
    return rows;
  });
  api.get("/api/admin/users", async (request) => {
    requireAdmin(request.user);
    const { q } = pageSchema.parse(request.query);
    return page<ManagedUser>(
      app.db,
      `SELECT ${publicUser} FROM users WHERE name ${match} $1 ORDER BY name,id`,
      [`%${q}%`],
      request.query,
    );
  });
  api.put("/api/admin/users/:id", async (request) => {
    requireAdmin(request.user);
    const { id } = params.parse(request.params);
    if (id === request.user.id) throw invalid("You cannot disable your own account");
    const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(request.body);
    return transaction(app.db, async (client) => {
      const { rows } = await client.query<ManagedUser>(
        `UPDATE users SET enabled=$2 WHERE id=$1 RETURNING ${publicUser}`,
        [id, enabled],
      );
      if (!rows[0]) throw notFound();
      if (!enabled) await cancelOwnerRuns(app, client, id);
      await audit(client, request.user.id, enabled ? "user.enabled" : "user.disabled", id);
      return rows[0];
    });
  });
  api.get("/api/admin/settings", async (request) => {
    requireAdmin(request.user);
    const { rows } = await app.db.query("SELECT settings FROM platform WHERE id=1");
    return platformSchema.parse(rows[0].settings);
  });
  api.put("/api/admin/settings", async (request) => {
    requireAdmin(request.user);
    const settings = platformSchema.parse(request.body);
    if (settings.model) await verifyModel(app, request.user.id, settings.model, true);
    await transaction(app.db, async (client) => {
      await client.query("UPDATE platform SET settings=$1 WHERE id=1", [settings]);
      await audit(client, request.user.id, "platform.updated", undefined, settings);
    });
    return settings;
  });
  api.get("/api/admin/audit", async (request) => {
    requireAdmin(request.user);
    const { q } = pageSchema.parse(request.query);
    return page<Audit>(
      app.db,
      `SELECT CAST(a.id AS text) AS id,u.name AS actor,a.action,a.resource_id AS "resourceId",
      a.details,a.created_at AS "createdAt" FROM audit_events a JOIN users u ON u.id=a.owner_id
      WHERE u.name ${match} $1 OR a.action ${match} $1 ORDER BY a.id DESC`,
      [`%${q}%`],
      request.query,
    );
  });
};
