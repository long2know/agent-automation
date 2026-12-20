import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { platformSchema } from "../shared/index.js";
import { loadConfig } from "./config.js";
import type { App } from "./core.js";
import { transaction } from "./db.js";
import { AppError } from "./errors.js";
import { services } from "./services.js";

export async function cleanup(app: App) {
  await transaction(app.db, async (client) => {
    const { rows } = await client.query("SELECT settings FROM platform WHERE id=1");
    const policy = platformSchema.parse(rows[0].settings);
    await client.query(
      `DELETE FROM activity_files WHERE expires_at <= now()
      OR created_at < now()-make_interval(days=>$1)`,
      [policy.artifactDays],
    );
    await client.query(
      `DELETE FROM conversations c WHERE updated_at < now()-make_interval(days=>$1)
      AND NOT EXISTS(SELECT FROM executions e WHERE e.conversation_id=c.id AND e.finished_at IS NULL)
      AND NOT EXISTS(SELECT FROM messages m JOIN executions e ON e.id=m.execution_id
        WHERE m.owner_id=c.owner_id AND m.conversation_id=c.id AND e.finished_at IS NULL)`,
      [policy.conversationDays],
    );
    await client.query("DELETE FROM executions WHERE finished_at < now()-make_interval(days=>$1)", [
      policy.executionDays,
    ]);
    await client.query(
      `DELETE FROM notifications WHERE status<>'pending'
      AND created_at < now()-make_interval(days=>$1)`,
      [policy.executionDays],
    );
    await client.query("DELETE FROM workers WHERE last_seen < now()-interval '1 day'");
  });
}

export async function runWorker(app: App, workerId: string, signal: AbortSignal): Promise<void> {
  const loop = async (task: string, periodMs: number, run: () => Promise<boolean> | Promise<void>) => {
    while (!signal.aborted) {
      let delay = periodMs;
      try {
        const busy = await run();
        if (busy) continue;
      } catch (error) {
        if (signal.aborted) return;
        app.log.error(
          { task, workerId, code: error instanceof AppError ? error.code : "internal" },
          "Worker task failed",
        );
        delay = 5000;
      }
      try {
        await sleep(delay, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  };
  await Promise.all([
    loop("heartbeat", 5000, async () => {
      await app.db.query(
        `INSERT INTO workers(id) VALUES ($1)
        ON CONFLICT (id) DO UPDATE SET last_seen=now()`,
        [workerId],
      );
    }),
    loop("schedule", 2000, () => app.scheduler.tick(app)),
    ...Array.from({ length: app.config.workerConcurrency }, () =>
      loop("execute", 750, () => app.scheduler.runNext(app, workerId, signal)),
    ),
    loop("delivery", 2000, () => app.notifications.deliver(app, signal)),
    loop("retention", 3600000, () => cleanup(app)),
  ]);
  await app.db.query("DELETE FROM workers WHERE id=$1", [workerId]);
}

if (import.meta.main) {
  const app = services(loadConfig());
  const workerId = hostname();
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  try {
    if (process.argv.includes("--health")) {
      const { rowCount } = await app.db.query(
        "SELECT 1 FROM workers WHERE id=$1 AND last_seen>now()-interval '30 seconds'",
        [workerId],
      );
      if (!rowCount) process.exitCode = 1;
    } else {
      await runWorker(app, workerId, controller.signal);
    }
  } finally {
    await app.db.end();
  }
}
