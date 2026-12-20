import { randomBytes } from "node:crypto";
import { test as base, expect, type Page } from "@playwright/test";
import { createApplication } from "../../server/app.js";
import { loadConfig } from "../../server/config.js";
import { pool } from "../../server/db.js";
import { runWorker } from "../../server/worker.js";
import { testDatabase } from "../database.js";

export const identity = {
  "X-Authentik-Uid": "synthetic-browser",
  "X-Authentik-Name": "Example Member",
  "X-Authentik-Groups": "agent-automation-admins",
};

export async function create(page: Page, portal: string, path: string, data: object): Promise<string> {
  const response = await page.request.post(`${portal}/api/${path}`, {
    headers: { ...identity, Origin: new URL(portal).origin, "X-Agent-Automation": "1" },
    data,
  });
  expect(response.ok(), `${path}: ${response.status()}`).toBeTruthy();
  const { id } = await response.json();
  expect(typeof id).toBe("string");
  return id;
}

export const test = base.extend<{ portal: string; managedAzure: boolean }>({
  managedAzure: [false, { option: true }],
  portal: async ({ page, managedAzure }, use) => {
    const fixture = await testDatabase();
    const config = loadConfig({
      ...fixture.env,
      BASE_URL: process.env.TEST_BASE_URL || "/",
      PUBLIC_ORIGIN: "http://127.0.0.1",
      TRUSTED_PROXIES: "127.0.0.1",
      ENCRYPTION_KEYS: randomBytes(32).toString("base64"),
      LOG_LEVEL: "silent",
      WORKER_CONCURRENCY: "1",
      ALLOWED_ORIGINS: "https://models.example.test",
      ...(managedAzure && {
        AZURE_RESOURCE_NAME: "fixture",
        AZURE_OPENAI_API_KEY: "synthetic-api-key",
        AZURE_OPENAI_DEPLOYMENT: "chat,small",
        AZURE_OPENAI_API_MODE: "responses",
        AZURE_OPENAI_DEFAULT_MODELS: "memory:small",
      }),
    });
    const db = pool(config.databaseUrl);
    try {
      await fixture.prepare(db);
      const { api, app } = await createApplication(config, db);
      const controller = new AbortController();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      app.providers = {
        async models(_app, connection) {
          return connection.config.deployments ?? [];
        },
        async generate(_app, request) {
          await request.delta("Browser ");
          await request.delta("**response**");
          return {
            text: "Browser **response**",
            calls: [],
            usage: {
              providerId: request.connection.id,
              model: request.model,
              inputTokens: 12,
              outputTokens: 3,
              toolCalls: 0,
              durationMs: 1,
            },
          };
        },
        async disconnect() {},
      };
      const worker = runWorker(app, fixture.schema, controller.signal);
      try {
        const origin = await api.listen({ host: "127.0.0.1", port: 0 });
        config.publicOrigin = origin;
        config.logoutUrl = `${origin}/outpost.goauthentik.io/sign_out`;
        await page.setExtraHTTPHeaders(identity);
        await use(`${origin}${config.basePath}`);
        expect(errors).toEqual([]);
      } finally {
        controller.abort();
        await worker;
        await api.close();
      }
    } finally {
      await fixture.close(db);
    }
  },
});

export { expect };
