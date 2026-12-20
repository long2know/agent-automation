import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { type TestContext, test } from "node:test";
import {
  CopilotClient,
  type CreateSessionOptions,
  type ManagedSettingsResolvedData,
  type MessageOptions,
  type Model,
  type ToolInvocation,
  ToolSet,
} from "@microsoft/copilot-sdk";
import type { ToolDefinition } from "../../shared/index.js";
import type { App, ModelRequest, ResolvedConnection } from "../core.js";
import { AppError, ModelFailure } from "../errors.js";
import { clientOptions } from "./copilot-runtime.js";
import { providers } from "./index.js";
import { sessionFiles } from "./session-files.js";

const model: Model = {
  id: "test-model",
  name: "Test Model",
  capabilities: {
    supports: { reasoningEffort: true, toolCalls: true },
    limits: { max_output_tokens: 3000, max_context_window_tokens: 16000 },
  },
  supportedReasoningEfforts: ["high", "future-value"],
  policy: { state: "enabled" },
  billing: { multiplier: 2 },
};
const operation: ToolDefinition = {
  name: "team.send",
  connectionId: "server-only",
  effect: "communicate",
  description: "Send a message",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  outputSchema: {},
};
const args = { text: "Please review" };
const invocation = (toolName: string, value: unknown = args): ToolInvocation => ({
  toolName,
  toolCallId: "call-1",
  sessionId: "sdk-session",
  requestId: "external-1",
  arguments: value,
});

function fixture(
  t: TestContext,
  respond?: (config: CreateSessionOptions, dispatch: (event: unknown) => void) => Promise<unknown>,
) {
  const connection: ResolvedConnection = {
    id: "connection",
    ownerId: "owner",
    kind: "copilot",
    visibility: "private",
    status: "connected",
    config: { auth: "device" },
    name: "Test",
    grants: [],
    createdAt: "",
    updatedAt: "",
    lastSuccess: null,
    revision: 1,
    accessRevision: 1,
    credentials: {
      clientId: "Iv1.test",
      accessToken: "ghu_synthetic",
      refreshToken: "ghr_synthetic",
      expiresAt: String(Date.now() + 300_000),
      refreshExpiresAt: String(Date.now() + 600_000),
    },
  };
  const app = {
    providers,
    config: { githubClientId: "Iv1.test" },
    connections: {
      async get(ownerId: string, id: string) {
        assert.equal(ownerId, connection.ownerId);
        assert.equal(id, connection.id);
        return connection;
      },
    },
  } as App;
  const deltas: string[] = [];
  const controller = new AbortController();
  const input: ModelRequest = {
    model: model.id,
    reasoning: "high",
    maxTokens: 400,
    tools: [],
    connection,
    signal: controller.signal,
    messages: [
      { role: "system", content: "Be concise" },
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
      { role: "user", content: "last" },
    ],
    async delta(text) {
      await Promise.resolve();
      deltas.push(text);
    },
  };
  const policy: ManagedSettingsResolvedData = {
    failClosed: false,
    deviceManaged: false,
    serverManaged: false,
    bypassPermissionsDisabled: false,
    managedKeys: [],
    source: "none",
  };
  const allowed = { effectiveAllowedModels: [model.id], fallbackModel: model.id };
  const sessions: CreateSessionOptions[] = [];
  const sends: MessageOptions[] = [];
  const history: unknown[] = [];
  const continuations: unknown[] = [];
  const selected = structuredClone(model);
  const lookups: string[] = [];
  const events: unknown[] = [];
  const homes: string[] = [];
  t.mock.method(fs, "mkdir", async () => {});
  t.mock.method(fs, "rm", async (path: string) => {
    homes.push(path);
  });
  const stopped = t.mock.method(CopilotClient.prototype, "forceStop", async () => {});
  t.mock.method(CopilotClient.prototype, "start", async function (this: CopilotClient) {
    Object.defineProperty(this, "rpc", {
      value: {
        models: {
          list: async ({ gitHubToken }: { gitHubToken: string }) => {
            lookups.push(gitHubToken);
            return {
              models: [
                selected,
                { ...model, id: "auto" },
                { ...model, id: "utility", utility: true },
                { ...model, id: "denied", policy: { state: "disabled" } },
                { ...model, id: "other", provider: { kind: "loki" } },
              ],
            };
          },
        },
        managedSettings: {
          resolve: async () => ({ account: "owner", diagnostics: [], layers: [], resolved: policy }),
        },
      },
    });
  });
  t.mock.method(CopilotClient.prototype, "createSession", async (config: CreateSessionOptions) => {
    sessions.push(config);
    let dispatch: (event: unknown) => void;
    return {
      sessionId: "sdk-session",
      permissionModeResult: { success: true, mode: "manual" },
      rpc: {
        async sendMessages(request: unknown) {
          continuations.push(request);
          dispatch({ type: "assistant.message", data: { model: model.id, content: "Sent" } });
          dispatch({ type: "session.idle", data: { mode: "interactive" } });
          return { messageIds: [] };
        },
        model: {
          getCurrent: async () => ({ modelId: model.id, reasoningEffort: "high" }),
          setAllowedModels: async () => allowed,
        },
        history: {
          importConversation: async (data: unknown) => {
            history.push(data);
          },
        },
        managedSettings: { get: async () => policy },
      },
      on(callback: (event: unknown) => void) {
        dispatch = callback;
        return () => {};
      },
      async sendAndWait(options: MessageOptions) {
        sends.push(options);
        if (respond) return respond(config, dispatch);
        for (const event of events) dispatch(event);
        return {
          type: "assistant.message",
          data: { model: model.id, content: "hello", reasoningText: "private" },
        };
      },
    };
  });
  return {
    app,
    input,
    controller,
    deltas,
    events,
    sessions,
    sends,
    history,
    continuations,
    selected,
    policy,
    allowed,
    lookups,
    homes,
    stopped,
  };
}

test("Copilot discovery and turns isolate identities, import only visible history and preserve credit units", async (t) => {
  const { app, input, events, deltas, sessions, sends, history, lookups, homes, stopped } = fixture(t);
  const models = await providers.models(app, input.connection, input.signal);
  assert.deepEqual(models, [
    {
      id: model.id,
      name: "Test Model",
      tools: true,
      structured: false,
      reasoning: ["high"],
      multiplier: 2,
      maxTokens: 3000,
    },
  ]);
  input.connection.credentials.accessToken = "ghu_other";
  events.push(
    { type: "assistant.reasoning_delta", data: { deltaContent: "hidden" } },
    { type: "assistant.message_delta", data: { deltaContent: "hel" } },
    { type: "assistant.message_delta", agentId: "nested", data: { deltaContent: "ignored" } },
    { type: "assistant.message_delta", data: { deltaContent: "lo" } },
    {
      type: "assistant.usage",
      data: {
        model: model.id,
        inputTokens: 4,
        outputTokens: 2,
        cacheReadTokens: 1,
        cost: 2,
        aiCreditsStatus: "complete",
        copilotUsage: { totalNanoAiu: 500_000_000 },
      },
    },
  );
  const response = await providers.generate(app, input);
  assert.deepEqual(lookups, ["ghu_synthetic", "ghu_other"]);
  assert.deepEqual(deltas, ["hel", "lo"]);
  assert.equal(response.text, "hello");
  assert.equal(response.usage.outputTokens, 2);
  assert.equal(response.usage.cachedTokens, 1);
  assert.equal(response.usage.cost, undefined);
  assert.equal(response.usage.limits?.aiCredits, 0.5);
  assert.equal(response.usage.limits?.premiumRequests, 2);
  assert.doesNotMatch(JSON.stringify(response), /private|hidden|ghu_|ghr_/);
  assert.equal(sends[0].prompt, "last");
  assert.match(sends[0].source ?? "", /^automation-/);
  assert.match(JSON.stringify(history), /first.*second/);
  assert.doesNotMatch(JSON.stringify(history), /Be concise|last|private|ghu_|ghr_/);
  const options = sessions[0];
  assert.equal(options.github?.token, "ghu_other");
  assert.equal(options.github?.interactiveUser, false);
  assert.equal(options.inference?.capabilities?.limits?.max_output_tokens, 400);
  assert.deepEqual(options.policy?.allowedModels, [model.id]);
  assert.deepEqual(options.tools?.availableTools, []);
  assert.ok(options.tools?.excludedTools instanceof ToolSet);
  assert.deepEqual(options.tools.excludedTools.toArray(), ["builtin:*", "mcp:*", "custom:*"]);
  assert.deepEqual(
    await options.permissions?.onRequest?.(
      { kind: "read", path: "anything", intention: "test" },
      { sessionId: "x" },
    ),
    { kind: "reject" },
  );
  assert.equal(options.hooks?.enableHostHooks, false);
  assert.equal(options.enableConfigDiscovery, false);
  assert.equal(options.extensions?.enabled, false);
  assert.equal(options.execution?.maxToolTurns, 1);
  assert.equal(stopped.mock.callCount(), 2);
  assert.equal(new Set(homes).size, 2);
});

test("unverified policy, model substitution, and unsupported requests never reach Copilot inference", async (t) => {
  const { app, input, policy, sessions, sends, allowed, selected } = fixture(t);
  await assert.rejects(providers.generate(app, { ...input, outputSchema: {} }), { code: "unsupported" });
  selected.capabilities.supports = { toolCalls: false, reasoningEffort: true };
  await assert.rejects(providers.generate(app, { ...input, tools: [operation] }), { code: "unsupported" });
  policy.managedKeys = ["enabledPlugins"];
  await assert.rejects(providers.generate(app, input), { code: "copilot_policy" });
  assert.equal(sessions.length, 0);
  policy.managedKeys = [];
  allowed.fallbackModel = "different";
  await assert.rejects(providers.generate(app, input), { code: "unsupported" });
  assert.equal(sends.length, 0);
});

test("a single terminal custom proposal returns to the app; its result continues a fresh, tools-disabled turn", async (t) => {
  let recorded: unknown;
  const { app, input, sends, sessions, history, continuations, deltas } = fixture(
    t,
    async (config, dispatch) => {
      const proposal = config.tools?.definitions?.[0];
      assert.ok(proposal?.handler);
      const call = invocation(proposal.name);
      dispatch({
        type: "assistant.tool_call_delta",
        data: { toolCallId: call.toolCallId, toolName: call.toolName, inputDelta: "{" },
      });
      dispatch({
        type: "assistant.message",
        data: {
          model: model.id,
          content: "",
          toolRequests: [{ toolCallId: call.toolCallId, name: proposal.name, arguments: args }],
        },
      });
      dispatch({ type: "tool.execution_start", data: call });
      recorded = await proposal.handler(args, call);
      dispatch({ type: "external_tool.requested", data: call });
      dispatch({ type: "external_tool.completed", data: { requestId: call.requestId } });
      dispatch({ type: "tool.execution_complete", data: { toolCallId: call.toolCallId, success: true } });
      dispatch({ type: "assistant.usage", data: { model: model.id, outputTokens: 9 } });
      // A terminal tool need not produce a final text reply.
      return undefined;
    },
  );
  input.tools = [operation];
  const first = await providers.generate(app, input);
  const options = sessions[0];
  const tool = options.tools?.definitions?.[0];
  assert.ok(tool);
  assert.equal(tool.isTerminal, true);
  assert.equal(tool.skipPermission, true);
  assert.deepEqual(tool.parameters, operation.inputSchema);
  assert.equal(options.permissions?.mode, "manual");
  assert.equal(options.execution?.maxToolTurns, 1);
  assert.ok(options.tools?.availableTools instanceof ToolSet);
  assert.deepEqual(options.tools.availableTools.toArray(), [`custom:${tool.name}`]);
  assert.ok(options.tools.excludedTools instanceof ToolSet);
  assert.deepEqual(options.tools.excludedTools.toArray(), ["builtin:*", "mcp:*"]);
  assert.deepEqual(options.mcp?.servers, {});
  assert.doesNotMatch(JSON.stringify(tool), /server-only/);
  assert.match(JSON.stringify(recorded), /No action was executed/);
  assert.deepEqual(deltas, []);
  assert.deepEqual(first.calls, [{ id: "call-1", name: operation.name, input: args }]);
  assert.equal(first.usage.toolCalls, 1);
  assert.equal(first.usage.outputTokens, 9);

  // The runtime withholds definitions on the last budgeted turn, even after an approved operation.
  input.messages.push(
    { role: "assistant", content: first.text, calls: first.calls },
    { role: "tool", callId: "call-1", content: '{"sent":true}' },
  );
  input.tools = [];
  const second = await providers.generate(app, input);
  assert.deepEqual(second.calls, []);
  assert.equal(second.text, "Sent");
  assert.equal(sends.length, 1);
  assert.deepEqual(continuations, [{ messages: [], wait: true, maxToolTurns: 1 }]);
  assert.deepEqual(sessions[1].tools?.definitions, []);
  assert.deepEqual(sessions[1].tools?.availableTools, []);
  assert.partialDeepStrictEqual(history[1], {
    events: [
      { type: "user.message", data: { content: "first" } },
      { type: "assistant.message", data: { content: "second" } },
      { type: "user.message", data: { content: "last" } },
      {
        type: "assistant.message",
        data: { toolRequests: [{ name: tool.name, toolCallId: "call-1", arguments: args }] },
      },
      { type: "tool.execution_start", data: { toolName: tool.name, toolCallId: "call-1", arguments: args } },
      {
        type: "tool.execution_complete",
        data: { toolCallId: "call-1", success: true, result: { content: '{"sent":true}' } },
      },
    ],
  });
  assert.doesNotMatch(JSON.stringify(history[1]), /Proposal recorded|server-only/);
});

test("malformed arguments, duplicate or nested callbacks and noncustom runtime activity fail closed", async (t) => {
  let scenario = "";
  const { app, input } = fixture(t, async (options, dispatch) => {
    const tool = options.tools?.definitions?.[0];
    assert.ok(tool?.handler);
    const call = invocation(tool.name);
    if (scenario === "arguments") {
      const invalid = { text: 1 };
      await tool.handler(invalid, invocation(tool.name, invalid));
    } else if (scenario === "nested") {
      await tool.handler(args, { ...call, agentId: "subagent" });
    } else if (scenario === "unhandled") {
      dispatch({
        type: "assistant.message",
        data: {
          content: "",
          toolRequests: [{ name: tool.name, toolCallId: call.toolCallId, arguments: args }],
        },
      });
    } else {
      await tool.handler(args, call);
      if (scenario === "duplicate") await tool.handler(args, call);
      if (scenario === "mcp")
        dispatch({ type: "tool.execution_start", data: { ...call, mcpServerName: "other" } });
      if (scenario === "unknown")
        dispatch({ type: "external_tool.requested", data: { ...call, toolName: "bash" } });
      if (scenario === "mismatch")
        dispatch({ type: "external_tool.requested", data: { ...call, arguments: { text: "different" } } });
      if (scenario === "extra")
        dispatch({ type: "assistant.tool_call_delta", data: { toolCallId: "call-2" } });
    }
    return undefined;
  });
  input.tools = [operation];
  for (scenario of ["arguments", "nested", "unhandled", "duplicate", "mcp", "unknown", "mismatch", "extra"])
    await assert.rejects(providers.generate(app, input), { code: "unsupported" }, scenario);
});

test("a consumed search is validated as history but not offered again alongside other Copilot tools", async (t) => {
  const { app, input, sessions, history } = fixture(t);
  const search = {
    ...operation,
    name: "search.brave",
    inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
  };
  input.tools = [operation];
  const past = { id: "lookup", name: search.name, input: { query: "forecast" } };
  input.messages.push(
    { role: "assistant", content: "", calls: [past] },
    { role: "tool", callId: past.id, content: "Sunny" },
  );
  await assert.rejects(providers.generate(app, input), { code: "invalid" });
  input.historyTools = [search];
  const reply = await providers.generate(app, input);
  assert.equal(reply.text, "Sent");
  assert.match(JSON.stringify(history), /forecast.*Sunny/);
  const registered = sessions[0].tools?.definitions;
  assert.equal(registered?.length, 1);
  assert.equal(registered?.[0].parameters, operation.inputSchema);
  assert.doesNotMatch(JSON.stringify(sessions[0].tools), /search_brave/);
});

test("orphaned or missing tool results cannot be imported as conversation history", async (t) => {
  const { app, input, lookups } = fixture(t);
  input.tools = [operation];
  input.messages.push({
    role: "assistant",
    content: "",
    calls: [{ id: "call-1", name: operation.name, input: args }],
  });
  input.messages.push({ role: "tool", callId: "wrong", content: "{}" });
  await assert.rejects(providers.generate(app, input), { code: "invalid" });
  input.messages.pop();
  input.messages.push({ role: "user", content: "continue" });
  await assert.rejects(providers.generate(app, input), { code: "invalid" });
  assert.deepEqual(lookups, []);
});

test("Copilot rejects tool activity and redacts SDK errors, including a reported final answer after failure", async (t) => {
  const { app, input, events, stopped } = fixture(t);
  events.push({ type: "tool.execution_start", data: { name: "shell" } });
  await assert.rejects(providers.generate(app, input), { code: "unsupported" });
  events[0] = {
    type: "session.error",
    data: { errorType: "rate_limit", retryAfterSeconds: 45, message: "ghu_synthetic" },
  };
  await assert.rejects(providers.generate(app, input), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error instanceof ModelFailure, false);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfter, 45);
    assert.doesNotMatch(error.message, /ghu_/);
    return true;
  });
  assert.equal(stopped.mock.callCount(), 2);
});

test("Copilot retains usage on provider and post-processing failures without leaking SDK messages", async (t) => {
  const { app, input, events } = fixture(t);
  const data = {
    model: model.id,
    inputTokens: 33,
    outputTokens: 9,
    cacheReadTokens: 3,
    cost: 2,
    aiCreditsStatus: "complete",
    copilotUsage: { totalNanoAiu: 500_000_000 },
  };
  events.push(
    { type: "assistant.usage", data },
    {
      type: "session.error",
      data: { errorType: "rate_limit", retryAfterSeconds: 12, message: "ghu_synthetic" },
    },
  );
  for (const code of ["rate_limited", "unsupported"]) {
    await assert.rejects(providers.generate(app, input), (error) => {
      assert.ok(error instanceof ModelFailure);
      assert.equal(error.code, code);
      if (code === "rate_limited") assert.equal(error.retryAfter, 12);
      assert.doesNotMatch(error.message + JSON.stringify(error), /ghu_|private/);
      assert.partialDeepStrictEqual(error.usage, {
        providerId: input.connection.id,
        model: model.id,
        inputTokens: 33,
        outputTokens: 9,
        cachedTokens: 3,
        toolCalls: 0,
        limits: { aiCredits: 0.5, premiumRequests: 2 },
      });
      return true;
    });
    events.splice(0, events.length, { type: "assistant.usage", data: { ...data, finishReason: "length" } });
  }
});

test("cancelling a turn stops the owned runtime and queued deltas", async (t) => {
  const { app, input, events, controller, stopped } = fixture(t);
  events.push(
    ...["a", "b"].map((deltaContent) => ({ type: "assistant.message_delta", data: { deltaContent } })),
  );
  const seen: string[] = [];
  input.delta = async (part) => {
    seen.push(part);
    controller.abort();
  };
  await assert.rejects(providers.generate(app, input), { name: "AbortError" });
  assert.deepEqual(seen, ["a"]);
  assert.equal(stopped.mock.callCount(), 1);
});

test("empty SDK clients omit host credentials, reject unapproved proxy targets and isolate session journals", async () => {
  const files = sessionFiles();
  const options = clientOptions("Iv1.test", "/workspace", files);
  assert.equal(options.mode, "empty");
  assert.equal(options.github?.useLoggedInUser, false);
  assert.equal(options.runtime?.kind, "spawned-stdio");
  assert.deepEqual(Object.keys(options.runtime.env ?? {}).sort(), [
    "COPILOT_TELEMETRY_DISABLED",
    "HOME",
    "TMPDIR",
  ]);
  const route = options.network?.resolveProxy;
  assert.ok(route);
  const signal = new AbortController().signal;
  assert.equal(await route({ url: "https://api.githubcopilot.com" }, signal), "DIRECT");
  await assert.rejects(route({ url: "https://githubcopilot.com.example" }, signal), { code: "forbidden" });
  await files.writeFile("/workspace/state/events", "private");
  await files.rename("/workspace/state", "/workspace/current");
  assert.equal(await files.readFile("/workspace/current/events"), "private");
  await assert.rejects(sessionFiles().readFile("/workspace/current/events"), { code: "ENOENT" });
});
