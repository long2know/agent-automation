import { createApplication } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const { api } = await createApplication(config);
async function shutdown() {
  try {
    await api.close();
  } catch {
    api.log.error("API shutdown failed");
    process.exitCode = 1;
  }
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
await api.listen({ port: config.port, host: config.host });
