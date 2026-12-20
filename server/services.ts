import { pino } from "pino";
import { connectionStore } from "./connections.js";
import type { App, Config } from "./core.js";
import { pool } from "./db.js";
import { fitnessConnectors } from "./fitness/index.js";
import { notifications } from "./notifications/index.js";
import { providers } from "./providers/index.js";
import { runAgent } from "./runtime/index.js";
import { scheduler } from "./scheduler/index.js";
import { searchConnectors } from "./search/index.js";
import { internalConnectors, tools } from "./tools/index.js";
import { createVault } from "./vault.js";
import { executeWorkflow } from "./workflow/index.js";

export function services(config: Config, db = pool(config.databaseUrl)): App {
  const log = pino({
    level: config.logLevel,
    redact: {
      paths: ["req.headers", "headers", "credentials", "password", "authorization", "token", "config"],
      remove: true,
    },
  });
  db.on?.("error", () => log.error({ code: "database_connection" }, "Idle database connection failed"));
  const vault = createVault(config.keys);
  const native = [...internalConnectors, ...fitnessConnectors, ...searchConnectors(config)];
  return {
    config,
    db,
    log,
    vault,
    connections: connectionStore({ db, vault, config }),
    providers,
    tools,
    native,
    scheduler,
    notifications,
    executeWorkflow,
    runAgent,
  };
}
