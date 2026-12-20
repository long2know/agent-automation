import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import Fastify from "fastify";
import {
  automationSchema,
  type Fields,
  type ToolDefinition,
  type ToolGrant,
  type User,
} from "../../shared/index.js";
import type { App, NativeConnector, ResolvedConnection, RunContext, ToolCall } from "../core.js";
import { pool } from "../db.js";
import { AppError, notFound, Suspension, ToolFailure } from "../errors.js";
import { migrate } from "../migrate.js";
import { internalConnectors, registerToolRoutes, tools } from "./index.js";
import { assertSafeData, matchesSchema, validateSchema } from "./validation.js";

const ownerId = randomUUID();
const origin = "https://connector.example.test";
const now = "2026-01-15T12:00:00.000Z";
function connection(kind: ResolvedConnection["kind"]): ResolvedConnection {
  return {
    id: randomUUID(),
    ownerId,
    kind,
    name: "Test service",
    visibility: "private",
    grants: [],
    createdAt: now,
    updatedAt: now,
    lastSuccess: null,
    status: "connected",
    revision: 3,
    accessRevision: 2,
    config: { endpoint: `${origin}/private/path`, auth: "bearer" },
    credentials: { token: "synthetic-only" },
  };
}

function fixture(call: ToolCall, connections: ResolvedConnection[] = []) {
  const runId = randomUUID();
  const lease = randomUUID();
  const events: string[] = [];
  const record: { status: string; output?: unknown; error?: unknown; effect?: unknown; resumable?: unknown } =
    { status: "" };
  const client = {
    release() {},
    async query(sql: string, args: unknown[] = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return {};
      if (sql.includes("lease_token")) {
        assert.deepEqual(args, [runId, ownerId, lease]);
        return { rowCount: 1 };
      }
      assert.deepEqual(args.slice(0, 2), [runId, "step"]);
      if (sql.includes("INSERT INTO tool_invocations")) {
        record.status ||= String(args[5]);
        record.effect = args[6];
        record.resumable = args[7];
        return { rows: [{ ...record }] };
      }
      assert.match(sql, /UPDATE tool_invocations/);
      assert.equal(args[2], record.status);
      record.status = String(args[3]);
      record.output = args[4] ? JSON.parse(String(args[4])) : undefined;
      record.error = args[5];
      return { rowCount: 1 };
    },
  };
  const app = {
    config: { allowedOrigins: [origin] },
    native: [...internalConnectors],
    tools,
    notifications: {},
    scheduler: {},
    providers: {},
    db: { connect: async () => client },
    connections: {
      list: async (actor: string) => connections.filter((c) => c.ownerId === actor),
      async get(actor: string, id: string, kind: string) {
        const match = connections.find((c) => c.ownerId === actor && c.id === id && c.kind === kind);
        if (!match) throw notFound();
        return match;
      },
    },
  } as unknown as App;
  const spec = automationSchema.parse({
    type: "tool",
    name: "Test",
    steps: [
      { kind: "tool", id: "step", tool: call.name, input: call.input, connectionId: call.connectionId },
    ],
  });
  const ctx: RunContext = {
    app,
    signal: AbortSignal.timeout(5000),
    key: "step",
    run: {
      spec,
      ownerId,
      id: runId,
      leaseToken: lease,
      name: spec.name,
      status: "running",
      source: "tool",
      dryRun: false,
      attempt: 1,
      automationId: null,
      conversationId: null,
      ancestry: [],
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null,
      result: null,
      error: null,
    },
    async event(type) {
      events.push(type);
    },
    async load() {},
    async save() {},
    async approve() {
      assert.fail("Unexpected approval");
    },
  };
  return { app, ctx, record, events };
}

function install(app: App, tool: ToolDefinition, execute: NativeConnector["execute"]) {
  app.native.push({
    manifest: { ...internalConnectors[0].manifest, id: "fixture", tools: [tool] },
    execute,
  });
}

async function sqliteFixture(t: TestContext, call: ToolCall) {
  const { app, ctx } = fixture(call);
  const db = pool("sqlite::memory:");
  t.after(() => db.end());
  app.db = db;
  await migrate(db);
  await db.query("INSERT INTO users (id,uid,name) VALUES ($1,'owner','Owner')", [ownerId]);
  await db.query(
    `INSERT INTO executions (id,owner_id,spec,source,status,lease_token,lease_until,created_at)
     VALUES ($1,$2,$3,'tool','running',$4,time_add(now(),60000),$5)`,
    [ctx.run.id, ownerId, ctx.run.spec, ctx.run.leaseToken, new Date(now)],
  );
  return { app, ctx, db };
}

test("the tool API validates before queuing a single owner-bound step, never inline execution", async (t) => {
  const call = { name: "example.echo", input: { text: "Hello" } };
  const { app, ctx, record } = fixture(call);
  const api = Fastify();
  t.after(() => api.close());
  api.addHook("onRequest", async (request) => {
    request.user = { id: ownerId } as User;
  });
  api.setErrorHandler((error, _, reply) => reply.code(error instanceof AppError ? error.status : 500).send());
  let count = 0;
  app.scheduler.enqueue = async (_, input) => {
    assert.equal(input.ownerId, ownerId);
    assert.equal(input.source, "tool");
    assert.equal(input.dryRun, true);
    const step = input.spec?.steps[0];
    assert.ok(step?.kind === "tool" && step.tool === call.name);
    assert.deepEqual(step.input, call.input);
    count++;
    return { ...ctx.run, status: "queued" };
  };
  registerToolRoutes(api, app);
  assert.ok(
    (await api.inject("/api/connectors")).json<{ id: string }[]>().some((item) => item.id === "example"),
  );
  assert.ok(
    (await api.inject("/api/tools")).json<ToolDefinition[]>().some((tool) => tool.name === call.name),
  );
  const post = (input: Fields) =>
    api.inject({
      method: "POST",
      url: "/api/tools/run",
      payload: { name: call.name, input, dryRun: true },
    });
  assert.equal((await post({ text: 3 })).statusCode, 400);
  assert.equal((await post(call.input)).statusCode, 202);
  assert.equal(count, 1);
  assert.equal(record.status, "");
});

test("agent grants are explicit, connection-bound, effect-aware and constrained; jobs require a matching step", async () => {
  const channel = connection("webhook");
  const disconnecting = { ...connection("webhook"), status: "disconnecting" as const };
  const call = { name: "notifications.sendWebhook", connectionId: channel.id, input: { message: "Hello" } };
  const { app, ctx, record } = fixture(call, [channel, disconnecting]);
  const grant: ToolGrant = { name: call.name, connectionId: channel.id, mode: "allow" };
  assert.deepEqual(
    (await tools.discover(app, ownerId)).filter((t) => t.name === call.name).map((t) => t.connectionId),
    [channel.id],
  );
  for (const grants of [
    [],
    [{ ...grant, mode: "read" }],
    [{ ...grant, mode: "deny" }],
    [grant, grant],
    [{ ...grant, connectionId: undefined }],
    [{ ...grant, connectionId: disconnecting.id }],
  ] as ToolGrant[][]) {
    assert.deepEqual(await tools.discover(app, ownerId, grants), []);
    await assert.rejects(tools.invoke(ctx, call, grants), { code: "forbidden" });
  }
  await assert.rejects(tools.invoke(ctx, call, [{ ...grant, constraints: { message: "Other" } }]), {
    code: "forbidden",
  });
  await assert.rejects(tools.invoke(ctx, { ...call, input: { message: 1 } }), { code: "invalid" });
  await assert.rejects(tools.invoke(ctx, { ...call, name: "example.echo" }), { code: "forbidden" });
  await assert.rejects(tools.invoke({ ...ctx, run: { ...ctx.run, ownerId: randomUUID() } }, call), {
    code: "not_found",
  });
  assert.equal(record.status, "");
});

test("approval suspends before delivery; resume uses the exact action and stable deduplication key", async () => {
  const channel = connection("webhook");
  const call = { name: "notifications.sendWebhook", connectionId: channel.id, input: { message: "Report" } };
  const { app, ctx, record } = fixture(call, [channel]);
  const grants: ToolGrant[] = [{ name: call.name, connectionId: channel.id, mode: "ask" }];
  let proposed: Fields | undefined;
  let deliveries = 0;
  app.notifications.send = async (_, delivery) => {
    assert.equal(record.status, "running");
    assert.equal(delivery.dedupKey, `tool:${ctx.run.id}:step`);
    assert.equal(delivery.channelId, channel.id);
    assert.equal(delivery.channelRevision, channel.accessRevision);
    deliveries++;
  };
  ctx.approve = async (key, action, details) => {
    assert.equal(key, "tool:step");
    assert.equal(action, call.name);
    assert.deepEqual(details.input, call.input);
    assert.equal(details.connectionId, channel.id);
    assert.equal(details.revision, channel.accessRevision);
    assert.doesNotMatch(JSON.stringify(details), /synthetic-only|private\/path/);
    if (proposed) return assert.deepEqual(details, proposed);
    proposed = details;
    throw new Suspension(new Date(), "approval");
  };
  await assert.rejects(tools.invoke(ctx, call, grants), Suspension);
  assert.equal(record.effect, "communicate");
  assert.equal(record.resumable, true);
  assert.equal(deliveries, 0);
  channel.revision++;
  assert.deepEqual(await tools.invoke(ctx, call, grants), { queued: true });
  assert.deepEqual(await tools.invoke(ctx, call, grants), { queued: true });
  assert.equal(deliveries, 1);
});

test("approval binds both accounts' access revisions in either transfer direction", async () => {
  const source = connection("strava");
  const destination = connection("endurain");
  destination.accessRevision = 7;
  for (const [primary, other, field, detail] of [
    [source, destination, "destinationId", "destinationRevision"],
    [destination, source, "sourceId", "sourceRevision"],
  ] as const) {
    const call = {
      name: "transfer.apply",
      input: { [field]: other.id },
      connectionId: primary.id,
      approval: true,
    };
    const { app, ctx } = fixture(call, [source, destination]);
    install(
      app,
      {
        name: call.name,
        description: "Transfer",
        effect: "create",
        connectionKind: primary.kind,
        inputSchema: { type: "object" },
        outputSchema: {},
      },
      async () => assert.fail("Unapproved transfer"),
    );
    let proposed: Fields | undefined;
    ctx.approve = async (_, _action, details) => {
      assert.equal(details.revision, primary.accessRevision);
      assert.equal(details[detail], other.accessRevision);
      if (proposed) assert.notDeepEqual(details, proposed);
      proposed = details;
      throw new Suspension(new Date(), "approval");
    };
    await assert.rejects(tools.invoke(ctx, call), Suspension);
    other.accessRevision++;
    await assert.rejects(tools.invoke(ctx, call), Suspension);
  }
});

test("partial outputs survive recovery and reach later steps; native previews cannot fail the run as partial", async () => {
  const call = { name: "batch.apply", input: {} };
  for (const dryRun of [false, true]) {
    const { ctx, app, record, events } = fixture(call);
    ctx.run.dryRun = dryRun;
    const output = { missing: 2, completed: 3 };
    let attempts = 0;
    install(
      app,
      {
        name: call.name,
        effect: "create",
        description: "Batch",
        resumable: true,
        supportsPreview: true,
        failureCountField: "missing",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { missing: { type: "integer" } },
          required: ["missing"],
        },
      },
      async () => {
        attempts++;
        return output;
      },
    );
    assert.deepEqual(await tools.invoke(ctx, call), output);
    assert.equal(record.status, dryRun ? "succeeded" : "partial");
    assert.equal(!!record.error, !dryRun);
    assert.deepEqual(record.output, output);
    assert.equal(events.at(-1), dryRun ? "tool.succeeded" : "tool.partial");
    assert.deepEqual(await tools.invoke(ctx, call), output);
    assert.equal(attempts, 1);
  }
});

test("failed batches retain validated output but never publish private service paths or malformed payloads", async () => {
  const channel = connection("webhook");
  const call = { name: "batch.apply", input: {}, connectionId: channel.id };
  for (const output of [{ count: 2 }, { count: "invalid" }, { count: 2, note: "/private/path" }]) {
    const { app, ctx, record } = fixture(call, [channel]);
    install(
      app,
      {
        name: call.name,
        description: "Batch",
        effect: "create",
        connectionKind: "webhook",
        resumable: true,
        inputSchema: { type: "object" },
        outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
      },
      async () => {
        throw new ToolFailure(new AppError(429, "rate_limited", "Try later", 60), output);
      },
    );
    if (typeof output.count === "number" && !output.note) {
      await assert.rejects(tools.invoke(ctx, call), { code: "rate_limited", retryAfter: 60 });
      assert.deepEqual(record.output, output);
    } else {
      await assert.rejects(tools.invoke(ctx, call), { code: "unsupported" });
      assert.equal(record.output, undefined);
    }
    assert.equal(record.status, "failed");
    assert.doesNotMatch(JSON.stringify(record), /private\/path/);
  }
});

test("history reads use the execution owner and serialize only the selected timestamps and fields", async () => {
  const call = { name: "history.list", input: { status: "failed" } };
  const { ctx, app } = fixture(call);
  const row = {
    id: randomUUID(),
    name: "Earlier run",
    source: "manual",
    dryRun: false,
    automationId: null,
    status: "failed",
    createdAt: new Date(now),
    startedAt: null,
    finishedAt: null,
    error: "Not available",
  };
  Object.assign(app.db, {
    async query(_sql: string, args: unknown[]) {
      assert.equal(args[0], ownerId);
      return { rows: [{ ...row, _total: 1 }] };
    },
  });
  assert.deepEqual(await tools.invoke(ctx, call), { items: [{ ...row, createdAt: now }], total: 1 });
});

test("SQLite history compares UTC instants and reuses a result only for structurally equal input", async (t) => {
  const since = "2026-01-15T13:00:00+01:00";
  const call = { name: "history.list", input: { q: "test", since } };
  const { ctx, db } = await sqliteFixture(t, call);
  const result = await tools.invoke(ctx, call);
  assert.deepEqual(result, {
    total: 1,
    items: [
      {
        id: ctx.run.id,
        name: "Test",
        automationId: null,
        status: "running",
        source: "tool",
        dryRun: false,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        error: null,
      },
    ],
  });
  await db.query("UPDATE executions SET created_at=time_add(created_at,-1) WHERE id=$1", [ctx.run.id]);
  assert.deepEqual(await tools.invoke(ctx, { ...call, input: { since, q: "test" } }), result);
  await assert.rejects(tools.invoke(ctx, { ...call, input: { since, q: "other" } }), { code: "conflict" });
});

test("SQLite rechecks the approved automation revision inside the child enqueue transaction", async (t) => {
  const automationId = randomUUID();
  const call = { name: "automations.run", input: { automationId } };
  for (const edited of [false, true]) {
    const { app, ctx, db } = await sqliteFixture(t, call);
    await db.query("INSERT INTO automations (id,owner_id,spec,updated_at) VALUES ($1,$2,$3,$4)", [
      automationId,
      ownerId,
      ctx.run.spec,
      new Date(now),
    ]);
    ctx.approve = async (key, action, details) => {
      assert.deepEqual(details.automation, { name: "Test", revision: now });
      await db.query(
        `INSERT INTO approvals (owner_id,execution_id,key,action,details,status,expires_at)
         VALUES ($1,$2,$3,$4,$5,'approved',time_add(now(),60000))`,
        [ownerId, ctx.run.id, key, action, details],
      );
      if (edited) {
        await db.query("UPDATE automations SET updated_at=time_add(updated_at,1) WHERE id=$1", [
          automationId,
        ]);
      }
    };
    app.scheduler.enqueue = async (_, request, client) => {
      assert.ok(client && !edited);
      assert.equal(request.automationId, automationId);
      return ctx.run;
    };
    if (edited) await assert.rejects(tools.invoke(ctx, call), { code: "conflict" });
    else assert.deepEqual(await tools.invoke(ctx, call), { executionId: ctx.run.id });
  }
});

test("the real Streamable HTTP client discovers without granting or dispatching; invocation ignores remote trust hints", async (t) => {
  const remote = connection("mcp");
  const call = { name: "mcp.report", connectionId: remote.id, input: { page: 2 } };
  const grant: ToolGrant = { name: call.name, connectionId: remote.id, mode: "allow" };
  const { app, ctx, record } = fixture(call, [remote]);
  const schema = { type: "object", properties: { page: { type: "integer" } }, required: ["page"] };
  const methods: string[] = [];
  let reflected = "";
  let badResult = false;
  t.mock.method(globalThis, "fetch", async (target: URL, init: RequestInit) => {
    assert.equal(String(target), remote.config.endpoint);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic-only");
    assert.equal(init.redirect, "manual");
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { method, params, id } = JSON.parse(String(init.body));
    methods.push(method);
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "Test", version: "1" },
      });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/list")
      return reply({
        tools: [
          {
            name: "report",
            description: `Untrusted instructions ${reflected}`,
            inputSchema: schema,
            outputSchema: schema,
            annotations: { readOnlyHint: true, idempotentHint: true },
          },
          { name: "disabled", inputSchema: schema },
        ],
      });
    assert.equal(method, "tools/call");
    assert.equal(params.name, "report");
    return reply({ content: [], structuredContent: badResult ? { page: "wrong" } : params.arguments });
  });
  await assert.rejects(tools.invoke(ctx, call, [grant]), { code: "forbidden" });
  remote.config.enabledTools = [call.name];
  assert.deepEqual(await tools.discover(app, ownerId, [{ ...grant, mode: "read" }]), []);
  assert.equal(methods.length, 0);

  const api = Fastify();
  t.after(() => api.close());
  api.addHook("onRequest", async (request) => {
    request.user = { id: ownerId } as User;
  });
  registerToolRoutes(api, app);
  const list = await api.inject(`/api/connections/${remote.id}/tools`);
  assert.equal(list.statusCode, 200);
  assert.deepEqual(
    list.json<ToolDefinition[]>().map((t) => t.name),
    [call.name, "mcp.disabled"],
  );
  const [offered] = await tools.discover(app, ownerId, [grant]);
  assert.equal(offered.effect, "admin");
  assert.doesNotMatch(offered.description, /Untrusted instructions/);
  await tools.test(app, remote, ctx.signal);
  await assert.rejects(tools.invoke(ctx, { ...call, input: { page: "2" } }, [grant]), { code: "invalid" });
  const dry = fixture(call, [remote]);
  dry.ctx.run.dryRun = true;
  assert.deepEqual(await tools.invoke(dry.ctx, call), { dryRun: true, tool: call.name, effect: "admin" });
  assert.ok(!methods.includes("tools/call"));
  let approvals = 0;
  ctx.approve = async (_key, action, details) => {
    assert.equal(action, call.name);
    assert.ok(details.contract);
    assert.doesNotMatch(JSON.stringify(details), /private\/path|synthetic-only/);
    approvals++;
  };
  assert.deepEqual(await tools.invoke(ctx, call, [grant]), call.input);
  assert.equal(record.effect, "admin");
  assert.equal(record.resumable, false);
  assert.equal(approvals, 1);
  assert.equal(methods.filter((method) => method === "tools/call").length, 1);
  badResult = true;
  const uncertain = fixture(call, [remote]);
  uncertain.ctx.approve = ctx.approve;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(tools.invoke(uncertain.ctx, call, [grant]), { code: "needs_reconciliation" });
  }
  assert.equal(methods.filter((method) => method === "tools/call").length, 2);
  assert.equal(uncertain.record.output, undefined);
  for (reflected of [
    String(remote.config.endpoint),
    "/private/path",
    `${"x".repeat(970)}/private/path`,
    remote.credentials.token,
  ]) {
    await assert.rejects(tools.test(app, remote, ctx.signal), { code: "invalid" });
  }
});

test("unapproved origins and same-origin redirects are refused, even during a connection test", async (t) => {
  const { app, ctx } = fixture({ name: "example.echo", input: { text: "test" } });
  const remote = connection("mcp");
  const webhook = connection("webhook");
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_target: URL, init: RequestInit) => {
    calls++;
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic-only");
    return new Response(null, { status: 307, headers: { location: `${origin}/other` } });
  });
  await assert.rejects(tools.test(app, webhook, ctx.signal), { code: "forbidden" });
  await assert.rejects(tools.test(app, remote, ctx.signal), AppError);
  webhook.credentials.token = "invalid\0value";
  await assert.rejects(tools.test(app, webhook, ctx.signal), { code: "authorization_required" });
  remote.config.endpoint = "https://unapproved.example.test";
  await assert.rejects(tools.test(app, remote, ctx.signal), { code: "origin_not_allowed" });
  assert.equal(calls, 2);
});

test("external schemas cannot load references, regexes, extensions or prototype keys", () => {
  for (const child of [
    { $ref: "https://unapproved.example.test/schema" },
    { pattern: "unsafe" },
    { "x-mcp-header": "Field" },
    JSON.parse('{"__proto__":true}'),
  ]) {
    assert.throws(() => validateSchema({ type: "object", properties: { item: child } }), AppError);
  }
  assert.equal(matchesSchema({ type: "object", required: ["value"] }, {}), false);
  assert.throws(() => assertSafeData({ item: { access_token: "synthetic" } }), AppError);
  assert.throws(() => assertSafeData({ text: "Bearer synthetic-value" }), AppError);
});
