import { z } from "zod";

export const id = z.uuid().toLowerCase();
export const name = z.string().trim().min(1).max(120);
export const description = z.string().max(2000).default("");
export const fields = z.record(z.string().min(1).max(120), z.unknown());
export type Fields = z.infer<typeof fields>;
export const timezone = z
  .string()
  .max(100)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, "Use an IANA time zone");
export const modelRef = z.strictObject({ providerId: id, model: name });
export type ModelRef = z.infer<typeof modelRef>;
export const reasoning = z.enum(["minimal", "low", "medium", "high", "xhigh"]);
export type Reasoning = z.infer<typeof reasoning>;
export const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const settingsSchema = z.strictObject({
  theme: z.enum(["system", "light", "dark"]).default("system"),
  timezone: timezone.default("America/Los_Angeles"),
  model: modelRef.optional(),
  tokenLimit: z.int().min(256).max(10_000_000).default(64000),
  quietHours: z.strictObject({ start: clock, end: clock }).optional(),
});
export type Settings = z.infer<typeof settingsSchema>;
export interface User {
  id: string;
  name: string;
  admin: boolean;
  enabled: boolean;
  settings: Settings;
}
export type ManagedUser = Omit<User, "settings">;
export const platformSchema = z.strictObject({
  concurrency: z.int().min(1).max(16).default(2),
  executionDays: z.int().min(1).max(3650).default(90),
  conversationDays: z.int().min(1).max(3650).default(90),
  artifactDays: z.int().min(1).max(3650).default(30),
  model: modelRef.optional(),
});
export type Platform = z.infer<typeof platformSchema>;
export interface Resource {
  id: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}
export interface Page<T> {
  items: T[];
  total: number;
}
export const pageSchema = z.object({
  offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().trim().max(120).default(""),
});
export const providerKinds = ["azure", "copilot", "ollama"] as const;
export type ProviderKind = (typeof providerKinds)[number];
export const connectionKind = z.enum([...providerKinds, "mcp", "strava", "endurain", "webhook"]);
export type ConnectionKind = z.infer<typeof connectionKind>;
export function isProvider(kind: ConnectionKind): kind is ProviderKind {
  return providerKinds.some((provider) => provider === kind);
}
export const azureApiMode = z.enum(["auto", "responses", "chat-completions", "chat-only"]);
export type AzureApiMode = z.infer<typeof azureApiMode>;
export const webSearch = z.enum(["off", "brave", "searxng", "azure"]);
export type WebSearch = z.infer<typeof webSearch>;
export interface WebSearchResult {
  provider: Exclude<WebSearch, "off">;
  query: string;
  results: { title: string; url: string; snippet: string }[];
  summary?: string;
  requests?: number;
}
export interface AzureCredit {
  monthlyUsd: number;
  usedUsd: number;
  remainingUsd: number;
  checkedAt: string;
}
export const azureModelSchema = z.strictObject({
  id: name,
  tools: z.boolean().default(true),
  structured: z.boolean().default(false),
  reasoning: z.array(reasoning).default([]),
  maxTokens: z.int().positive().optional(),
  inputCostPerMillion: z.number().nonnegative().optional(),
  outputCostPerMillion: z.number().nonnegative().optional(),
});
export interface ModelInfo {
  id: string;
  name?: string;
  tools: boolean;
  structured: boolean;
  reasoning: Reasoning[];
  maxTokens?: number;
  contextLength?: number;
  multiplier?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
}
export const connectionConfig = z.strictObject({
  endpoint: z.url().max(2048).optional(),
  auth: z.enum(["key", "entra", "device", "oauth", "bearer", "none", "export", "web"]).optional(),
  apiMode: azureApiMode.optional(),
  apiVersion: z
    .string()
    .regex(/^[a-z0-9.-]{1,50}$/i)
    .optional(),
  deployments: z.array(azureModelSchema).max(100).optional(),
  defaultModel: name.optional(),
  memoryModel: name.optional(),
  contextLength: z.int().positive().max(2_147_483_647).optional(),
  enabledTools: z.array(name).max(200).optional(),
  accountId: name.optional(),
});
export type ConnectionConfig = z.infer<typeof connectionConfig>;
export const credentialsSchema = z.record(z.string().regex(/^[a-zA-Z]\w{0,63}$/), z.string().max(16384));
export type Credentials = z.infer<typeof credentialsSchema>;
export const connectionSchema = z.strictObject({
  kind: connectionKind,
  name,
  config: connectionConfig,
  visibility: z.enum(["private", "shared", "system"]).default("private"),
  grants: z.array(id).max(500).default([]),
  credentials: credentialsSchema.optional(),
});
export type ConnectionInput = z.infer<typeof connectionSchema>;
export interface Connection extends Resource, Omit<ConnectionInput, "credentials"> {
  managed?: boolean;
  status: "unverified" | "connected" | "authorization" | "error" | "disconnecting" | "disconnected";
  lastSuccess: string | null;
}
export interface DeviceCode {
  verificationUri: string;
  userCode: string;
  interval: number;
  expiresAt: string;
}
export interface DeviceStatus {
  status: "pending" | "authorized";
  interval?: number;
}
export const effect = z.enum(["read", "create", "update", "delete", "communicate", "admin"]);
export type Effect = z.infer<typeof effect>;
export interface ToolDefinition {
  name: string;
  description: string;
  effect: Effect;
  inputSchema: Fields;
  outputSchema: Fields;
  connectionKind?: ConnectionKind;
  connectionId?: string;
  supportedModels?: string[];
  agentAllowed?: boolean;
  /** A positive count preserves structured output for downstream steps but fails the overall run. */
  failureCountField?: string;
  resumable?: boolean;
  supportsPreview?: boolean;
  notifyOnCompletion?: boolean;
}
export interface Manifest {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
  authentication: string[];
  capabilities: string[];
  configurationSchema: Fields;
  rateLimit: string;
  tools: ToolDefinition[];
}
export const grantSchema = z.strictObject({
  name,
  connectionId: id.optional(),
  mode: z.enum(["deny", "ask", "read", "allow"]),
  constraints: fields.optional(),
});
export type ToolGrant = z.infer<typeof grantSchema>;
const definition = {
  name,
  description,
  enabled: z.boolean().default(true),
  instructions: z.string().trim().min(1).max(32000),
};
export const skillSchema = z.strictObject({
  ...definition,
  connectors: z.array(name).max(100).default([]),
  tools: z.array(name).max(100).default([]),
  parameters: fields.default({}),
  outputSchema: fields.optional(),
});
export type SkillInput = z.infer<typeof skillSchema>;
export interface Skill extends Resource, SkillInput {
  version: number;
}
export const agentSchema = z.strictObject({
  ...definition,
  icon: z.string().max(48).default("Bot"),
  model: modelRef.optional(),
  fallback: modelRef.optional(),
  reasoning: reasoning.optional(),
  tools: z.array(grantSchema).max(100).default([]),
  skillIds: z.array(id).max(50).default([]),
  delegates: z.array(id).max(20).default([]),
  memory: z.boolean().default(false),
  timeoutSeconds: z.int().min(5).max(86400).default(300),
  maxTurns: z.int().min(1).max(50).default(8),
  maxToolCalls: z.int().min(0).max(100).default(10),
  maxTokens: z.int().min(256).max(1_000_000).default(16000),
  outputSchema: fields.optional(),
});
export type AgentInput = z.infer<typeof agentSchema>;
export interface Agent extends Resource, AgentInput {
  version: number;
}
export const memorySchema = z.strictObject({
  text: z.string().trim().min(1).max(8000),
  agentId: id.optional(),
  automationId: id.optional(),
});
export type MemoryInput = z.infer<typeof memorySchema>;
export interface Memory extends Resource, MemoryInput {}
export interface Conversation extends Resource {
  agentId: string;
  title: string;
  model?: ModelRef | null;
  reasoning?: Reasoning | null;
}
export interface Message {
  id: string;
  conversationId: string;
  executionId: string | null;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}
export interface Usage {
  providerId: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cost?: number;
  limits?: Fields;
  toolCalls: number;
  durationMs: number;
}
