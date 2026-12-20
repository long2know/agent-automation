import timers from "node:timers/promises";
import { z } from "zod";
import { id } from "../../shared/index.js";
import { AppError, authorization, invalid } from "../errors.js";
import { endpoint, request } from "../network.js";
import type { EndurainFactory } from "./contracts.js";
import { parseJson } from "./identifiers.js";
import { endurainActivity, matchesSource, metadataPlan } from "./metadata.js";

const API = "/api/v1";
const ACTIVITIES = `${API}/activities`;
const POLL_SECONDS = 2;
const POLL_BUDGET_SECONDS = 120;
const MAX_POLLS = 60;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

type Operation = "list" | "read" | "upload" | "poll" | "patch";
const ingestion = z.object({
  id,
  kind: z.literal("activity_upload"),
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  activity_ids: z.array(id),
  error_code: z.string().nullish(),
});
const reconcile = (message: string) => new AppError(409, "needs_reconciliation", message);
const malformed = () => new AppError(502, "invalid_response", "Invalid Endurain response");

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("Retry-After");
  if (!value) return;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  if (Number.isSafeInteger(seconds) && seconds >= 0) return seconds;
}

function jobRoute(origin: string, jobId: string, provided: string | null): string {
  const path = `${API}/jobs/${jobId}`;
  if (
    !id.safeParse(jobId).success ||
    (provided !== null && provided !== path && provided !== origin + path)
  ) {
    throw reconcile("Endurain import job and status route do not match");
  }
  return path;
}

function verifiedJob(data: unknown, expectedId?: string) {
  const result = ingestion.safeParse(data);
  if (!result.success || (expectedId && result.data.id !== expectedId)) {
    throw reconcile("Endurain returned an unexpected import job");
  }
  const job = result.data;
  if (job.status !== "failed" && job.error_code != null) {
    throw reconcile("Endurain returned an inconsistent import status");
  }
  if (job.activity_ids.length !== (job.status === "succeeded" ? 1 : 0)) {
    throw reconcile("Endurain returned an unexpected number of imported activities");
  }
  return job;
}

async function readData(response: Response): Promise<unknown> {
  if (!response.body) throw malformed();
  let bytes = 0;
  const stream = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw malformed();
        controller.enqueue(chunk);
      },
    }),
  );
  return parseJson(await new Response(stream).text());
}

function failure(response: Response, operation: Operation, data?: unknown) {
  const { status, headers } = response;
  const retry = retryAfter(headers);
  if (status === 401 || status === 403) {
    return authorization("Reauthorize Endurain with activity read, upload and write access");
  }
  if (status === 429 || (operation === "upload" && status === 409)) {
    return new AppError(429, "rate_limited", "Endurain is limiting requests", retry ?? POLL_SECONDS);
  }
  if (operation === "upload") {
    const problem = z.object({ type: z.string() }).safeParse(data);
    if (problem.success && problem.data.type === "urn:endurain:error:idempotency-key-reused") {
      return reconcile("Endurain already associates the import key with another file");
    }
    if (status >= 400 && status < 500 && status !== 408) {
      return new AppError(status, "upload_rejected", `Endurain refused the activity file (HTTP ${status})`);
    }
    // Only an explicit service-unavailable refusal permits retrying this POST without a job ID.
    if (status !== 503) return reconcile("Endurain upload acceptance could not be confirmed");
  }
  if ((operation === "poll" && response.ok) || (operation !== "list" && (status === 404 || status === 410))) {
    return reconcile("Endurain could not confirm the saved import job or activity");
  }
  if (status === 408 || status === 504) return new AppError(504, "timeout", "Endurain timed out", retry);
  if (status >= 500) return new AppError(503, "unavailable", "Endurain is unavailable", retry);
  if (status === 412 || status === 428) {
    return new AppError(status, "metadata_conflict", "Read the latest Endurain activity before updating it");
  }
  if (response.ok) return malformed();
  return new AppError(status, "endurain_rejected", `Endurain refused the request (HTTP ${status})`);
}

export const endurain: EndurainFactory = (app, connection, signal) => {
  if (connection.kind !== "endurain") throw invalid("An Endurain connection is required");
  const base = endpoint(app.config, connection.config.endpoint ?? "https://fitness.long2know.com");
  if (!["/", API, `${API}/`].includes(base.pathname)) throw invalid("Use the Endurain server origin");
  const { token } = connection.credentials;
  if (!token || !/^[!-~]+$/.test(token)) throw authorization("Provide an Endurain token");

  async function send(path: string, operation: Operation, init: RequestInit = {}) {
    signal.throwIfAborted();
    const headers = new Headers(init.headers);
    if (connection.config.auth === "key") headers.set("X-API-Key", token);
    else headers.set("Authorization", `Bearer ${token}`);
    let response: Response;
    try {
      response = await request(new URL(path, base), { ...init, signal, headers });
    } catch (error) {
      signal.throwIfAborted();
      if (operation === "upload") throw reconcile("Endurain upload response lost; reconcile the saved key");
      throw error;
    }

    const expected =
      response.status === (operation === "upload" ? 202 : 200) ||
      (operation === "patch" && response.status === 204);
    const keyProblem = operation === "upload" && response.status === 422;
    let data: unknown = null;
    try {
      if ((expected && operation !== "patch") || keyProblem) data = await readData(response);
      else await response.body?.cancel();
    } catch {
      signal.throwIfAborted();
      if (operation === "upload" || operation === "poll") {
        throw reconcile("Endurain returned an unreadable import response");
      }
      throw malformed();
    }
    if (!expected) throw failure(response, operation, data);
    return { data, headers: response.headers };
  }

  async function list(page: number, limit: number) {
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200
    ) {
      throw invalid("Invalid Endurain page or page size");
    }
    const { data } = await send(`${ACTIVITIES}?page_number=${page}&num_records=${limit}`, "list");
    const result = z.object({ items: z.array(endurainActivity).max(limit) }).safeParse(data);
    if (!result.success) throw malformed();
    return result.data.items;
  }

  async function read(activityId: string) {
    if (!id.safeParse(activityId).success) throw reconcile("Expected an Endurain activity UUID");
    const { data, headers } = await send(`${ACTIVITIES}/${activityId}`, "read");
    const result = endurainActivity.safeParse(data);
    if (!result.success || result.data.id !== activityId) throw reconcile("Unexpected Endurain activity");
    return { activity: result.data, etag: headers.get("ETag") };
  }

  return {
    async test() {
      await list(1, 1);
    },
    list,
    async get(activityId) {
      return (await read(activityId)).activity;
    },
    async matches(activityId, stravaId) {
      return matchesSource((await read(activityId)).activity, stravaId);
    },
    async upload(file, key) {
      if (!/^[ -~]{1,255}$/.test(key)) throw invalid("Invalid Endurain idempotency key");
      if (!file.bytes.length) throw new AppError(400, "upload_rejected", "Empty Endurain activity file");
      if (file.bytes.length > app.config.uploadBytes) {
        throw new AppError(413, "upload_rejected", "Endurain activity file exceeds the upload limit");
      }
      if (
        Buffer.byteLength(file.filename) > 255 ||
        !/^[^/\\\p{Cc}"]+\.(?:fit|gpx|tcx)(?:\.gz)?$/iu.test(file.filename)
      ) {
        throw new AppError(415, "upload_rejected", "Unsupported Endurain activity file");
      }
      const body = new FormData();
      body.append("file", new Blob([new Uint8Array(file.bytes)]), file.filename);
      const { data, headers } = await send(`${ACTIVITIES}/upload`, "upload", {
        method: "POST",
        headers: { "Idempotency-Key": JSON.stringify(key) },
        body,
      });
      const job = verifiedJob(data);
      return {
        id: job.id,
        route: jobRoute(base.origin, job.id, headers.get("Content-Location")),
        retryAfter: retryAfter(headers) ?? POLL_SECONDS,
      };
    },
    async wait(job) {
      const route = jobRoute(base.origin, job.id, job.route);
      let delay = job.retryAfter;
      if (!job.route || !Number.isSafeInteger(delay) || delay < 0)
        throw reconcile("Invalid saved Endurain job");
      const deadline = Date.now() + POLL_BUDGET_SECONDS * 1000;
      for (let poll = 0; poll < MAX_POLLS; poll++) {
        signal.throwIfAborted();
        if (Date.now() + delay * 1000 > deadline) break;
        if (delay > 0) await timers.setTimeout(delay * 1000, undefined, { signal });
        const { data, headers } = await send(route, "poll");
        jobRoute(base.origin, job.id, headers.get("Content-Location"));
        const status = verifiedJob(data, job.id);
        if (status.status === "succeeded") return status.activity_ids[0];
        if (status.status === "failed") {
          const badFile = ["invalid_file", "unsupported_format", "no_activities_found"].includes(
            status.error_code ?? "",
          );
          throw new AppError(
            422,
            "import_failed",
            badFile
              ? "Endurain could not read an activity from the file"
              : "Endurain import failed; inspect the saved job before retrying",
          );
        }
        delay = retryAfter(headers) ?? POLL_SECONDS;
      }
      throw new AppError(504, "import_pending", "Resume polling the saved Endurain job later", delay);
    },
    async metadata(activityId, source, mappings) {
      for (let attempt = 0; ; attempt++) {
        const { activity, etag } = await read(activityId);
        const plan = metadataPlan(activity, source, mappings);
        if (!Object.keys(plan.patch).length) return;
        if (!etag || !/^"[\x21\x23-\x7e]+"$/.test(etag)) {
          throw new AppError(428, "metadata_conflict", "Endurain did not provide a strong activity ETag");
        }
        try {
          await send(`${ACTIVITIES}/${activityId}`, "patch", {
            method: "PATCH",
            headers: { "Content-Type": "application/json", "If-Match": etag },
            body: JSON.stringify(plan.patch),
          });
        } catch (error) {
          // A stale write changed nothing. Merge once more against the concurrent edit, not the old notes.
          if (attempt === 0 && error instanceof AppError && error.status === 412) continue;
          throw error;
        }
        if (!plan.verifiedBy((await read(activityId)).activity)) {
          throw new AppError(
            409,
            "metadata_unverified",
            "Endurain did not persist the expected activity metadata",
          );
        }
        return;
      }
    },
  };
};
