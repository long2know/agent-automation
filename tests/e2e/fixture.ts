import { randomBytes, randomUUID } from "node:crypto";
import { test as base, expect, type Page } from "@playwright/test";
import { createApplication } from "../../server/app.js";
import { loadConfig } from "../../server/config.js";
import { pool } from "../../server/db.js";
import { migrate } from "../../server/migrate.js";
import { runWorker } from "../../server/worker.js";

export const identity = {
  "X-Authentik-Uid": "synthetic-browser",
  "X-Authentik-Name": "Example Member",
  "X-Authentik-Groups": "agent-automation-admins",
};

export async function create(page: Page, portal: string, path: string, data: object): Promise<string> {
  const response = await page.request.post(`${portal}/api/${path}`, {
    headers: { ...identity, Origin: portal, "X-Agent-Automation": "1" },
    data,
  });
  expect(response.ok(), `${path}: ${response.status()}`).toBeTruthy();
  const { id } = await response.json();
  expect(typeof id).toBe("string");
  return id;
}

export const test = base.extend<{ portal: string }>({
  portal: async ({ page }, use) => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error("Set TEST_DATABASE_URL to an isolated PostgreSQL database");
    const connection = new URL(url);
    const schema = `browser_${randomUUID().replaceAll("-", "")}`;
    connection.searchParams.set("options", `-c timezone=UTC -c search_path=${schema}`);
    const config = loadConfig({
      DATABASE_URL: connection.href,
      PUBLIC_ORIGIN: "http://127.0.0.1",
      TRUSTED_PROXIES: "127.0.0.1",
      ENCRYPTION_KEYS: randomBytes(32).toString("base64"),
      LOG_LEVEL: "silent",
      WORKER_CONCURRENCY: "1",
      ALLOWED_ORIGINS: "https://models.example.test",
    });
    const db = pool(config.databaseUrl);
    await db.query(`CREATE SCHEMA "${schema}"`);
    try {
      expect((await db.query("SHOW search_path")).rows[0].search_path).toBe(schema);
      await migrate(db);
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
      const worker = runWorker(app, schema, controller.signal);
      try {
        const origin = await api.listen({ host: "127.0.0.1", port: 0 });
        config.publicOrigin = origin;
        await page.setExtraHTTPHeaders(identity);
        await use(origin);
        expect(errors).toEqual([]);
      } finally {
        controller.abort();
        await worker;
        await api.close();
      }
    } finally {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.end();
    }
  },
});

export { expect };
