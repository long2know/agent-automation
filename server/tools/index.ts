import { z } from "zod";
import { automationSchema } from "../../shared/index.js";
import type { App, Register, ResolvedConnection, Tools } from "../core.js";
import { unsupported } from "../errors.js";
import { params } from "../pages.js";
import { serviceManifests } from "./internal.js";
import { invoke } from "./invocations.js";
import { callSchema, discover, withTool } from "./policy.js";
import { withMcp } from "./remote.js";

export { internalConnectors } from "./internal.js";

function adapter(app: App, connection: ResolvedConnection) {
  return (
    app.native.find((c) => c.manifest.id === connection.kind) ??
    app.native.find((c) => c.manifest.tools.some((tool) => tool.connectionKind === connection.kind))
  );
}

export const tools: Tools = {
  async manifests(app) {
    const manifests = [...app.native.map((connector) => connector.manifest), ...serviceManifests];
    if (new Set(manifests.map((manifest) => manifest.id)).size !== manifests.length) {
      throw unsupported("Duplicate connector identifier");
    }
    return manifests;
  },
  discover,
  invoke,
  async test(app, connection, signal) {
    signal.throwIfAborted();
    if (connection.kind === "azure" || connection.kind === "copilot") {
      await app.providers.models(app, connection, signal);
    } else if (connection.kind === "mcp") {
      await withMcp(app, connection, signal, (catalog) => {
        const names = new Set(catalog.map(({ definition }) => definition.name));
        if (connection.config.enabledTools?.some((name) => !names.has(name))) {
          throw unsupported("An enabled tool is unavailable. Review this server's tools.");
        }
      });
    } else {
      const connector = adapter(app, connection);
      if (!connector?.test) throw unsupported("This connector does not support a health check");
      await connector.test(app, connection, signal);
    }
  },
  async disconnect(app, connection) {
    if (connection.kind === "azure" || connection.kind === "copilot") {
      await app.providers.disconnect(app, connection);
    } else {
      await adapter(app, connection)?.disconnect?.(app, connection);
    }
  },
};

const runInput = callSchema.extend({ dryRun: z.boolean().default(false) });
const catalogFilter = z.object({ scope: z.literal("native").optional() });
export const registerToolRoutes: Register = (api, app) => {
  api.get("/api/connectors", (request) => app.tools.manifests(app, request.user.id));
  api.get("/api/tools", (request) =>
    app.tools.discover(app, request.user.id, undefined, catalogFilter.parse(request.query).scope),
  );
  api.get("/api/connections/:id/tools", async (request) => {
    const ownerId = request.user.id;
    const connection = await app.connections.get(ownerId, params.parse(request.params).id, "mcp");
    return withMcp(app, connection, AbortSignal.timeout(30_000), (catalog) =>
      catalog
        .map(({ definition }) => definition)
        .filter(
          (tool) => connection.ownerId === ownerId || connection.config.enabledTools?.includes(tool.name),
        ),
    );
  });
  api.post("/api/tools/run", async (request, reply) => {
    const ownerId = request.user.id;
    const { dryRun, ...call } = runInput.parse(request.body);
    const spec = automationSchema.parse({
      type: "tool",
      name: call.name,
      steps: [
        { id: "tool", kind: "tool", tool: call.name, connectionId: call.connectionId, input: call.input },
      ],
      notification: { policy: "never" },
    });
    const execution = await withTool(app, ownerId, call, undefined, AbortSignal.timeout(30_000), (tool) => {
      if (!dryRun && tool.definition.notifyOnCompletion) spec.notification.policy = "actionable";
      return app.scheduler.enqueue(app, { source: "tool", ownerId, spec, dryRun });
    });
    return reply.code(202).send(execution);
  });
};
