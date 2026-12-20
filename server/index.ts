import { hostname } from "node:os";
import { createApplication } from "./app.js";
import { loadConfig } from "./config.js";
import { pool } from "./db.js";
import { migrate } from "./migrate.js";
import { runWorker } from "./worker.js";

const config = loadConfig();
const db = pool(config.databaseUrl);
const workerId = process.argv.includes("--api-only") ? undefined : hostname();
const controller = new AbortController();
const shutdown = () => controller.abort();
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
try {
  if (workerId) await migrate(db);
  const { api, app } = await createApplication(config, db, workerId);
  try {
    await api.listen({ port: config.port, host: config.host });
    if (workerId) await runWorker(app, workerId, controller.signal);
    else if (!controller.signal.aborted)
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
  } finally {
    shutdown();
    await api.close();
  }
} finally {
  await db.end();
}
