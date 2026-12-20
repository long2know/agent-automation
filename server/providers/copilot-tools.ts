import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AssistantMessageEvent,
  CopilotSession,
  SessionEvent,
  Tool,
  ToolInvocation,
  ToolResultObject,
} from "@microsoft/copilot-sdk";
import { z } from "zod";
import type { Fields, ToolDefinition } from "../../shared/index.js";
import type { ModelCall, ModelRequest, NativeConnector } from "../core.js";
import { invalid, unsupported } from "../errors.js";
import { assertSafeData, matchesNativeSchema, matchesSchema, validateSchema } from "../tools/validation.js";
import { wireName } from "./common.js";

type History = Parameters<CopilotSession["rpc"]["history"]["importConversation"]>[0]["events"];
const argumentsSchema = z.record(z.string().min(1).max(120), z.json());
const callId = /^[\w.:-]{1,256}$/;
const alias = (name: string) => wireName(`propose_${name}`);
export const unexpectedTool = () => unsupported("Copilot requested an invalid or unapproved tool proposal");
const badHistory = () => invalid("Incomplete or inconsistent Copilot tool history");

function checkedInput(value: unknown, binding?: Binding) {
  assertSafeData(value);
  const result = argumentsSchema.safeParse(value);
  if (!result.success || Buffer.byteLength(JSON.stringify(result.data)) > 256 * 1024) throw unexpectedTool();
  if (binding && !binding.matches(binding.schema, result.data)) throw unexpectedTool();
  return result.data;
}

interface Binding {
  name: string;
  schema: Fields;
  matches: typeof matchesSchema;
}

/** History import is data only. A budget-exhausted final turn can have results but no offered tools. */
function conversation(messages: ModelRequest["messages"], bindings: Map<string, Binding>) {
  const turns = messages.filter((item) => item.role !== "system");
  const last = turns.at(-1);
  if (last?.role !== "user" && last?.role !== "tool") throw badHistory();
  const prompt = last.role === "user" ? turns.pop()?.content : undefined;
  const events: History = [];
  const ids = new Set<string>();
  const pending = new Map<string, string>();
  let hasPrompt = false;
  for (const item of turns) {
    if (item.role === "tool") {
      const turnId = pending.get(item.callId);
      if (!turnId) throw badHistory();
      pending.delete(item.callId);
      events.push({
        type: "tool.execution_complete",
        data: { turnId, toolCallId: item.callId, success: true, result: { content: item.content } },
      });
      continue;
    }
    if (pending.size) throw badHistory();
    if (item.role === "user") {
      hasPrompt = true;
      events.push({ type: "user.message", data: { content: item.content } });
    } else if (item.role === "assistant") {
      if (item.calls?.length && (!hasPrompt || item.calls.length > 128)) throw badHistory();
      const turnId = randomUUID();
      const toolRequests = item.calls?.map((call) => {
        if (
          typeof call.id !== "string" ||
          !callId.test(call.id) ||
          ids.has(call.id) ||
          !/^[\w.-]{1,160}$/.test(call.name)
        )
          throw badHistory();
        const name = alias(call.name);
        const binding = bindings.get(name);
        if (bindings.size && binding?.name !== call.name) throw badHistory();
        ids.add(call.id);
        pending.set(call.id, turnId);
        return { toolCallId: call.id, name, arguments: checkedInput(call.input, binding) };
      });
      events.push({
        type: "assistant.message",
        data: { messageId: randomUUID(), turnId, content: item.content, toolRequests },
      });
      for (const { toolCallId, name, arguments: args } of toolRequests ?? []) {
        events.push({
          type: "tool.execution_start",
          data: { turnId, toolCallId, toolName: name, arguments: args },
        });
      }
    }
  }
  if (pending.size) throw badHistory();
  return { events, ids, prompt };
}

/** Only the registered callback can produce a proposal. SDK events are consistency checks, not authority. */
export class Proposals {
  readonly definitions: Tool[] = [];
  readonly history: ReturnType<typeof conversation>;
  private readonly bindings = new Map<string, Binding>();
  private readonly observed = new Set<string>();
  private readonly signal: AbortSignal;
  private active?: { sessionId: string; fail: (error: Error) => void };
  private id?: string;
  private name?: string;
  private args?: unknown;
  private requestId?: string;
  private call?: ModelCall;
  private denied = false;

  constructor(request: ModelRequest, native: NativeConnector[] = []) {
    this.signal = request.signal;
    const trusted = new Set(native.flatMap(({ manifest }) => manifest.tools.map((tool) => tool.inputSchema)));
    const history = new Map<string, Binding>();
    for (const tool of [...request.tools, ...(request.historyTools ?? [])]) {
      const name = alias(tool.name);
      if (
        !/^[\w.-]{1,160}$/.test(tool.name) ||
        history.has(name) ||
        tool.agentAllowed === false ||
        tool.inputSchema.type !== "object" ||
        history.size >= 128
      )
        throw unexpectedTool();
      const local = trusted.has(tool.inputSchema);
      if (!local) validateSchema(tool.inputSchema);
      const binding: Binding = {
        name: tool.name,
        schema: tool.inputSchema,
        matches: local ? matchesNativeSchema : matchesSchema,
      };
      history.set(name, binding);
      if (!request.tools.includes(tool)) continue;
      this.bindings.set(name, binding);
      this.definitions.push(this.definition(name, tool));
    }
    this.history = conversation(request.messages, history);
  }

  private definition(name: string, tool: ToolDefinition): Tool {
    return {
      name,
      description: `Propose for application authorization: ${tool.description}`,
      parameters: tool.inputSchema,
      isTerminal: true,
      defer: "never",
      // Only the inert recorder runs without an SDK prompt; the app must still approve and execute.
      skipPermission: true,
      handler: (value, invocation) => this.record(name, value, invocation),
    };
  }

  begin(sessionId: string, fail: (error: Error) => void) {
    if (this.denied || (this.bindings.size && !sessionId)) throw unexpectedTool();
    this.active = { sessionId, fail };
  }

  private record(name: string, value: unknown, invocation: ToolInvocation): ToolResultObject {
    try {
      if (
        !this.active ||
        this.signal.aborted ||
        invocation.sessionId !== this.active.sessionId ||
        this.call ||
        this.denied ||
        invocation.agentId ||
        invocation.signal?.aborted ||
        invocation.toolName !== name ||
        (this.requestId && invocation.requestId !== this.requestId) ||
        !isDeepStrictEqual(value, invocation.arguments)
      )
        throw unexpectedTool();
      const binding = this.bindings.get(name);
      if (!binding) throw unexpectedTool();
      this.track(invocation.toolCallId, name, value);
      this.requestId ??= invocation.requestId;
      this.call = { id: invocation.toolCallId, name: binding.name, input: checkedInput(value, binding) };
      return { resultType: "success", textResultForLlm: "Proposal recorded. No action was executed." };
    } catch {
      this.denied = true;
      this.active?.fail(unexpectedTool());
      return { resultType: "denied", textResultForLlm: "Invalid proposal." };
    }
  }

  private track(id: string, name?: string, args?: unknown) {
    if (
      !this.bindings.size ||
      typeof id !== "string" ||
      !callId.test(id) ||
      this.history.ids.has(id) ||
      (this.id && this.id !== id) ||
      (name !== undefined && (!this.bindings.has(name) || (this.name && this.name !== name))) ||
      (args !== undefined && this.args !== undefined && !isDeepStrictEqual(this.args, args))
    )
      throw unexpectedTool();
    this.id = id;
    this.name ??= name;
    if (args !== undefined) this.args = args;
  }

  private once(type: string) {
    if (this.observed.has(type)) throw unexpectedTool();
    this.observed.add(type);
  }

  message(event: AssistantMessageEvent) {
    const requests = event.data.toolRequests;
    if (!requests?.length) {
      if (this.call && event.data.content.trim()) throw unexpectedTool();
      return;
    }
    const [request] = requests;
    if (
      event.agentId ||
      requests.length !== 1 ||
      !request.name ||
      request.caller ||
      (request.type && request.type !== "function") ||
      request.mcpServerName ||
      request.mcpToolName ||
      request.mcpServerDisplayName
    )
      throw unexpectedTool();
    this.track(request.toolCallId, request.name, request.arguments);
  }

  observe(event: SessionEvent) {
    switch (event.type) {
      case "assistant.message":
        if (event.data.toolRequests?.length) this.once(event.type);
        this.message(event);
        return;
      case "assistant.tool_call_delta":
        if (event.agentId || (event.data.toolType && event.data.toolType !== "function"))
          throw unexpectedTool();
        this.track(event.data.toolCallId, event.data.toolName);
        return;
      case "tool.execution_start":
        this.once(event.type);
        if (
          event.agentId ||
          !event.data.toolName ||
          event.data.programToolCallId ||
          event.data.shellToolInfo ||
          Object.keys(event.data).some((key) => key.startsWith("mcp"))
        )
          throw unexpectedTool();
        this.track(event.data.toolCallId, event.data.toolName, event.data.arguments);
        return;
      case "external_tool.requested":
        this.once(event.type);
        if (
          event.agentId ||
          !event.data.toolName ||
          event.data.providerId != null ||
          event.data.sessionId !== this.active?.sessionId ||
          !event.data.requestId ||
          (this.requestId && this.requestId !== event.data.requestId)
        )
          throw unexpectedTool();
        this.requestId = event.data.requestId;
        this.track(event.data.toolCallId, event.data.toolName, event.data.arguments);
        return;
      case "external_tool.completed":
        this.once(event.type);
        if (event.agentId || !this.requestId || event.data.requestId !== this.requestId)
          throw unexpectedTool();
        return;
      case "tool.execution_complete":
        this.once(event.type);
        if (
          event.agentId ||
          !event.data.success ||
          event.data.error ||
          event.data.isUserRequested ||
          event.data.shellExecution ||
          event.data.programToolCallId ||
          event.data.fileEdits?.length ||
          event.data.mcpMeta ||
          event.data.toolUsage ||
          !this.call ||
          event.data.toolCallId !== this.call.id
        )
          throw unexpectedTool();
        return;
      case "assistant.server_tool_progress":
      case "permission.requested":
      case "command.execute":
      case "subagent.started":
      case "tool.user_requested":
      case "tool.shell_output":
      case "tool.execution_progress":
        throw unexpectedTool();
    }
  }

  finish(): ModelCall[] {
    this.active = undefined;
    if (
      this.denied ||
      (this.id && !this.call) ||
      this.observed.has("tool.execution_start") !== this.observed.has("tool.execution_complete")
    )
      throw unexpectedTool();
    return this.call ? [this.call] : [];
  }
}
