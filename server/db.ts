import { Pool } from "pg";
import type { Fields } from "../shared/index.js";
import type { Database, Db, DbClient, Queryable } from "./core.js";
import { sqlite } from "./sqlite.js";

export const isSqlite = (db: Queryable) => db.dialect === "sqlite";
export const sql = (db: Queryable, postgres: string, sqlite: string) => (isSqlite(db) ? sqlite : postgres);

// SQLite takes a write reservation at the start of the transaction, rather than per row.
export const lock = (db: Queryable, clause = "FOR UPDATE") => sql(db, clause, "");
export const inList = (db: Queryable, param: string, type: "uuid" | "text" = "uuid") =>
  sql(db, `=ANY(${param}::${type}[])`, ` IN (SELECT value FROM json_each(${param}))`);
export const like = (db: Queryable) => sql(db, "ILIKE", "LIKE");
export const jsonEqual = (db: Queryable, left: string, right: string) =>
  sql(db, `${left}=${right}::jsonb`, `json_equal(${left},${right})`);

export function pool(databaseUrl: string): Database {
  if (databaseUrl.startsWith("sqlite:")) return sqlite(databaseUrl.slice("sqlite:".length));
  return new Pool({
    connectionString: databaseUrl,
    max: 20,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 30000,
    options: "-c timezone=UTC",
  });
}

export async function transaction<T>(db: Database, work: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query(isSqlite(db) ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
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
