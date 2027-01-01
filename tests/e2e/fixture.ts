import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test as base, expect, type Page } from "@playwright/test";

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

export const test = base.extend<{
  portal: string;
  managedAzure: boolean;
  managedOllama: boolean;
  strava: boolean;
  stravaWeb: boolean;
}>({
  managedAzure: [false, { option: true }],
  managedOllama: [false, { option: true }],
  strava: [false, { option: true }],
  stravaWeb: [false, { option: true }],
  portal: async ({ page, managedAzure, managedOllama, strava, stravaWeb }, use) => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DOTNET_ROOT: process.env.DOTNET_ROOT,
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
      BASE_URL: process.env.TEST_BASE_URL || "/",
      TRUSTED_PROXIES: "127.0.0.1",
      ENCRYPTION_KEYS: randomBytes(32).toString("base64"),
      ...(stravaWeb && { AgentAutomation__Strava__WebEnabled: "true" }),
      ...(strava && {
        AgentAutomation__Strava__Enabled: "true",
        AgentAutomation__Strava__ClientId: "42",
        AgentAutomation__Strava__ClientSecret: "synthetic-strava-client",
      }),
      ...(managedOllama && { OLLAMA_ENDPOINT: "http://ollama.example.test:11434" }),
      ...(managedAzure && {
        AZURE_RESOURCE_NAME: "fixture",
        AZURE_OPENAI_API_KEY: "synthetic-api-key",
        AZURE_OPENAI_DEPLOYMENT: "chat,small",
        AZURE_OPENAI_API_MODE: "responses",
        AZURE_OPENAI_DEFAULT_MODELS: "memory:small",
      }),
    };
    const host = spawn(
      "dotnet",
      ["AgentAutomation.Tests/bin/Release/net11.0/AgentAutomation.Tests.dll", "--browser"],
      { env, stdio: ["pipe", "pipe", "inherit"] },
    );
    const closed = once(host, "close");
    const lines = createInterface({ input: host.stdout });
    const ready = new Promise<string>((resolve, reject) => {
      lines.on("line", (line) => {
        if (line.startsWith("READY ")) resolve(line.slice(6));
        else if (line.includes('"LogLevel":"Error"')) console.error(line);
      });
      lines.once("close", () => reject(new Error("The ASP.NET browser fixture stopped before startup")));
    });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setExtraHTTPHeaders(identity);
      await use(await ready);
      expect(errors).toEqual([]);
    } finally {
      host.stdin.end();
      const [code] = await closed;
      expect(code).toBe(0);
    }
  },
});

export { expect };
