import { z } from "zod";
import {
  description,
  type Fields,
  fields,
  id,
  modelRef,
  name,
  type Resource,
  reasoning,
  timezone,
  type Usage,
  webSearch,
} from "./domain.js";

export const triggerSchema = z.strictObject({
  type: z.enum(["manual", "cron", "once", "completion", "webhook", "heartbeat", "condition"]),
  cron: z.string().trim().min(1).max(120).optional(),
  at: z.iso.datetime({ offset: true }).optional(),
  timezone: timezone.default("America/Los_Angeles"),
  missed: z.enum(["skip", "once", "catchup"]).default("once"),
  afterId: id.optional(),
});
export type Trigger = z.infer<typeof triggerSchema>;
export const notificationSchema = z.strictObject({
  policy: z
    .enum(["always", "success", "failure", "state", "changed", "actionable", "summary", "never"])
    .default("actionable"),
  channelId: id.optional(),
  template: z.string().max(4000).optional(),
});
export type NotificationPolicy = z.infer<typeof notificationSchema>;
export const conditionSchema = z.strictObject({
  path: z.string().regex(/^[a-zA-Z][\w.-]{0,199}$/),
  operator: z.enum(["eq", "ne", "lt", "lte", "gt", "gte", "exists", "changed"]),
  value: z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]).optional(),
});
export type Condition = z.infer<typeof conditionSchema>;
const common = {
  id: z.string().regex(/^[a-zA-Z][\w-]{0,47}$/),
  when: conditionSchema.optional(),
};
export const promptFields = {
  agentId: id,
  prompt: z.string().trim().min(1).max(64000),
  model: modelRef.optional(),
  reasoning: reasoning.optional(),
  webSearch: webSearch.optional(),
  session: z.enum(["fresh", "job", "agent", "conversation"]).default("fresh"),
  conversationId: id.optional(),
};
export const stepSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...common,
    kind: z.literal("tool"),
    tool: name,
    connectionId: id.optional(),
    input: fields.default({}),
    approval: z.boolean().default(false),
  }),
  z.strictObject({ ...common, kind: z.literal("agent"), ...promptFields }),
  z.strictObject({ ...common, kind: z.literal("health"), connectionId: id }),
  z.strictObject({ ...common, kind: z.literal("condition"), condition: conditionSchema }),
  z.strictObject({ ...common, kind: z.literal("transform"), value: fields }),
  z.strictObject({ ...common, kind: z.literal("approval"), message: z.string().trim().min(1).max(2000) }),
  z.strictObject({
    ...common,
    kind: z.literal("notify"),
    message: z.string().trim().min(1).max(16000),
    channelId: id.optional(),
  }),
  z.strictObject({ ...common, kind: z.literal("wait"), seconds: z.int().min(1).max(604800) }),
  z.strictObject({ ...common, kind: z.literal("stop") }),
]);
export type Step = z.infer<typeof stepSchema>;
export type AgentStep = Extract<Step, { kind: "agent" }>;

export function isModelStep(step: { kind: Step["kind"]; tool?: string }): boolean {
  return step.kind === "agent" || (step.kind === "tool" && step.tool === "search.azure");
}

export const automationSchema = z.strictObject({
  name,
  description,
  type: z.enum(["sync", "agent", "workflow", "notification", "health", "import", "tool"]),
  enabled: z.boolean().default(true),
  trigger: triggerSchema.prefault({ type: "manual" }),
  steps: z
    .array(stepSchema)
    .min(1)
    .max(50)
    .refine((steps) => new Set(steps.map((s) => s.id)).size === steps.length, "Use unique step identifiers"),
  priority: z.int().min(-10).max(10).default(0),
  retryLimit: z.int().min(0).max(10).default(2),
  timeoutSeconds: z.int().min(5).max(86400).default(900),
  approvalSeconds: z.int().min(60).max(604800).default(86400),
  maxTokens: z.int().min(256).max(10_000_000).default(64000),
  notification: notificationSchema.prefault({}),
});
export type AutomationInput = z.infer<typeof automationSchema>;
export interface Automation extends Resource, AutomationInput {
  nextRun: string | null;
  lastRun: string | null;
  lastStatus: ExecutionStatus | null;
  lastDurationMs: number | null;
}
export interface SchedulePreview {
  description: string;
  times: string[];
}
export const executionStatus = z.enum([
  "queued",
  "running",
  "waiting",
  "approval",
  "succeeded",
  "failed",
  "cancelled",
]);
export type ExecutionStatus = z.infer<typeof executionStatus>;
export const originSchema = z.enum(["manual", "schedule", "webhook", "completion", "chat", "tool"]);
export type Origin = z.infer<typeof originSchema>;
export interface Execution extends Resource {
  automationId: string | null;
  name: string;
  status: ExecutionStatus;
  source: Origin;
  dryRun: boolean;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  result: unknown;
  conversationId: string | null;
}
export interface ExecutionDetail extends Execution {
  steps: ExecutionStep[];
  usage: (Usage & { id: string })[];
}
export interface ExecutionStep {
  key: string;
  status: string;
  input: unknown;
  output: unknown;
  error: string | null;
  durationMs: number | null;
}
export interface ExecutionEvent {
  id: string;
  executionId: string;
  type: string;
  message: string;
  data?: unknown;
  createdAt: string;
}
export interface Approval {
  id: string;
  executionId: string;
  action: string;
  details: Fields;
  status: "pending" | "approved" | "rejected" | "expired";
  expiresAt: string;
  createdAt: string;
}
export interface Notification {
  id: string;
  executionId: string | null;
  message: string;
  read: boolean;
  createdAt: string;
  channelId: string | null;
  status: "pending" | "sent" | "failed";
  attempts: number;
  error: string | null;
}
