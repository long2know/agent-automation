import { z } from "zod";
import {
  activitySchema,
  connectionConfig,
  type Effect,
  id,
  name,
  syncSchema,
  type ToolDefinition,
} from "../../shared/index.js";
import type { NativeConnector, ResolvedConnection, RunContext } from "../core.js";
import { forbidden, invalid, notFound, unsupported } from "../errors.js";
import { listActivities, listSchema, readSource, summarySchema, trainingSummary } from "./discovery.js";
import { endurain } from "./endurain.js";
import { activityId, stravaId } from "./identifiers.js";
import { historySchema, importStatus, records } from "./records.js";
import { checkSource, disconnectStrava, testStrava } from "./strava.js";
import { syncActivities } from "./sync.js";

export { registerFitnessRoutes } from "./routes.js";

const count = z.int().nonnegative();
const syncOutput = z.strictObject({
  syncedCount: count,
  skippedCount: count,
  errorCount: count,
  activities: z.array(
    z.strictObject({
      stravaId,
      title: z.string(),
      status: name,
      activityId: activityId.optional(),
    }),
  ),
});
const record = z.strictObject({
  id,
  sourceId: id,
  destinationId: id,
  stravaId,
  title: z.string(),
  status: name,
  activityId: activityId.nullable(),
  jobId: activityId.nullable(),
  error: z.string().nullable(),
  attempts: count,
  updatedAt: z.iso.datetime(),
});
const metrics = {
  count,
  distanceMeters: z.number().nullable(),
  durationSeconds: z.number().nullable(),
  elevationMeters: z.number().nullable(),
};
const period = z.strictObject({
  ...metrics,
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  byType: z.array(z.strictObject({ ...metrics, type: name })),
});
const activityInput = z.strictObject({ stravaId });
const historyInput = historySchema.omit({ sourceId: true }).strict();
const jobInput = z.strictObject({ jobId: id });
const destinationInput = z.strictObject({ activityId: id });
const destinationPage = listSchema.pick({ page: true, limit: true });
const destinationActivity = z.object({
  id,
  name: z.string().optional(),
  activity_type: z.string().optional(),
  strava_activity_id: stravaId.nullish(),
  distance: z.number().nullish(),
  total_elapsed_time: z.number().nullish(),
  total_ascent: z.number().nullish(),
});
const importInput = z.strictObject({
  sourceId: id,
  stravaId,
  mappings: syncSchema.shape.mappings,
  archiveDays: syncSchema.shape.archiveDays,
});

function tool(
  name: string,
  description: string,
  effect: Effect,
  input: z.ZodType,
  output: z.ZodType,
): ToolDefinition {
  const connectionKind = name.startsWith("endurain.") ? "endurain" : "strava";
  return {
    name,
    description,
    effect,
    connectionKind,
    agentAllowed: connectionKind === "strava",
    inputSchema: z.toJSONSchema(input, { io: "input" }),
    outputSchema: z.toJSONSchema(output),
  };
}

function syncTool(
  name: string,
  description: string,
  effect: "create" | "update",
  input: z.ZodType,
): ToolDefinition {
  return {
    ...tool(name, description, effect, input, syncOutput),
    failureCountField: "errorCount",
    resumable: true,
    supportsPreview: true,
    notifyOnCompletion: true,
  };
}

function sourceAccess(ctx: RunContext, source: ResolvedConnection) {
  if (source.ownerId !== ctx.run.ownerId) throw forbidden();
  checkSource(ctx.app, source);
  if (source.config.auth !== "export" && ctx.run.spec.steps.some((step) => step.kind === "agent")) {
    throw unsupported("Use your own exports, not Strava API data, in workflows with AI agents");
  }
}

const stravaConnector: NativeConnector = {
  manifest: {
    id: "strava",
    name: "Strava",
    version: "1.0.0",
    icon: "Sport",
    description: "Discover activity metadata and synchronize supplied original files to Endurain.",
    authentication: ["export", "oauth"],
    configurationSchema: z.toJSONSchema(
      z.discriminatedUnion("auth", [
        z.strictObject({ auth: z.literal("export"), accountId: name }),
        z.strictObject({ auth: z.literal("oauth"), accountId: stravaId.optional() }),
      ]),
      { io: "input" },
    ),
    capabilities: ["exported originals", "metadata", "incremental synchronization", "training summaries"],
    rateLimit: "Strava API quotas and Retry-After; no original-file downloads or AI access to API data",
    tools: [
      tool(
        "strava.listActivities",
        "List activities newest first, applying sport and date filters before paging.",
        "read",
        listSchema,
        z.array(activitySchema),
      ),
      tool(
        "strava.getActivity",
        "Read one activity by its exact Strava ID.",
        "read",
        activityInput,
        activitySchema,
      ),
      tool(
        "strava.getActivityMetadata",
        "Get activity metadata, not original file contents.",
        "read",
        activityInput,
        activitySchema,
      ),
      tool(
        "fitness.previewSync",
        "Preview eligible activities, pending jobs and missing files without importing.",
        "read",
        syncSchema,
        syncOutput,
      ),
      syncTool(
        "fitness.syncActivities",
        "Import supplied original files and verify metadata on the specified Endurain connection.",
        "create",
        syncSchema,
      ),
      tool(
        "fitness.getSyncHistory",
        "Read synchronization checkpoints for this source.",
        "read",
        historyInput,
        z.strictObject({ items: z.array(record), total: count }),
      ),
      tool(
        "fitness.getTrainingSummary",
        "Compare training by sport against the preceding period. Missing totals are null.",
        "read",
        summarySchema,
        z.strictObject({ current: period, previous: period }),
      ),
    ],
  },
  test: testStrava,
  disconnect: disconnectStrava,
  async execute(ctx, call, source) {
    if (!source) throw invalid("Select a Strava source");
    sourceAccess(ctx, source);
    switch (call.name) {
      case "strava.listActivities":
        return listActivities(ctx.app, source, listSchema.parse(call.input), ctx.signal);
      case "strava.getActivity":
      case "strava.getActivityMetadata":
        return readSource(ctx.app, source, activityInput.parse(call.input).stravaId, ctx.signal);
      case "fitness.previewSync":
      case "fitness.syncActivities":
        return syncActivities(ctx, source, syncSchema.parse(call.input), {
          preview: call.name === "fitness.previewSync",
        });
      case "fitness.getSyncHistory":
        return records(ctx.app.db, ctx.run.ownerId, {
          ...historyInput.parse(call.input),
          sourceId: source.id,
        });
      case "fitness.getTrainingSummary":
        return trainingSummary(ctx.app, source, summarySchema.parse(call.input), ctx.signal);
      default:
        throw notFound();
    }
  },
};

const endurainConnector: NativeConnector = {
  manifest: {
    id: "endurain",
    name: "Endurain",
    version: "1.0.0",
    icon: "HeartPulse",
    description: "Import original activities and verify Endurain ingestion and mapped metadata.",
    authentication: ["bearer", "key"],
    configurationSchema: z.toJSONSchema(
      connectionConfig
        .pick({ endpoint: true, accountId: true })
        .required({ accountId: true })
        .extend({ auth: z.enum(["bearer", "key"]).default("bearer") }),
      { io: "input" },
    ),
    capabilities: ["activity lookup", "file import", "metadata update", "import status"],
    rateLimit: "Follow Retry-After; reconcile ambiguous uploads before retrying",
    tools: [
      tool(
        "endurain.listActivities",
        "List Endurain activity summaries without private notes.",
        "read",
        destinationPage,
        z.array(destinationActivity),
      ),
      tool(
        "endurain.getActivity",
        "Look up a single Endurain activity summary by UUID.",
        "read",
        destinationInput,
        destinationActivity,
      ),
      syncTool(
        "endurain.importActivity",
        "Synchronize a single supplied source file with duplicate protection.",
        "create",
        importInput,
      ),
      syncTool(
        "endurain.updateActivity",
        "Refresh only mapped metadata for an existing linked activity.",
        "update",
        importInput,
      ),
      tool(
        "endurain.getImportStatus",
        "Inspect the saved import and verification checkpoint by ingestion job UUID.",
        "read",
        jobInput,
        record,
      ),
    ],
  },
  test: (app, target, signal) => endurain(app, target, signal).test(),
  async execute(ctx, call, target) {
    if (!target) throw invalid("Select an Endurain destination");
    if (ctx.run.spec.steps.some((step) => step.kind === "agent")) {
      throw unsupported("Use the export-based fitness tools in workflows with agents");
    }
    const client = endurain(ctx.app, target, ctx.signal);
    switch (call.name) {
      case "endurain.listActivities": {
        const { page, limit } = destinationPage.parse(call.input);
        return z.array(destinationActivity).parse(await client.list(page, limit));
      }
      case "endurain.getActivity":
        return destinationActivity.parse(await client.get(destinationInput.parse(call.input).activityId));
      case "endurain.getImportStatus":
        return importStatus(ctx.app.db, ctx.run.ownerId, target.id, jobInput.parse(call.input).jobId);
      case "endurain.importActivity":
      case "endurain.updateActivity": {
        const { sourceId, stravaId, ...options } = importInput.parse(call.input);
        const source = await ctx.app.connections.get(ctx.run.ownerId, sourceId, "strava");
        const metadataOnly = call.name === "endurain.updateActivity";
        return syncActivities(
          ctx,
          source,
          syncSchema.parse({
            ...options,
            destinationId: target.id,
            count: 1,
            updateExisting: metadataOnly,
          }),
          { stravaId, metadataOnly },
        );
      }
      default:
        throw notFound();
    }
  },
};

export const fitnessConnectors: NativeConnector[] = [stravaConnector, endurainConnector];
