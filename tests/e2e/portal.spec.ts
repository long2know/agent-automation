import { create, expect, identity, test } from "./fixture.js";

test.describe("operator-managed Azure", () => {
  test.use({ managedAzure: true });
  test("the private provider is read-only and chat opts in to its granted Web IQ tool", async ({
    portal,
    page,
  }) => {
    const session = await page.request.get(`${portal}/api/session`, { headers: identity });
    const { azureDefault } = await session.json();
    await page.goto(`${portal}/providers?id=${azureDefault.providerId}`);
    const details = page.getByRole("dialog", { name: "Azure OpenAI (managed)" });
    await expect(details.getByText("Environment · Read-only")).toBeVisible();
    await expect(details.getByRole("button", { name: /edit|disconnect|delete/i })).toHaveCount(0);
    const id = await create(page, portal, "agents", {
      name: "Weather",
      instructions: "Research the forecast.",
      tools: [{ name: "search.azure", connectionId: azureDefault.providerId, mode: "ask" }],
    });
    await page.goto(`${portal}/chat?agentId=${id}`);
    const toggle = page.getByRole("switch", { name: "Web search" });
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await expect(page.getByText(/may send queries to Azure Web IQ/)).toBeVisible();
    const sent = page.waitForRequest(
      (request) => request.method() === "POST" && request.url() === `${portal}/api/chat`,
    );
    await page.getByRole("textbox", { name: "Prompt" }).fill("Forecast");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect((await sent).postDataJSON()).toMatchObject({ agentId: id, webSearch: "azure" });
    await expect(page.getByRole("article", { name: "Weather" })).toContainText("Browser response");
    await expect(toggle).toBeChecked();
    await page.getByRole("button", { name: "New chat" }).click();
    await expect(toggle).not.toBeChecked();
  });
});

test.describe("per-task Ollama", () => {
  test.use({ managedAzure: true, managedOllama: true });
  test("save an Ollama job override without changing the default Azure model", async ({ portal, page }) => {
    const agent = await create(page, portal, "agents", {
      name: "Reviewer",
      instructions: "Use only the supplied data.",
    });
    const list = await page.request.get(`${portal}/api/connections?kind=ollama`, { headers: identity });
    const {
      items: [local],
    } = await list.json();
    await page.goto(`${portal}/providers?id=${local.id}`);
    const details = page.getByRole("dialog", { name: "Ollama (managed)" });
    await expect(details.getByText("Environment · Read-only")).toBeVisible();
    await expect(details.getByText("qwen3.5:latest", { exact: true })).toBeVisible();
    await expect(details.getByRole("button", { name: /edit|disconnect|delete/i })).toHaveCount(0);
    await page.goto(`${portal}/automations`);
    await page.getByRole("button", { name: "New automation" }).click();
    await page.getByRole("button", { name: "Run an AI agent" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("textbox", { name: /^Name/ }).fill("Local digest");
    await drawer.getByRole("combobox", { name: /^Agent/ }).selectOption(agent);
    await drawer.getByRole("textbox", { name: /^Prompt/ }).fill("Summarize this test report.");
    await drawer.getByLabel("Provider", { exact: true }).selectOption(local.id);
    await drawer.getByRole("combobox", { name: "Model", exact: true }).selectOption("qwen3.5:latest");
    await expect(drawer.getByText(/context tokens/)).toBeVisible();
    await drawer.getByRole("button", { name: "Save automation" }).click();
    await expect(page.getByRole("button", { name: "Actions for Local digest" })).toBeVisible();
    const jobs = await page.request.get(`${portal}/api/automations`, { headers: identity });
    expect((await jobs.json()).items[0].steps[0].model).toEqual({
      providerId: local.id,
      model: "qwen3.5:latest",
    });
    const session = await (await page.request.get(`${portal}/api/session`, { headers: identity })).json();
    expect(session.azureDefault.model).toBe("chat");
    expect(session.user.settings.model).toBeUndefined();
  });
});

test("an agent streams Markdown and retrieves its saved conversation after reload", async ({
  portal,
  page,
}, info) => {
  await page.goto(`${portal}/providers`);
  await page.getByRole("button", { name: "Add provider" }).click();
  await page.getByRole("menuitem", { name: "Azure OpenAI" }).click();
  await page.getByLabel("Friendly name").fill("Synthetic Azure");
  await page.getByLabel("Service URL").fill("https://models.example.test");
  await page.getByLabel("API key").fill("synthetic-example");
  await page.getByLabel("Deployment name").fill("browser-model");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("dialog").getByText("Connected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Discover models" }).click();
  await page.getByRole("button", { name: "Set as default: browser-model on Synthetic Azure" }).click();
  await expect(page.getByRole("dialog").getByText("My default", { exact: true })).toBeVisible();
  await page.getByRole("dialog", { name: "Synthetic Azure" }).getByRole("button", { name: "Close" }).click();
  const override = await create(page, portal, "connections", {
    kind: "azure",
    name: "Override",
    config: { endpoint: "https://models.example.test", deployments: [{ id: "alternate" }] },
    credentials: { apiKey: "synthetic-override" },
  });
  await create(page, portal, "skills", {
    name: "Brief notes",
    instructions: "Write short sentences.",
    tools: ["example.echo"],
  });
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("button", { name: "New agent", exact: true }).click();
  await page.getByRole("textbox", { name: /^Name/ }).fill("Reporter");
  await page.getByLabel("System instructions").fill("Summarize the report.");
  await page.getByRole("button", { name: /Tool permissions/ }).click();
  await page.getByLabel("Tool and connection").selectOption("example.echo:");
  await page.getByRole("button", { name: "Add tool" }).click();
  await page.getByRole("button", { name: "Skills, delegates and memory" }).click();
  await page.getByRole("checkbox", { name: /Brief notes/ }).check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("link", { name: "Playground" }).click();
  await page.getByRole("button", { name: "Model options: browser-model" }).click();
  const picker = page.getByRole("dialog", { name: "Model options" });
  await picker.getByLabel("Provider", { exact: true }).selectOption(override);
  await picker.getByRole("combobox", { name: "Model", exact: true }).selectOption("alternate");
  await picker.getByRole("button", { name: "Apply" }).click();
  const prompt = page.getByRole("textbox", { name: "Prompt" });
  await prompt.fill("Summarize the report");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/[a-f0-9-]+$/);
  const reply = page.getByRole("article", { name: "Reporter" });
  await expect(reply.locator("strong")).toContainText("response");
  await page.screenshot({ path: info.outputPath("conversation.png") });
  await page.reload();
  await expect(reply).toContainText("Browser response");
  await expect(page.getByRole("button", { name: "Model options: alternate" })).toBeVisible();
  await prompt.fill("What changed?");
  await prompt.press("Enter");
  await expect(reply).toHaveCount(2);
  await expect(page.getByRole("article", { name: "You" }).last()).toContainText("What changed?");
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await page.getByLabel("Model usage metric").selectOption("tokens");
  await expect(page.getByText("2 succeeded · 0 failed")).toBeVisible();
  await page.getByRole("button", { name: "View model usage data" }).click();
  await expect(page.getByRole("gridcell", { name: "30", exact: true })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.screenshot({ path: info.outputPath("dashboard-usage.png") });
});

test("a newer grant change cannot be overwritten by an older agent editor", async ({ portal, page }) => {
  const agent = await create(page, portal, "agents", { name: "Versioned", instructions: "Initial" });
  const url = `${portal}/agents?id=${agent}`;
  await page.goto(url);
  const name = page.getByRole("dialog").getByRole("textbox", { name: /^Name/ });
  await name.fill("Unsaved draft");
  const other = await page.context().newPage();
  await other.setExtraHTTPHeaders(identity);
  await other.goto(url);
  await other.getByRole("switch", { name: "Enabled" }).uncheck();
  await other.getByRole("button", { name: "Save", exact: true }).click();
  await expect(other.getByRole("dialog")).toHaveCount(0);
  await other.close();
  await page.getByRole("button", { name: "Refresh saved version" }).click();
  await expect(page.getByText(/Your draft is still based on version 1/)).toBeVisible();
  await expect(name).toHaveValue("Unsaved draft");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/This agent has changed/)).toBeVisible();
  await expect(name).toHaveValue("Unsaved draft");
});

test.describe("Strava sign-in", () => {
  test.use({ strava: true });

  test("returns to the same connection after declining and then approving on Strava", async ({
    portal,
    page,
  }) => {
    let attempts = 0;
    await page.route("https://www.strava.com/**", async (route) => {
      const next = new URL(route.request().url());
      expect(next.pathname).toBe("/oauth/authorize");
      expect(next.searchParams.get("client_id")).toBe("42");
      expect(next.searchParams.has("client_secret")).toBeFalsy();
      const callback = new URL(`${portal}/api/fitness/strava/callback`);
      expect(next.searchParams.get("redirect_uri")).toBe(callback.href);
      callback.searchParams.set("state", next.searchParams.get("state") ?? "");
      if (++attempts === 1) callback.searchParams.set("error", "access_denied");
      else {
        callback.searchParams.set("code", "fixture-code");
        callback.searchParams.set("scope", "read,activity:read_all");
      }
      await route.fulfill({ status: 302, headers: { Location: callback.href } });
    });
    await page.goto(`${portal}/fitness`);
    await page.getByRole("link", { name: "Connect with Strava" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByLabel("Authentication")).toHaveValue("oauth");
    await expect(drawer.getByLabel("Account ID")).toHaveCount(0);
    await expect(drawer.locator('input[type="password"]')).toHaveCount(0);
    const start = drawer.getByRole("button", { name: "Connect with Strava" });
    await start.click();
    await expect(drawer.getByText(/authorization was not completed/)).toBeVisible();
    const id = new URL(page.url()).searchParams.get("id");
    expect(id).toBeTruthy();
    await start.click();
    await expect(drawer.getByText(/Strava connected/)).toBeVisible();
    await expect(drawer.getByText("12345")).toBeVisible();
    expect(page.url()).toBe(`${portal}/connections?id=${id}`);
    const response = await page.request.get(`${portal}/api/connections/${id}`, { headers: identity });
    const connection = await response.json();
    expect(connection.status).toBe("connected");
    expect(JSON.stringify(connection)).not.toMatch(/fixture-(code|access|refresh)|synthetic-strava-client/);
  });
});

test.describe("Strava website sign-in", () => {
  test.use({ stravaWeb: true });

  test("prompts for write-only credentials and keeps the saved connection if sign-in fails", async ({
    portal,
    page,
  }) => {
    await page.route(`${portal}/api/connections/*/test`, (route) =>
      route.fulfill({
        status: 403,
        json: {
          error: {
            code: "authorization_required",
            message: "Fixture: Strava requires verification",
            requestId: "fixture-test",
          },
        },
      }),
    );
    await page.goto(`${portal}/connections?new=strava`);
    const drawer = page.getByRole("dialog");
    const method = drawer.getByLabel("Authentication");
    await expect(method).toHaveValue("web");
    await method.selectOption("export");
    await expect(drawer.getByLabel("Strava password")).toHaveCount(0);
    await method.selectOption("web");
    await drawer.getByLabel("Strava email").fill("athlete@example.test");
    await drawer.getByLabel("Strava password").fill("synthetic password");
    await drawer.getByRole("button", { name: "Save and connect" }).click();
    await expect(drawer.getByText("Fixture: Strava requires verification")).toBeVisible();
    const id = new URL(page.url()).searchParams.get("id");
    expect(id).toBeTruthy();
    const response = await page.request.get(`${portal}/api/connections/${id}`, { headers: identity });
    expect(response.ok()).toBeTruthy();
    const connection = await response.json();
    expect(connection.config.auth).toBe("web");
    expect(JSON.stringify(connection)).not.toMatch(/athlete@example\.test|synthetic password/);
  });
});

test("exports remain available without Strava registration and Endurain defaults to API keys", async ({
  portal,
  page,
}) => {
  await page.goto(`${portal}/connections?new=strava`);
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByLabel("Authentication")).toHaveValue("export");
  await expect(drawer.getByRole("option", { name: "Strava website (email and password)" })).toBeDisabled();
  await expect(drawer.getByText(/without registering an app/)).toBeVisible();
  await drawer.getByText("Optional: enable Strava API discovery").click();
  await expect(drawer.getByText(/AGENT_AUTOMATION_STRAVA_CLIENT_ID/)).toBeVisible();
  await page.goto(`${portal}/connections?new=endurain`);
  await expect(drawer.getByLabel("Authentication")).toHaveValue("key");
  await drawer.getByLabel("Service URL").fill("https://fitness.example.test");
  await expect(drawer.getByRole("link", { name: "Open Endurain security settings" })).toHaveAttribute(
    "href",
    "https://fitness.example.test/settings/security?tab=sessions",
  );
  await drawer.getByLabel("Account ID").fill("my-endurain");
  await drawer.getByLabel("API key").fill("synthetic-endurain-key");
  await drawer.getByRole("button", { name: "Save", exact: true }).click();
  await expect(drawer.getByRole("button", { name: "Test connection" })).toBeVisible();
  await expect(drawer.getByText("my-endurain")).toBeVisible();
});

test("historical exports are previewed before migration and excluded from new imports", async ({
  portal,
  page,
}, info) => {
  await create(page, portal, "connections", {
    kind: "strava",
    name: "Exports",
    config: { auth: "export", accountId: "fixture" },
  });
  await create(page, portal, "connections", {
    kind: "endurain",
    name: "Training log",
    config: { endpoint: "https://models.example.test", accountId: "example" },
    credentials: { token: "synthetic-key" },
  });
  await page.goto(`${portal}/fitness`);
  await page.getByRole("button", { name: "Upload original" }).click();
  await page.getByLabel("Original file").setInputFiles({
    name: "walk.gpx",
    mimeType: "application/gpx+xml",
    buffer: Buffer.from(
      '<gpx><trk><trkseg><trkpt lat="1" lon="1"><time>2026-01-01T10:00:00Z</time></trkpt></trkseg></trk></gpx>',
    ),
  });
  await page.getByLabel("Strava activity ID").fill("4321");
  await page.getByLabel("Activity title").fill("Sample walk");
  await page.getByLabel("Activity type", { exact: false }).first().fill("Walk");
  await page.getByLabel("Start time").fill("2026-01-01T02:00");
  await page.getByRole("button", { name: "Stage original" }).click();
  await page.getByRole("button", { name: "Import state.json" }).click();
  await page.locator("input[type=file]").setInputFiles({
    name: "state.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ processedStravaIds: ["4321"] })),
  });
  await page.getByRole("button", { name: "Preview migration" }).click();
  await expect(page.getByText(/No history saved/)).toBeVisible();
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByText("History imported", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByLabel("Activity count").fill("35");
  await page.getByLabel("Include sports").fill("Walk,Run");
  await page.getByRole("button", { name: "Preview sync" }).click();
  await expect(page.getByText("Skipped: 1", { exact: true })).toBeVisible();
  await expect(page.getByText("Ready: 0", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run sync" })).toBeDisabled();
  await page.screenshot({ path: info.outputPath("fitness-preview.png") });
  await page.getByRole("button", { name: "Schedule sync" }).click();
  await expect(page.getByLabel("Maximum activities")).toHaveValue("35");
  await page.getByRole("button", { name: "Activity filters, date range and archive" }).click();
  await expect(page.getByLabel("Include sports")).toHaveValue("Walk,Run");
  await page.getByRole("tab", { name: "Schedule", exact: true }).click();
  await expect(page.getByLabel("Cron expression")).toHaveValue("0 23 * * *");
});

test("invoke a connector through its schema-driven form and inspect the durable tool result", async ({
  portal,
  page,
}) => {
  await page.goto(`${portal}/connectors`);
  await page.getByRole("button", { name: "example.echo", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByRole("textbox", { name: /^Text/ }).fill("Ready for a job");
  await drawer.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(page.getByText("Execution completed", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Result", exact: true })).toBeVisible();
  await page.getByText("Tool · example.echo", { exact: true }).click();
  const tool = page.locator("details[open]").filter({ hasText: "Tool · example.echo" });
  await expect(tool.getByRole("heading", { name: "Output" })).toBeVisible();
  await expect(tool.locator("pre").last()).toContainText("Ready for a job");
});

test("create a scheduled notification, inspect five runs, launch and read its result", async ({
  portal,
  page,
}, info) => {
  await page.goto(`${portal}/automations`);
  await page.getByRole("button", { name: "New automation" }).click();
  await page.getByRole("button", { name: "Send a notification" }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByRole("textbox", { name: /^Name/ }).fill("Scheduled note");
  await drawer.getByRole("textbox", { name: /^Message/ }).fill("No model required");
  await drawer.getByRole("tab", { name: "Schedule" }).click();
  await drawer.getByLabel("Cron expression").fill("0 23 * * *");
  await expect(drawer.getByText("Next five runs")).toBeVisible();
  await expect(drawer.locator("time")).toHaveCount(5);
  await page.screenshot({ path: info.outputPath("schedule.png") });
  await drawer.getByRole("button", { name: "Save automation" }).click();
  await page.getByRole("button", { name: "Actions for Scheduled note" }).click();
  await page.getByRole("menuitem", { name: "Run now" }).click();
  await expect(page.getByText("Execution completed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open notifications" }).click();
  await expect(page.getByText("No model required", { exact: true })).toBeVisible();
});

test("desktop navigation, keyboard search and persisted theme and time zone", async ({
  portal,
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(portal);
  await expect(page).toHaveTitle(/Dashboard/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const build = page.getByTitle(/^Agent Automation \d+\.\d+\.\d+/);
  await expect(build).toBeVisible();
  await expect(build).toHaveText(/^v\d+\.\d+\.\d+( · [a-f0-9]{7})?$/);
  await expect(page.getByRole("button", { name: "Settings for Example Member" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("dashboard.png") });
  await page.getByRole("button", { name: "Collapse navigation" }).click();
  await expect(page.getByRole("button", { name: "Expand navigation" })).toBeVisible();
  await page.keyboard.press("Control+k");
  const search = page.getByLabel("Search pages and records");
  await search.fill("settings");
  await search.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign out" })).toHaveAttribute(
    "href",
    `${new URL(portal).origin}/outpost.goauthentik.io/sign_out`,
  );
  await page.getByLabel("Theme", { exact: true }).selectOption("dark");
  await page.getByLabel("Time zone", { exact: true }).fill("UTC");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await page.reload();
  await expect(page.getByLabel("Time zone", { exact: true })).toHaveValue("UTC");
  await expect(page.getByLabel("Theme", { exact: true })).toHaveValue("dark");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await page.screenshot({ path: info.outputPath("settings-dark.png") });
});

test("a mobile reviewer can inspect, approve and follow a live workflow to delivery", async ({
  portal,
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const job = await create(page, portal, "automations", {
    name: "Report sign-off",
    type: "workflow",
    steps: [
      { kind: "transform", id: "count", value: { total: 3 } },
      { kind: "approval", id: "review", message: "Send the {{count.total}} item report?" },
      { kind: "notify", id: "send", message: "Approved report: {{count.total}} items" },
    ],
  });
  const run = await create(page, portal, `automations/${job}/run`, {});
  await page.goto(portal);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("link", { name: "Execution History", exact: true }).click();
  await page.getByRole("link", { name: "Report sign-off" }).click();
  await expect(page).toHaveURL(`${portal}/history/${run}`);
  await expect(page.getByText("Send the 3 item report?", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.screenshot({ path: info.outputPath("approval-mobile.png") });
  await page.getByRole("button", { name: "Approve once" }).click();
  await expect(page.getByText("Execution completed", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Result", exact: true })).toBeVisible();
  const main = page.getByRole("main");
  expect(await main.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath("timeline-mobile.png") });
  await page.getByRole("button", { name: "Open notifications" }).click();
  await expect(page.getByText("Approved report: 3 items", { exact: true })).toBeVisible();
});
