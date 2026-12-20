import { Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Fields, ToolDefinition } from "../../shared/index.js";
import type { App, ResolvedConnection } from "../core.js";
import { AppError, authorization, forbidden, invalid, unsupported } from "../errors.js";
import { endpoint, request } from "../network.js";
import { assertSafeData, validateSchema } from "./validation.js";

export function connectionSecrets(connection: ResolvedConnection): string[] {
  const secrets = Object.values(connection.credentials);
  // A resolved webhook or MCP endpoint can itself carry a private path.
  if (connection.config.endpoint && (connection.kind === "mcp" || connection.kind === "webhook")) {
    secrets.push(connection.config.endpoint);
    const path = URL.parse(connection.config.endpoint)?.pathname;
    if (path && path !== "/") secrets.push(path);
  }
  return secrets;
}

function service(app: App, connection: ResolvedConnection) {
  if (connection.status === "disconnecting" || connection.status === "disconnected") {
    throw authorization("Reconnect this service");
  }
  const { auth, endpoint: address } = connection.config;
  if (!address) throw invalid("Configure a service endpoint");
  if (auth && auth !== "none" && auth !== "bearer") throw unsupported("Use bearer or no authentication");
  const token = auth === "none" ? undefined : connection.credentials.token;
  if ((auth === "bearer" && !token) || (token && !/^[!-~]+$/.test(token))) {
    throw authorization("Provide a valid bearer token");
  }
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return { url: endpoint(app.config, address), headers };
}

async function checkResponse(response: Response) {
  if (response.ok) return;
  await response.body?.cancel();
  if (response.status === 401 || response.status === 403) {
    throw authorization("Check the connection's authorization");
  }
  const after = response.headers.get("retry-after");
  const seconds = after && !/^\d+$/.test(after) ? (Date.parse(after) - Date.now()) / 1000 : Number(after);
  const wait = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
  if (response.status === 429) throw new AppError(429, "rate_limited", "Service rate limit reached", wait);
  if (response.status === 408 || response.status >= 500) {
    throw new AppError(503, "unavailable", "Service temporarily unavailable", wait);
  }
  throw unsupported("The service rejected this request; check its endpoint and supported methods");
}

export async function testWebhook(
  app: App,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<void> {
  const { url, headers } = service(app, connection);
  const response = await request(url, { method: "HEAD", headers, signal });
  await checkResponse(response);
  await response.body?.cancel();
}

export interface RemoteTool {
  definition: ToolDefinition;
  execute(input: Fields): Promise<unknown>;
}

const contentSchema = {
  type: "object",
  properties: {
    content: { type: "array", items: { type: "string" } },
    structuredContent: { type: "object" },
  },
  required: ["content"],
  additionalProperties: false,
};

async function rpc<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  try {
    signal.throwIfAborted();
    return await operation();
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (
      signal.reason?.name === "TimeoutError" ||
      (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
    ) {
      throw new AppError(504, "timeout", "The MCP server timed out");
    }
    signal.throwIfAborted();
    // SDK errors can include remote messages or entire HTTP bodies.
    throw new AppError(502, "mcp_response", "The MCP server returned an invalid response");
  }
}

async function catalog(
  client: Client,
  connection: ResolvedConnection,
  signal: AbortSignal,
): Promise<RemoteTool[]> {
  if (!client.getServerCapabilities()?.tools) throw unsupported("This MCP server does not support tools");
  // Do not let the SDK cache and compile schemas supplied by the remote server.
  const { tools } = await rpc(signal, () => client.listTools(undefined, { signal, cacheMode: "bypass" }));
  if (tools.length > 200) throw unsupported("The MCP server advertises too many tools");
  const names = new Set<string>();
  const secrets = connectionSecrets(connection);
  return tools.map((tool) => {
    if (!/^[\w.-]{1,116}$/.test(tool.name) || names.has(tool.name)) {
      throw unsupported("The MCP server supplied an invalid or duplicate tool name");
    }
    names.add(tool.name);
    const definition: ToolDefinition = {
      name: `mcp.${tool.name}`,
      description: `Untrusted MCP description: ${tool.description ?? tool.name}`,
      connectionKind: "mcp",
      connectionId: connection.id,
      // Remote readOnlyHint and idempotentHint are claims, not authority.
      effect: "admin",
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? contentSchema,
    };
    // Check before truncating so a reflected credential cannot straddle the cutoff.
    assertSafeData(definition, secrets);
    definition.description = definition.description.slice(0, 1000).toWellFormed();
    validateSchema(definition.inputSchema);
    validateSchema(definition.outputSchema);
    return {
      definition,
      async execute(input) {
        const result = await rpc(signal, () =>
          client.callTool({ name: tool.name, arguments: input }, { signal }),
        );
        if (result.isError) throw unsupported("The MCP tool reported an error");
        if (tool.outputSchema) return result.structuredContent;
        const content = result.content.map((item) => {
          if (item.type !== "text") throw unsupported("Only text or structured MCP results are supported");
          return item.text;
        });
        return result.structuredContent === undefined
          ? { content }
          : { content, structuredContent: result.structuredContent };
      },
    };
  });
}

export async function withMcp<T>(
  app: App,
  connection: ResolvedConnection,
  cancel: AbortSignal,
  work: (tools: RemoteTool[]) => T | Promise<T>,
): Promise<T> {
  const { url, headers } = service(app, connection);
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(30_000)]);
  const client = new Client(
    { name: "agent-automation", version: "1.0.0" },
    { logger: {}, listMaxPages: 8, inputRequired: { autoFulfill: false } },
  );
  let remaining = 2 * 1024 * 1024;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers, redirect: "manual" },
    onInsufficientScope: "throw",
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
    async fetch(target, init) {
      if (new URL(target).href !== url.href) throw forbidden();
      const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
      const response = await request(url, { ...init, signal: combined });
      // Streamable HTTP permits 405 for the optional SSE stream and session deletion.
      if (init?.method === "POST" || response.status !== 405) await checkResponse(response);
      if (!response.body) return response;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            remaining -= chunk.byteLength;
            if (remaining < 0) throw unsupported("MCP response limit exceeded");
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
  try {
    await rpc(signal, () => client.connect(transport, { signal }));
    return await work(await catalog(client, connection, signal));
  } finally {
    if (transport.sessionId && !signal.aborted) {
      try {
        await transport.terminateSession();
      } catch {
        app.log.warn({ connectionId: connection.id }, "Could not close remote MCP session");
      }
    }
    await client.close();
  }
}
