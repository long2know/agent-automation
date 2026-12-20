import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { databaseUrl } from "./config.js";
import type { Database } from "./core.js";
import { isSqlite, pool, transaction } from "./db.js";

export async function migrate(db: Database): Promise<void> {
  const directory = isSqlite(db) ? "migrations/sqlite" : "migrations";
  const versions = (await readdir(directory)).filter((file) => /^\d+_\w+\.sql$/.test(file)).sort();
  if (!versions.length) throw new Error("No database migrations found");
  await transaction(db, async (client) => {
    if (!isSqlite(db)) await client.query("SELECT pg_advisory_xact_lock(801322)");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT (now()))`);
    for (const version of versions) {
      const sql = await readFile(`${directory}/${version}`, "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const applied = await client.query<{ checksum: string }>(
        "SELECT checksum FROM schema_migrations WHERE name=$1",
        [version],
      );
      if (applied.rows[0]) {
        if (applied.rows[0].checksum !== checksum) throw new Error(`Migration changed: ${version}`);
        continue;
      }
      if (client.execScript) client.execScript(sql);
      else await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name,checksum) VALUES ($1,$2)", [version, checksum]);
    }
  });
}

if (import.meta.main) {
  const db = pool(databaseUrl());
  try {
    await migrate(db);
  } finally {
    await db.end();
  }
}
