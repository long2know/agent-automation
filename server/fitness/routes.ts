import type { MultipartFile } from "@fastify/multipart";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { activitySchema, id, platformSchema } from "../../shared/index.js";
import { lockConnections } from "../connections.js";
import type { App, Register } from "../core.js";
import { audit, sql, transaction } from "../db.js";
import { forbidden, invalid } from "../errors.js";
import { params } from "../pages.js";
import { prepareFile } from "./files.js";
import { numericId, parseJson } from "./identifiers.js";
import { migrateState } from "./migration.js";
import { artifactExpiry, reconcile, records } from "./records.js";
import { authorize, callback, callbackPath, checkSource } from "./strava.js";

async function readFile(part: MultipartFile, limit: number) {
  const bytes = await part.toBuffer();
  if (
    part.fieldname !== "file" ||
    !part.filename ||
    part.file.truncated ||
    !bytes.length ||
    bytes.length > limit
  ) {
    throw invalid("Provide one non-empty file within the upload limit");
  }
  return { bytes, filename: part.filename };
}

async function form(request: FastifyRequest, limit: number) {
  const fields = new Map<string, unknown>();
  let file: Awaited<ReturnType<typeof readFile>> | undefined;
  for await (const part of request.parts({
    limits: { files: 1, fileSize: limit, fields: 3, fieldSize: 64000 },
  })) {
    if (file) throw invalid("Send the file after the form fields");
    if (part.type === "file") file = await readFile(part, limit);
    else {
      if (part.fieldnameTruncated || part.valueTruncated || fields.has(part.fieldname)) {
        throw invalid("The upload contains duplicate or oversized fields");
      }
      fields.set(part.fieldname, part.value);
    }
  }
  if (!file) throw invalid("Choose a file to upload");
  return { ...file, fields: Object.fromEntries(fields) };
}

function parseActivity(value: unknown) {
  let metadata: unknown = value;
  if (typeof value === "string") {
    try {
      metadata = parseJson(value);
    } catch {
      throw invalid("Provide the activity metadata as JSON");
    }
  }
  return activitySchema.extend({ stravaId: numericId }).parse(metadata);
}

async function stageFile(app: App, request: FastifyRequest) {
  const { fields, filename, bytes } = await form(request, app.config.uploadBytes);
  const { sourceId, activity: data } = z.strictObject({ sourceId: id, activity: z.unknown() }).parse(fields);
  const activity = parseActivity(data);
  const ownerId = request.user.id;
  const source = await app.connections.get(ownerId, sourceId, "strava");
  if (source.ownerId !== ownerId) throw forbidden();
  checkSource(app, source);
  // Validate compressed and decoded sizes and format now, but stage the untouched original.
  const { format } = await prepareFile(filename, bytes, activity, app.config.uploadBytes);
  await transaction(app.db, async (client) => {
    await lockConnections(client, ownerId, [sourceId]);
    const expires = artifactExpiry(client, "coalesce(CAST(settings->>'artifactDays' AS int),$7)");
    // A replacement staged in the same millisecond must not match an older import's cleanup.
    const revision = sql(client, "now()", "greatest(now(),time_add(activity_files.created_at,1))");
    await client.query(
      `INSERT INTO activity_files (owner_id,source_id,strava_id,activity,filename,bytes,expires_at)
       SELECT $1,$2,$3,$4,$5,$6,${expires}
       FROM platform WHERE id=1
       ON CONFLICT (owner_id,source_id,strava_id) DO UPDATE SET activity=excluded.activity,
         filename=excluded.filename,bytes=excluded.bytes,expires_at=excluded.expires_at,created_at=${revision}`,
      [
        ownerId,
        sourceId,
        activity.stravaId,
        activity,
        filename,
        bytes,
        platformSchema.parse({}).artifactDays,
      ],
    );
    await audit(client, ownerId, "fitness.file_staged", sourceId, { format });
  });
  return activity;
}

const migrationFields = z.strictObject({
  sourceId: id,
  destinationId: id,
  dryRun: z.enum(["true", "false"]).default("true"),
});

export const registerFitnessRoutes: Register = (api, app) => {
  api.post("/api/connections/:id/authorize", (request) =>
    authorize(app, request.user.id, params.parse(request.params).id, request.publicOrigin),
  );
  api.get(callbackPath, { exposeHeadRoute: false }, async (request, reply) => {
    await callback(app, request.user.id, request.query, AbortSignal.timeout(30_000));
    return reply
      .header("Referrer-Policy", "no-referrer")
      .redirect(`${app.config.basePath ?? ""}/connections`, 303);
  });
  api.post("/api/fitness/files", (request) => stageFile(app, request));
  api.post("/api/fitness/migrate", async (request) => {
    const { fields, filename, bytes } = await form(request, app.config.uploadBytes);
    if (!/^[^/\\\r\n]+\.json$/i.test(filename)) throw invalid("Select a JSON state file");
    const { sourceId, destinationId, dryRun } = migrationFields.parse(fields);
    return migrateState(app, request.user.id, sourceId, destinationId, bytes, dryRun === "true");
  });
  api.get("/api/fitness/records", (request) => records(app.db, request.user.id, request.query));
  api.post("/api/fitness/records/:id/reconcile", (request) => {
    const { activityId } = z.strictObject({ activityId: id }).parse(request.body);
    return reconcile(
      app,
      request.user.id,
      params.parse(request.params).id,
      activityId,
      AbortSignal.timeout(30_000),
    );
  });
};
