import type { QueryResultRow } from "pg";
import { z } from "zod";
import { id, type Page, pageSchema } from "../shared/index.js";
import type { Db } from "./core.js";

export const params = z.object({ id });

export async function page<T extends QueryResultRow>(
  db: Db,
  sql: string,
  args: unknown[],
  query: unknown,
): Promise<Page<T>> {
  const { offset, limit } = pageSchema.parse(query);
  const { rows } = await db.query<T & { _total: number }>(
    `SELECT items.*, CAST(count(*) OVER() AS int) AS _total FROM (${sql}) items
     LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
    [...args, limit, offset],
  );
  let total = rows[0]?._total ?? 0;
  if (!rows.length && offset) {
    const count = await db.query<{ total: number }>(
      `SELECT CAST(count(*) AS int) AS total FROM (${sql}) t`,
      args,
    );
    total = count.rows[0].total;
  }
  const items = rows.map((row) => {
    const item: T & { _total?: number } = row;
    delete item._total;
    return item;
  });
  return { items, total };
}
