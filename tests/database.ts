import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "../server/core.js";
import { migrate } from "../server/migrate.js";

export async function testDatabase() {
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const url = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL) : undefined;
  const directory = url ? undefined : await mkdtempDisposable(join(tmpdir(), "automation-test-"));
  // Every pooled connection, including concurrent workers, uses this schema only.
  url?.searchParams.set("options", `-c timezone=UTC -c search_path=${schema}`);
  let created = false;
  return {
    schema,
    env: {
      DATABASE_URL: url?.href,
      SQLITE_PATH: directory && join(directory.path, "test.sqlite"),
    },
    async prepare(db: Database) {
      if (url) {
        if (!created) {
          await db.query(`CREATE SCHEMA "${schema}"`);
          created = true;
        }
        assert.equal((await db.query("SHOW search_path")).rows[0].search_path, schema);
      }
      await migrate(db);
    },
    async close(db: Database) {
      try {
        if (created) await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await db.end();
        await directory?.remove();
      }
    },
  };
}
