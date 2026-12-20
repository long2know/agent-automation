import type { FastifyRequest } from "fastify";
import type { Providers, Register } from "../core.js";
import { forbidden, invalid } from "../errors.js";
import { params } from "../pages.js";
import { azureGenerate, azureModels } from "./azure.js";
import { withDeadline } from "./common.js";
import { copilotGenerate, copilotModels } from "./copilot.js";
import { deviceSignal, pollDevice, revokeGitHub, startDevice } from "./github.js";

export const providers: Providers = {
  models(app, connection, signal) {
    return withDeadline(signal, 30_000, (deadline) => {
      if (connection.kind === "azure") return azureModels(app, connection, deadline);
      if (connection.kind === "copilot") return copilotModels(app, connection, deadline);
      throw invalid("Choose an AI provider connection");
    });
  },
  generate(app, input) {
    return withDeadline(input.signal, 180_000, (signal) => {
      if (input.connection.kind === "azure") return azureGenerate(app, { ...input, signal });
      if (input.connection.kind === "copilot") return copilotGenerate(app, { ...input, signal });
      throw invalid("Choose an AI provider connection");
    });
  },
  async disconnect(app, connection) {
    if (connection.kind === "copilot") return revokeGitHub(app, connection);
    if (connection.kind !== "azure") throw invalid("Choose an AI provider connection");
  },
};

export const registerProviderRoutes: Register = (api, app) => {
  async function ownedCopilot(request: FastifyRequest) {
    const connection = await app.connections.get(request.user.id, params.parse(request.params).id, "copilot");
    if (connection.ownerId !== request.user.id) throw forbidden();
    return connection;
  }
  api.post("/api/connections/:id/device", async (request) =>
    startDevice(app, await ownedCopilot(request), deviceSignal(request.signal)),
  );
  api.post("/api/connections/:id/poll", async (request) =>
    pollDevice(app, await ownedCopilot(request), deviceSignal(request.signal)),
  );
  api.get("/api/connections/:id/models", async (request) => {
    const connection = await app.connections.get(request.user.id, params.parse(request.params).id);
    return app.providers.models(app, connection, request.signal);
  });
};
