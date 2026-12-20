import { Pool, type PoolClient } from "pg";
import type { Fields } from "../shared/index.js";
import type { Db } from "./core.js";

export function pool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 20,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 30000,
    options: "-c timezone=UTC",
  });
}

export async function transaction<T>(db: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function audit(
  db: Db,
  ownerId: string,
  action: string,
  resourceId?: string,
  details: Fields = {},
) {
  await db.query("INSERT INTO audit_events (owner_id, action, resource_id, details) VALUES ($1,$2,$3,$4)", [
    ownerId,
    action,
    resourceId,
    details,
  ]);
}
