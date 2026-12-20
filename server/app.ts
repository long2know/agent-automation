import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import serveStatic from "@fastify/static";
import Fastify, { LogController } from "fastify";
import { ZodError } from "zod";
import { platformSchema } from "../shared/index.js";
import { protect } from "./auth.js";
import { registerConnectionRoutes } from "./connections.js";
import type { Config, Database } from "./core.js";
import { registerCreditRoutes } from "./credit.js";
import { registerDefinitions } from "./definitions.js";
import { AppError, invalid } from "./errors.js";
import { registerFitnessRoutes } from "./fitness/index.js";
import { registerHistory } from "./history.js";
import { registerNotificationRoutes } from "./notifications/index.js";
import { registerPlatformRoutes } from "./platform.js";
import { registerProviderRoutes } from "./providers/index.js";
import { registerChatRoutes } from "./runtime/index.js";
import { registerAutomationRoutes } from "./scheduler/index.js";
import { services } from "./services.js";
import { registerToolRoutes } from "./tools/index.js";
import { workerReady } from "./worker.js";
import { registerApprovalRoutes } from "./workflow/index.js";

function httpError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof ZodError) {
    const field = error.issues[0]?.path.slice(0, 4).join(".");
    return invalid(
      field && /^[\w.]+$/.test(field) ? `Check the value of ${field}` : "Check the request fields",
    );
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return new AppError(504, "timeout", "Operation timed out");
    if ("code" in error) {
      if (error.code === "23505") return new AppError(409, "duplicate", "A matching resource already exists");
      if (error.code === "23503")
        return new AppError(409, "reference", "A referenced resource is missing or in use");
      if (["ECONNREFUSED", "ECONNRESET", "57P01", "53300", "08006"].includes(String(error.code))) {
        return new AppError(503, "unavailable", "Service temporarily unavailable");
      }
    }
    if (
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    ) {
      return new AppError(
        error.statusCode,
        "bad_request",
        error.statusCode === 413 ? "File or request too large" : "Invalid request",
      );
    }
  }
  return new AppError(500, "internal", "An internal error occurred");
}

export async function createApplication(config: Config, db?: Database, workerId?: string) {
  const app = services(config, db);
  const mount = config.basePath ?? "";
  const api = Fastify({
    loggerInstance: app.log,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => randomUUID(),
    requestTimeout: 120000,
    bodyLimit: 1024 * 1024,
    forceCloseConnections: "idle",
  });
  const streams = new Set<import("node:http").ServerResponse>();
  api.addHook("onRequest", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
    if (request.routeOptions.url?.endsWith("/stream")) {
      streams.add(reply.raw);
      reply.raw.once("close", () => streams.delete(reply.raw));
    }
  });
  api.addHook("preClose", async () => {
    for (const stream of streams) stream.end();
  });
  api.addHook("onResponse", async (request, reply) => {
    if (request.routeOptions.url?.startsWith(`${mount}/api/`)) {
      request.log.info(
        {
          route: request.routeOptions.url,
          method: request.method,
          status: reply.statusCode,
          durationMs: Math.round(reply.elapsedTime),
        },
        "Request finished",
      );
    }
  });
  api.setErrorHandler((error, request, reply) => {
    const safe = httpError(error);
    const context = { route: request.routeOptions.url, code: safe.code, status: safe.status };
    if (safe.status >= 500) request.log.error(context, "Request failed");
    if (safe.retryAfter != null) reply.header("Retry-After", safe.retryAfter);
    return reply
      .code(safe.status)
      .send({ error: { code: safe.code, message: safe.message, requestId: request.id } });
  });
  await api.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        "style-src": ["'self'", "'unsafe-inline'"],
        "img-src": ["'self'", "data:"],
        "connect-src": ["'self'"],
        "frame-ancestors": ["'none'"],
        "upgrade-insecure-requests": config.publicOrigin?.startsWith("https:") ? [] : null,
      },
    },
  });
  await api.register(multipart, {
    limits: { fileSize: config.uploadBytes, files: 1, fields: 6, fieldSize: 64000, parts: 7 },
  });
  api.get("/health", async () => ({ status: "ok" }));
  api.get("/ready", async () => {
    const { rows } = await app.db.query<{ settings: unknown }>("SELECT settings FROM platform WHERE id=1");
    if (rows.length !== 1 || !platformSchema.safeParse(rows[0].settings).success) {
      throw new AppError(503, "not_ready", "Platform configuration is unavailable");
    }
    if (workerId && !(await workerReady(app, workerId)))
      throw new AppError(503, "not_ready", "The worker is unavailable");
    return { status: "ready" };
  });
  await api.register(
    async (routes) => {
      protect(routes, app);
      for (const register of [
        registerPlatformRoutes,
        registerConnectionRoutes,
        registerCreditRoutes,
        registerDefinitions,
        registerHistory,
        registerProviderRoutes,
        registerChatRoutes,
        registerAutomationRoutes,
        registerApprovalRoutes,
        registerToolRoutes,
        registerFitnessRoutes,
        registerNotificationRoutes,
      ]) {
        register(routes, app);
      }
    },
    { prefix: mount },
  );
  const root = resolve("dist/web");
  const index = resolve(root, "index.html");
  const html = existsSync(index)
    ? readFileSync(index, "utf8").replace('<base href="/"', `<base href="${mount}/"`)
    : undefined;
  if (html) {
    await api.register(serveStatic, { root, prefix: `${mount}/`, index: false });
    api.get(`${mount}/`, async (_, reply) => reply.type("text/html").send(html));
    api.get(`${mount}/index.html`, async (_, reply) => reply.type("text/html").send(html));
    if (mount)
      api.get(mount, async (request, reply) =>
        reply.redirect(`${mount}/${request.url.slice(mount.length)}`, 308),
      );
  }
  api.setNotFoundHandler((request, reply) => {
    if (
      html &&
      request.method === "GET" &&
      request.url.startsWith(`${mount}/`) &&
      !request.url.startsWith(`${mount}/api/`) &&
      request.headers.accept?.includes("text/html")
    ) {
      return reply.type("text/html").send(html);
    }
    return reply
      .code(404)
      .send({ error: { code: "not_found", message: "Route not found", requestId: request.id } });
  });
  if (!db) api.addHook("onClose", async () => app.db.end());
  await api.ready();
  return { api, app };
}
