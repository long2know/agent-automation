import { z } from "zod";
import {
  type Activity,
  type Agent,
  type AgentInput,
  type ApiError,
  type Approval,
  type Audit,
  type Automation,
  type AutomationInput,
  type AzureCredit,
  type ChatResponse,
  type Connection,
  type ConnectionInput,
  type ConnectionKind,
  type Conversation,
  type Dashboard,
  type DeviceCode,
  type DeviceStatus,
  type Execution,
  type ExecutionDetail,
  type ExecutionEvent,
  type ExecutionStatus,
  type Fields,
  type ManagedUser,
  type Manifest,
  type Memory,
  type MemoryInput,
  type Message,
  type MigrationResult,
  type ModelInfo,
  type ModelRef,
  modelRef,
  type Notification,
  type Page,
  type Platform,
  type Reasoning,
  type SchedulePreview,
  type SearchHit,
  type Session,
  type Settings,
  type Skill,
  type SkillInput,
  type SyncRecord,
  settingsSchema,
  type ToolDefinition,
  type Trigger,
  type User,
  type WebSearch,
} from "../shared/index.js";

export type PageParams = { q?: string; offset?: number; limit?: number };
type Params = Record<string, string | number | undefined>;
type RequestOptions = {
  timeoutMs?: number;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  version?: number;
  params?: Params;
  body?: unknown;
  signal?: AbortSignal;
};

export class ApiFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiFailure";
  }
}

const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string(), requestId: z.string() }),
}) satisfies z.ZodType<ApiError>;

const sessionSchema = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    admin: z.boolean(),
    enabled: z.boolean(),
    settings: settingsSchema,
  }),
  copilotEnabled: z.boolean(),
  stravaEnabled: z.boolean(),
  stravaWebEnabled: z.boolean().default(false),
  stravaWebTestTimeoutSeconds: z.int().min(30).max(600).default(150),
  logoutUrl: z.url().optional(),
  canViewAzureCredit: z.boolean().optional(),
  azureDefault: modelRef.optional(),
}) satisfies z.ZodType<Session>;

export const basePath =
  typeof document === "undefined"
    ? ""
    : (document.querySelector("base")?.getAttribute("href") ?? "/").replace(/\/$/, "");

function url(path: string, params?: Params) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params ?? {})) {
    if (value !== undefined) query.set(name, String(value));
  }
  return `${basePath}/api/${path}${query.size ? `?${query}` : ""}`;
}

function item(resource: string, id: string) {
  if (!id || id === "." || id === "..") throw new ApiFailure("Invalid resource ID.", 400, "invalid");
  return `${resource}/${encodeURIComponent(id)}`;
}

function invalidResponse(status: number) {
  return new ApiFailure(
    "The service returned an unexpected response. Check your sign-in and try again.",
    status,
    "invalid_response",
  );
}

async function request<T>(
  path: string,
  { method = "GET", signal, params, body, version, timeoutMs }: RequestOptions = {},
) {
  const multipart = body instanceof FormData;
  const timeout = AbortSignal.timeout(timeoutMs ?? (multipart ? 120_000 : 30_000));
  const headers = new Headers({ Accept: "application/json" });
  if (method !== "GET") headers.set("X-Agent-Automation", "1");
  if (version !== undefined) headers.set("If-Match", `"${version}"`);
  if (body !== undefined && !multipart) headers.set("Content-Type", "application/json");

  let response: Response;
  let text: string;
  try {
    response = await fetch(url(path, params), {
      method,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers,
      body: body instanceof FormData ? body : JSON.stringify(body),
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) throw new ApiFailure("The request timed out.", 408, "timeout");
    throw new ApiFailure("Cannot reach Agent Automation. Check your connection and sign-in.", 0, "network");
  }

  if (response.status === 204) return undefined as T;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw invalidResponse(response.status);
  }
  if (!response.ok) {
    const parsed = errorSchema.safeParse(data);
    if (!parsed.success) throw invalidResponse(response.status);
    const { message, code, requestId } = parsed.data.error;
    throw new ApiFailure(message, response.status, code, requestId);
  }
  // Read models are shared TypeScript contracts. Validate polymorphic envelopes at their boundaries.
  if (typeof data !== "object" || data === null) throw invalidResponse(response.status);
  return data as T;
}

const get = <T>(path: string, signal?: AbortSignal, params?: Params) => request<T>(path, { signal, params });
const post = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: "POST", body, signal });
const put = <T>(path: string, body: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: "PUT", body, signal });
const remove = (path: string, signal?: AbortSignal) => request<void>(path, { method: "DELETE", signal });

async function page<T>(path: string, params?: Params, signal?: AbortSignal) {
  const result = await get<Page<T>>(path, signal, params);
  if (!Array.isArray(result.items) || !Number.isSafeInteger(result.total) || result.total < 0) {
    throw invalidResponse(200);
  }
  return result;
}

export async function allPages<T>(
  list: (params: PageParams, signal: AbortSignal) => Promise<Page<T>>,
  signal: AbortSignal,
): Promise<T[]> {
  const all: T[] = [];
  while (true) {
    signal.throwIfAborted();
    const { items, total } = await list({ limit: 200, offset: all.length }, signal);
    all.push(...items);
    if (!items.length || all.length >= total) return all;
  }
}

function resources<T, Input, Filter extends Params = PageParams>(path: string) {
  return {
    list: (params?: PageParams & Filter, signal?: AbortSignal) => page<T>(path, params, signal),
    get: (id: string, signal?: AbortSignal) => get<T>(item(path, id), signal),
    create: (input: Input, signal?: AbortSignal) => post<T>(path, input, signal),
    update: (id: string, input: Input, signal?: AbortSignal) => put<T>(item(path, id), input, signal),
    remove: (id: string, signal?: AbortSignal) => remove(item(path, id), signal),
  };
}

function versioned<T, Input>(path: string) {
  return {
    ...resources<T, Input>(path),
    update: (id: string, input: Input, version: number, signal?: AbortSignal) =>
      request<T>(item(path, id), { method: "PUT", body: input, version, signal }),
    versions: (id: string, params?: PageParams, signal?: AbortSignal) =>
      page<T>(`${item(path, id)}/versions`, params, signal),
  };
}

const eventSchema = z.object({
  id: z.string(),
  executionId: z.string(),
  type: z.string(),
  message: z.string(),
  createdAt: z.string(),
  data: z.unknown().optional(),
}) satisfies z.ZodType<ExecutionEvent>;

type StreamOptions = {
  onEvent: (event: ExecutionEvent) => void;
  onEnd: () => void;
  onError: (error: ApiFailure) => void;
  after?: string;
  signal?: AbortSignal;
};

function stream(id: string, { after, signal, onEvent, onEnd, onError }: StreamOptions) {
  signal?.throwIfAborted();
  const source = new EventSource(url(`${item("executions", id)}/stream`, { after }));
  function close() {
    source.close();
    signal?.removeEventListener("abort", close);
  }
  signal?.addEventListener("abort", close, { once: true });
  source.onmessage = (message) => {
    let event: ExecutionEvent;
    try {
      event = eventSchema.parse(JSON.parse(message.data));
      if (event.executionId !== id) throw invalidResponse(200);
    } catch {
      close();
      onError(invalidResponse(200));
      return;
    }
    onEvent(event);
  };
  source.addEventListener("end", () => {
    close();
    onEnd();
  });
  source.onerror = () => {
    close();
    onError(new ApiFailure("Live updates interrupted. Reconnect to resume.", 0, "stream_interrupted"));
  };
  return close;
}

type ChatInput = {
  agentId: string;
  prompt: string;
  conversationId?: string;
  model?: ModelRef | null;
  reasoning?: Reasoning | null;
  webSearch?: WebSearch;
};
type ToolInput = { name: string; input: Fields; connectionId?: string; dryRun?: boolean };
type ExecutionFilters = { automationId?: string; conversationId?: string; status?: ExecutionStatus };
type ApprovalFilters = { status?: Approval["status"]; executionId?: string };

export const api = {
  async session(signal?: AbortSignal): Promise<Session> {
    const result = sessionSchema.safeParse(await get<unknown>("session", signal));
    if (!result.success) throw invalidResponse(200);
    return result.data;
  },
  updateSettings: (settings: Settings, signal?: AbortSignal) => put<User>("settings", settings, signal),
  dashboard: (signal?: AbortSignal) => get<Dashboard>("dashboard", signal),
  azureCredit: (signal?: AbortSignal) => get<AzureCredit>("azure/credit", signal),
  search: (q: string, signal?: AbortSignal) => get<SearchHit[]>("search", signal, { q }),
  admin: {
    users: (params?: PageParams, signal?: AbortSignal) => page<ManagedUser>("admin/users", params, signal),
    setEnabled: (id: string, enabled: boolean, signal?: AbortSignal) =>
      put<ManagedUser>(item("admin/users", id), { enabled }, signal),
    settings: (signal?: AbortSignal) => get<Platform>("admin/settings", signal),
    saveSettings: (settings: Platform, signal?: AbortSignal) =>
      put<Platform>("admin/settings", settings, signal),
    audit: (params?: PageParams, signal?: AbortSignal) => page<Audit>("admin/audit", params, signal),
  },
  agents: versioned<Agent, AgentInput>("agents"),
  skills: versioned<Skill, SkillInput>("skills"),
  memory: resources<Memory, MemoryInput>("memory"),
  connections: {
    ...resources<Connection, ConnectionInput, { kind?: ConnectionKind }>("connections"),
    test: (id: string, signal?: AbortSignal, serverTimeoutSeconds?: number) =>
      request<Connection>(`${item("connections", id)}/test`, {
        method: "POST",
        signal,
        timeoutMs: serverTimeoutSeconds === undefined ? undefined : (serverTimeoutSeconds + 10) * 1000,
      }),
    disconnect: (id: string, signal?: AbortSignal) =>
      post<Connection>(`${item("connections", id)}/disconnect`, undefined, signal),
    models: (id: string, signal?: AbortSignal) =>
      get<ModelInfo[]>(`${item("connections", id)}/models`, signal),
    device: (id: string, signal?: AbortSignal) =>
      post<DeviceCode>(`${item("connections", id)}/device`, undefined, signal),
    poll: (id: string, signal?: AbortSignal) =>
      post<DeviceStatus>(`${item("connections", id)}/poll`, undefined, signal),
    tools: (id: string, signal?: AbortSignal) =>
      get<ToolDefinition[]>(`${item("connections", id)}/tools`, signal),
    authorize: (id: string, signal?: AbortSignal) =>
      post<{ url: string }>(`${item("connections", id)}/authorize`, undefined, signal),
  },
  connectors: (signal?: AbortSignal) => get<Manifest[]>("connectors", signal),
  tools: (signal?: AbortSignal) => get<ToolDefinition[]>("tools", signal),
  nativeTools: (signal?: AbortSignal) => get<ToolDefinition[]>("tools", signal, { scope: "native" }),
  runTool: (input: ToolInput, signal?: AbortSignal) => post<Execution>("tools/run", input, signal),
  previewSchedule: (trigger: Trigger, signal?: AbortSignal) =>
    post<SchedulePreview>("schedules/preview", trigger, signal),
  automations: {
    ...resources<Automation, AutomationInput, { scope?: "workflows" }>("automations"),
    pause: (id: string, signal?: AbortSignal) =>
      post<Automation>(`${item("automations", id)}/pause`, undefined, signal),
    run: (id: string, dryRun = false, signal?: AbortSignal) =>
      post<Execution>(`${item("automations", id)}/run`, { dryRun }, signal),
    webhook: (id: string, signal?: AbortSignal) =>
      post<Execution>(`${item("automations", id)}/webhook`, undefined, signal),
  },
  chat: (input: ChatInput, signal?: AbortSignal) => post<ChatResponse>("chat", input, signal),
  conversations: {
    list: (params?: PageParams, signal?: AbortSignal) => page<Conversation>("conversations", params, signal),
    messages: (id: string, params?: PageParams, signal?: AbortSignal) =>
      page<Message>(`${item("conversations", id)}/messages`, params, signal),
    remove: (id: string, signal?: AbortSignal) => remove(item("conversations", id), signal),
  },
  executions: {
    list: (params?: PageParams & ExecutionFilters, signal?: AbortSignal) =>
      page<Execution>("executions", params, signal),
    get: (id: string, signal?: AbortSignal) => get<ExecutionDetail>(item("executions", id), signal),
    cancel: (id: string, signal?: AbortSignal) =>
      post<void>(`${item("executions", id)}/cancel`, undefined, signal),
    events: (id: string, after?: string, signal?: AbortSignal) =>
      get<ExecutionEvent[]>(`${item("executions", id)}/events`, signal, { after }),
    stream,
  },
  approvals: {
    list: (params?: PageParams & ApprovalFilters, signal?: AbortSignal) =>
      page<Approval>("approvals", params, signal),
    decide: (id: string, approve: boolean, signal?: AbortSignal) =>
      post<Approval>(item("approvals", id), { approve }, signal),
  },
  notifications: {
    list: (params?: PageParams, signal?: AbortSignal) => page<Notification>("notifications", params, signal),
    read: (id: string, signal?: AbortSignal) =>
      post<void>(`${item("notifications", id)}/read`, undefined, signal),
  },
  fitness: {
    upload(sourceId: string, activity: Activity, file: File, signal?: AbortSignal) {
      const form = new FormData();
      form.append("sourceId", sourceId);
      form.append("activity", JSON.stringify(activity));
      form.append("file", file);
      return post<Activity>("fitness/files", form, signal);
    },
    migrate(sourceId: string, destinationId: string, dryRun: boolean, file: File, signal?: AbortSignal) {
      const form = new FormData();
      form.append("sourceId", sourceId);
      form.append("destinationId", destinationId);
      form.append("dryRun", String(dryRun));
      form.append("file", file);
      return post<MigrationResult>("fitness/migrate", form, signal);
    },
    records: (params?: PageParams, signal?: AbortSignal) =>
      page<SyncRecord>("fitness/records", params, signal),
    reconcile: (id: string, activityId: string, signal?: AbortSignal) =>
      post<SyncRecord>(`${item("fitness/records", id)}/reconcile`, { activityId }, signal),
  },
};
