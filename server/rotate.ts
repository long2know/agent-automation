import { loadConfig } from "./config.js";
import { rotateCredentials } from "./connections.js";
import { pool } from "./db.js";
import { createVault } from "./vault.js";

const config = loadConfig();
const db = pool(config.databaseUrl);
try {
  await rotateCredentials({ db, vault: createVault(config.keys) });
} finally {
  await db.end();
}
