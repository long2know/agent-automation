import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import {
  activitySchema,
  agentSchema,
  automationSchema,
  connectionConfig,
  connectionSchema,
  memorySchema,
  modelRef,
  notificationSchema,
  platformSchema,
  promptFields,
  reasoning,
  settingsSchema,
  skillSchema,
  stepSchema,
  syncSchema,
  triggerSchema,
} from "../shared/index.js";
import { catalog } from "./catalog.js";

const schemas = {
  activity: activitySchema,
  pendingActivity: activitySchema.omit({ start: true }).partial({ type: true }),
  agent: agentSchema,
  automation: automationSchema,
  config: connectionConfig,
  connection: connectionSchema,
  memory: memorySchema,
  model: modelRef,
  notification: notificationSchema,
  platform: platformSchema,
  settings: settingsSchema,
  skill: skillSchema,
  step: stepSchema,
  sync: syncSchema,
  trigger: triggerSchema,
  chat: z
    .strictObject({ ...promptFields, model: modelRef.nullish(), reasoning: reasoning.nullish() })
    .omit({ session: true }),
};
await mkdir("dist/contracts", { recursive: true });
await writeFile("dist/contracts/version.txt", packageInfo.version);
await writeFile(
  "dist/contracts/schemas.json",
  JSON.stringify(
    Object.fromEntries(
      Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { io: "input" })]),
    ),
  ),
);
await writeFile("dist/contracts/manifests.json", JSON.stringify(catalog));
