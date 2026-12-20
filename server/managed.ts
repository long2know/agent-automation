import { type ModelRef, platformSchema, type User } from "../shared/index.js";
import type { App, Config } from "./core.js";
import { jsonEqual } from "./db.js";

export function allowedAzure(config: Config, uid: string, admin: boolean) {
  if (!config.azure) return false;
  const { users } = config.azure;
  return users.length ? users.includes(`authentik:${uid}`) : admin;
}

export async function managedDefault({ db, config }: App, ownerId: string): Promise<ModelRef | undefined> {
  if (!config.azure) return;
  const { rows } = await db.query<{ id: string; settings: unknown }>(
    `SELECT c.id,p.settings FROM connections c JOIN platform p ON p.id=1
     WHERE c.owner_id=$1 AND c.managed AND c.deleted_at IS NULL`,
    [ownerId],
  );
  if (!rows[0] || platformSchema.parse(rows[0].settings).model) return;
  return { providerId: rows[0].id, model: config.azure.config.defaultModel };
}

// Per-owner IDs let existing model references and tool grants use the normal
// foreign keys. The key itself lives only in the operator's environment.
export async function syncAzure({ db, config }: App, user: User, uid: string) {
  if (!config.azure || !allowedAzure(config, uid, user.admin)) {
    await db.query(
      `UPDATE connections SET deleted_at=now(),status='disconnected',config='{}',
        revision=revision+1,access_revision=access_revision+1,updated_at=now()
       WHERE owner_id=$1 AND managed AND deleted_at IS NULL`,
      [user.id],
    );
    return;
  }
  await db.query(
    `INSERT INTO connections (owner_id,name,kind,config,managed) VALUES ($1,'Azure OpenAI (managed)','azure',$2,true)
     ON CONFLICT (owner_id) WHERE managed DO UPDATE SET
       config=excluded.config,revision=connections.revision+1,access_revision=connections.access_revision+1,
       updated_at=now(),deleted_at=NULL,last_success=NULL,status='unverified'
     WHERE connections.deleted_at IS NOT NULL OR NOT (${jsonEqual(db, "connections.config", "excluded.config")})`,
    [user.id, config.azure.config],
  );
}
