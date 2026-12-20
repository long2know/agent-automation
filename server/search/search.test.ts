import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import type { Connection, Fields, ToolGrant, Usage, WebSearchResult } from "../../shared/index.js";
import type { App, Config, ResolvedConnection, RunContext } from "../core.js";
import { AppError, forbidden } from "../errors.js";
import { sqlite } from "../sqlite.js";
import { discover, withTool } from "../tools/policy.js";
import { matchesNativeSchema } from "../tools/validation.js";
import { searchConnectors } from "./index.js";

const origin = "https://foundry.example.test";
const braveApiKey = "synthetic-brave-only";
const search = { enabled: true, braveApiKey, braveMonthlyLimit: 2, endpoint: "http://searxng:8080/" };
const query = "public & current";

function transport(t: TestContext, ...responses: Response[]) {
  const calls: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    calls.push(new Request(url, init));
    const response = responses.shift();
    assert.ok(response, "Unexpected network request");
    return response;
  });
  t.after(() => assert.equal(responses.length, 0));
  return calls;
}

async function fixture(t: TestContext) {
  const db = sqlite(":memory:");
  t.after(() => db.end());
  await db.query(
    `CREATE TABLE search_usage(provider TEXT,period TEXT,attempts INTEGER,PRIMARY KEY(provider,period))`,
  );
  await db.query(`CREATE TABLE usage_records(owner_id,execution_id,key,provider_id,model,input_tokens,
    output_tokens,cached_tokens,cost,limits,tool_calls,duration_ms,UNIQUE(execution_id,key))`);
  const ownerId = randomUUID();
  await db.query("CREATE TABLE users(id TEXT PRIMARY KEY,enabled BOOLEAN,settings JSON_TEXT)");
  await db.query("INSERT INTO users VALUES ($1,true,$2)", [ownerId, {}]);
  const checkpoints = new Map<string, unknown>();
  const connection: ResolvedConnection = {
    id: randomUUID(),
    ownerId,
    visibility: "private",
    kind: "azure",
    name: "Synthetic Azure",
    credentials: { apiKey: "synthetic-azure-only" },
    config: {
      endpoint: origin,
      apiMode: "responses",
      defaultModel: "default",
      deployments: ["first", "default", "active"].map((id) => ({
        id,
        tools: true,
        structured: false,
        reasoning: [],
      })),
    },
    revision: 1,
    accessRevision: 1,
    status: "connected",
    lastSuccess: null,
    createdAt: "",
    updatedAt: "",
    grants: [],
  };
  const config = { search: { ...search }, allowedOrigins: [origin] } as Config;
  const app = {
    config,
    db,
    native: searchConnectors(config),
    connections: {
      list: async (actor: string): Promise<Connection[]> => (actor === ownerId ? [connection] : []),
      async get(actor: string, id: string, kind?: string) {
        if (actor !== ownerId || id !== connection.id || kind !== connection.kind) throw forbidden();
        return connection;
      },
    },
  } as App;
  const ctx = {
    app,
    key: "step",
    signal: AbortSignal.timeout(5000),
    run: { id: randomUUID(), ownerId, spec: { maxTokens: 1000 } },
    async load(key: string) {
      return structuredClone(checkpoints.get(key));
    },
    async save(key: string, value: unknown) {
      checkpoints.set(key, structuredClone(value));
    },
  } as RunContext;
  const run = (provider: WebSearchResult["provider"], input: Fields = { query }, grants?: ToolGrant[]) => {
    const call = {
      name: `search.${provider}`,
      input,
      ...(provider === "azure" ? { connectionId: connection.id } : {}),
    };
    return withTool(app, ctx.run.ownerId, call, grants, ctx.signal, async (tool) => {
      const output = await tool.execute(ctx);
      assert.ok(matchesNativeSchema(tool.definition.outputSchema, JSON.parse(JSON.stringify(output))));
      return output as WebSearchResult;
    });
  };
  return { db, app, ctx, connection, run };
}

test("only configured search tools can be granted, with short public queries and exact Azure binding", async (t) => {
  const { app, ctx, connection, run } = await fixture(t);
  const calls = transport(t);
  assert.deepEqual(searchConnectors({ ...app.config, search: { ...search, enabled: false } }), []);
  const unconfigured = searchConnectors({ ...app.config, search: { enabled: true, braveMonthlyLimit: 2 } });
  assert.deepEqual(
    unconfigured.flatMap(({ manifest }) => manifest.tools.map(({ name }) => name)),
    ["search.azure"],
  );
  const list = await discover(app, ctx.run.ownerId);
  assert.deepEqual(
    list.map((tool) => [tool.name, tool.effect, tool.connectionId]),
    [
      ["search.brave", "communicate", undefined],
      ["search.searxng", "communicate", undefined],
      ["search.azure", "communicate", connection.id],
    ],
  );
  assert.doesNotMatch(JSON.stringify(list), /synthetic-|searxng:8080/);
  connection.config.apiMode = "chat-only";
  assert.equal(
    (await discover(app, ctx.run.ownerId)).some((tool) => tool.name === "search.azure"),
    false,
  );
  connection.config.apiMode = "responses";
  await assert.rejects(run("brave", { query }, [{ name: "search.brave", mode: "read" }]), {
    code: "forbidden",
  });
  await assert.rejects(run("azure", { query }, [{ name: "search.azure", mode: "allow" }]), {
    code: "forbidden",
  });
  for (const value of ["", " ", "x".repeat(301), "x\ny", "x\ty", "x\u2028y", "token=private", braveApiKey]) {
    await assert.rejects(run("brave", { query: value }), { code: "invalid" });
  }
  await assert.rejects(run("searxng", { query, endpoint: origin }), { code: "invalid" });
  assert.equal(calls.length, 0);
});

test("Brave sends only the query and fixed search parameters, returning bounded plain, unique, safe results", async (t) => {
  const { run } = await fixture(t);
  const url = "https://example.test/a";
  const calls = transport(
    t,
    Response.json({
      web: {
        results: [
          { url, title: "<b>Title</b>", description: "Useful\n<strong>text</strong> &amp; data" },
          { url },
          { url: "javascript:alert(1)" },
          { url: "https://user:password@example.test/" },
          { url: `${url}?token=private` },
          { url: `${url}?%74oken=private` },
          { url: `${url}/echo`, description: "x".repeat(1198) + braveApiKey },
          { url: `${url}/long`, description: `${"x".repeat(1199)}🎈` },
          ...Array.from({ length: 10 }, (_, i) => ({ url: `${url}/${i}` })),
        ],
      },
    }),
  );
  const out = await run("brave", { query: ` ${query} ` }, [{ name: "search.brave", mode: "allow" }]);
  const [request] = calls;
  const target = new URL(request.url);
  assert.equal(target.origin + target.pathname, "https://api.search.brave.com/res/v1/web/search");
  assert.deepEqual(Object.fromEntries(target.searchParams), {
    q: query,
    count: "5",
    result_filter: "web",
    text_decorations: "false",
  });
  assert.equal(request.headers.get("x-subscription-token"), braveApiKey);
  assert.equal(request.redirect, "manual");
  assert.equal(out.results.length, 5);
  assert.deepEqual(out.results[0], { title: "Title", url, snippet: "Useful text & data" });
  assert.equal(out.results[1].url, `${url}/long`);
  assert.ok(out.results[1].snippet.length <= 1200 && out.results[1].snippet.isWellFormed());
  assert.doesNotMatch(JSON.stringify(out), /synthetic-|private|javascript:|password/);
});

test("Brave atomically caps attempted requests across owners, including failures, and resets in UTC", async (t) => {
  const { db, ctx, run } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-31T23:59:59Z") });
  const ok = () => Response.json({ web: { results: [] } });
  const calls = transport(
    t,
    new Response(braveApiKey, { status: 429, headers: { "retry-after": "20" } }),
    ok(),
    ok(),
  );
  await assert.rejects(run("brave"), (error) => {
    assert.ok(error instanceof AppError && !error.retryable);
    assert.equal(error.retryAfter, 20);
    assert.doesNotMatch(error.message, /synthetic/);
    return true;
  });
  ctx.run.ownerId = randomUUID();
  const attempts = await Promise.allSettled([run("brave"), run("brave")]);
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  await assert.rejects(run("brave"), { code: "quota", retryable: false });
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1000);
  await run("brave");
  assert.deepEqual((await db.query("SELECT * FROM search_usage ORDER BY period")).rows, [
    { provider: "brave", period: "2026-01", attempts: 2 },
    { provider: "brave", period: "2026-02", attempts: 1 },
  ]);
  await db.query("DROP TABLE search_usage");
  await assert.rejects(run("brave"), { code: "search_usage_unavailable" });
  assert.equal(calls.length, 3);
});

test("SearXNG only contacts its fixed local origin, never follows redirects or forwards credentials", async (t) => {
  const { run, ctx } = await fixture(t);
  const calls = transport(
    t,
    Response.json({ results: [{ url: "https://example.test", content: "Useful <i>result</i>" }] }),
    Response.redirect("https://other.example.test/"),
    Response.json({ results: [], padding: "x".repeat(1024 * 1024) }),
  );
  const out = await run("searxng");
  assert.equal(out.results[0].snippet, "Useful result");
  assert.equal(calls[0].url, "http://searxng:8080/search?format=json&q=public+%26+current");
  assert.equal(calls[0].redirect, "manual");
  assert.deepEqual(Object.fromEntries(calls[0].headers), { accept: "application/json" });
  await assert.rejects(run("searxng"), { code: "forbidden" });
  await assert.rejects(run("searxng"), { code: "provider_response", retryable: false });
  ctx.signal = AbortSignal.abort();
  await assert.rejects(run("searxng"), { name: "AbortError" });
  assert.equal(calls.length, 3);
});

function hosted(searched = true, usage = { input_tokens: 15, output_tokens: 3 }) {
  const response = {
    status: "completed",
    output: [
      ...(searched ? [{ type: "web_search_call", id: "ws_1", status: "completed" }] : []),
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Public result",
            annotations: [{ type: "url_citation", title: "<b>Example</b>", url: "https://example.test/" }],
          },
        ],
      },
    ],
    usage,
    tool_usage: { web_search: { num_requests: 2 } },
  };
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("Azure Web IQ requires the bound Responses deployment and charges the agent even for billable failures", async (t) => {
  const { ctx, connection, run } = await fixture(t);
  const calls = transport(t, hosted(), hosted(false));
  const usage: Usage[] = [];
  ctx.modelBudget = {
    tokens: 512,
    async charge(cost) {
      usage.push(cost);
    },
  };
  ctx.activeModel = { providerId: randomUUID(), model: "active" };
  await assert.rejects(run("azure"), { code: "forbidden" });
  ctx.activeModel.providerId = connection.id;
  connection.config.apiMode = "chat-completions";
  await assert.rejects(run("azure"), { code: "unsupported" });
  connection.config.apiMode = "responses";
  const result = await run("azure");
  assert.equal(result.results[0].url, "https://example.test/");
  assert.equal(result.results[0].title, "Example");
  assert.equal(result.requests, 2);
  const body = await calls[0].json();
  assert.equal(body.model, "active");
  assert.ok(body.max_output_tokens > 0 && body.max_output_tokens < ctx.modelBudget.tokens);
  await assert.rejects(run("azure"), AppError);
  assert.deepEqual(
    usage.map((u) => [u.model, u.inputTokens, u.outputTokens, u.toolCalls]),
    [
      ["active", 15, 3, 0],
      ["active", 15, 3, 0],
    ],
  );
  ctx.modelBudget.tokens = 1;
  await assert.rejects(run("azure"), { code: "budget_exhausted" });
  assert.equal(calls.length, 2);
});

test("direct Azure tool calls select the configured default or first deployment and meter to the owner", async (t) => {
  const { db, ctx, connection, run } = await fixture(t);
  transport(t, hosted(), hosted(false));
  await run("azure");
  ctx.key = "another";
  connection.config.defaultModel = undefined;
  await assert.rejects(run("azure"), AppError);
  const records = await db.query(
    "SELECT model,input_tokens,output_tokens FROM usage_records WHERE owner_id=$1 AND execution_id=$2 AND provider_id=$3 ORDER BY model",
    [ctx.run.ownerId, ctx.run.id, connection.id],
  );
  assert.deepEqual(records.rows, [
    { model: "default", input_tokens: 15, output_tokens: 3 },
    { model: "first", input_tokens: 15, output_tokens: 3 },
  ]);
});

test("direct Azure searches share the lower of the user and execution token limits across steps", async (t) => {
  const usage = { input_tokens: 120, output_tokens: 60 };
  const calls = transport(t, hosted(true, usage), hosted(true, usage));
  for (const userLimited of [true, false]) {
    const { db, ctx, run } = await fixture(t);
    if (userLimited)
      await db.query("UPDATE users SET settings=$1 WHERE id=$2", [{ tokenLimit: 256 }, ctx.run.ownerId]);
    else ctx.run.spec.maxTokens = 256;
    await run("azure");
    ctx.key = "next";
    await assert.rejects(run("azure"), { code: "budget_exhausted" });
    assert.equal((await db.query("SELECT * FROM usage_records")).rowCount, 1);
  }
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok((await call.json()).max_output_tokens < 256);
});

test("a failed Azure usage write reports accounting failure without redispatching the search", async (t) => {
  const { db, run } = await fixture(t);
  const calls = transport(t, hosted());
  await db.query(`CREATE TRIGGER fail_usage BEFORE INSERT ON usage_records
    BEGIN SELECT RAISE(ABORT, 'synthetic database error'); END`);
  await assert.rejects(run("azure"), (error) => {
    assert.ok(error instanceof AppError && !error.retryable);
    assert.match(error.message, /usage|accounting/i);
    assert.doesNotMatch(error.message, /synthetic|HTTP/);
    return true;
  });
  assert.equal(calls.length, 1);
});
