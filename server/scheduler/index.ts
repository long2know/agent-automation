import type { Scheduler } from "../core.js";
import { cancel } from "./lifecycle.js";
import { enqueue, tick } from "./queue.js";
import { runNext } from "./runner.js";

export { registerAutomationRoutes } from "./routes.js";
export { type AutomationRow, type ExecutionRow, toAutomation, toExecution } from "./rows.js";

export const scheduler: Scheduler = { enqueue, tick, runNext, cancel };
