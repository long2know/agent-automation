import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Database, DbClient, Queryable } from "./core.js";

function bind(value: unknown): SQLInputValue {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string" || typeof value === "bigint" || typeof value === "number") return value;
  if (value instanceof Uint8Array) return value;
  if (typeof value === "object") return JSON.stringify(value);
  throw new TypeError("Unsupported SQLite parameter");
}

// SQLite preserves declared column types through aliases, but not through SQL expressions.
function decode(value: SQLOutputValue, type: string | null) {
  if (value === null) return null;
  switch (type) {
    case "JSON_TEXT":
    case "json":
      return JSON.parse(String(value));
    case "TIMESTAMPTZ":
    case "date":
      return new Date(String(value));
    case "BOOLEAN":
    case "bool":
      return Boolean(value);
    case "BLOB":
      if (value instanceof Uint8Array) return Buffer.from(value);
      throw new TypeError("Expected SQLite binary data");
    default:
      return value;
  }
}

function databaseError(error: unknown): never {
  if (error instanceof Error && "errcode" in error) {
    switch (error.errcode) {
      case 1555: // SQLITE_CONSTRAINT_PRIMARYKEY
      case 2067: {
        // SQLITE_CONSTRAINT_UNIQUE
        const constraint = /UNIQUE constraint failed: index '(\w+)'/.exec(error.message)?.[1];
        throw Object.assign(error, { code: "23505", constraint });
      }
      case 787: // SQLITE_CONSTRAINT_FOREIGNKEY
        throw Object.assign(error, { code: "23503" });
      case 5: // SQLITE_BUSY
        throw Object.assign(error, { code: "53300" });
    }
  }
  throw error;
}

function configure(db: DatabaseSync) {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  let statementTime = "";
  let transactionTime = "";
  db.function("gen_random_uuid", () => randomUUID());
  db.function("now", () => transactionTime || statementTime);
  db.function("statement_timestamp", () => statementTime);
  db.function("clock_timestamp", () => new Date().toISOString());
  db.function("time_add", (date, ms) =>
    date === null || ms === null ? null : new Date(Date.parse(String(date)) + Number(ms)).toISOString(),
  );
  db.function("elapsed_ms", (end, start) => Date.parse(String(end)) - Date.parse(String(start)));
  db.function("greatest", (a, b) => (a === null || (b !== null && b > a) ? b : a));
  db.function("least", (a, b) => (a === null || (b !== null && b < a) ? b : a));
  db.function("starts_with", (text, prefix) => Number(String(text).startsWith(String(prefix))));
  db.function("json_equal", (a, b) =>
    a === null || b === null ? null : Number(isDeepStrictEqual(JSON.parse(String(a)), JSON.parse(String(b)))),
  );
  const query: Queryable["query"] = async <Row>(text: string, params: unknown[] = []) => {
    try {
      const statement = db.prepare(text);
      const values: Record<string, SQLInputValue> = {};
      for (const [i, value] of params.entries()) values[`$${i + 1}`] = bind(value);
      const columns = statement.columns();
      statementTime = new Date().toISOString();
      if (!db.isTransaction) transactionTime = statementTime;
      if (!columns.length) {
        const { changes } = statement.run(values);
        return { rows: [], rowCount: Number(changes) };
      }
      const rows = statement.all(values).map((raw) => {
        const row: Record<string, unknown> = {};
        for (const { name, type } of columns) {
          const alias = /^(bool|date|json):(\w+)$/.exec(name);
          row[alias?.[2] ?? name] = decode(raw[name], alias?.[1] ?? type);
        }
        return row as Row;
      });
      return { rows, rowCount: rows.length };
    } catch (error) {
      databaseError(error);
    }
  };
  return query;
}

export function sqlite(path: string): Database {
  const db = new DatabaseSync(path, { timeout: 5000 });
  const query = configure(db);
  // Hold the single connection across awaits until COMMIT/ROLLBACK. Independent
  // API and worker requests must never join another request's transaction.
  let available = Promise.resolve();
  let closed = false;
  async function connect(): Promise<DbClient> {
    if (closed) throw new Error("Database is closed");
    const previous = available;
    const lease = Promise.withResolvers<void>();
    available = lease.promise;
    await previous;
    return {
      dialect: "sqlite",
      query,
      execScript: (script) => db.exec(script),
      release: lease.resolve,
    };
  }
  return {
    dialect: "sqlite",
    connect,
    async query(text, params) {
      const client = await connect();
      try {
        return await client.query(text, params);
      } finally {
        client.release();
      }
    },
    async end() {
      closed = true;
      await available;
      db.close();
    },
  };
}
