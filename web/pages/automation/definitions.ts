import { z } from "zod";
import {
  type Automation,
  type AutomationInput,
  automationSchema,
  type Fields,
  id,
  type Settings,
  type Step,
  syncSchema,
} from "../../../shared/index.js";

export const scheduleHandoff = z.strictObject({ ownerId: id, sourceId: id, input: syncSchema });

export const typeLabels = {
  sync: "Synchronization",
  agent: "Agent prompt",
  workflow: "Workflow",
  notification: "Notification",
  health: "Health check",
  import: "Historical import",
  tool: "Connector operation",
} satisfies Record<Automation["type"], string>;

export const stepLabels = {
  tool: "Connector operation",
  sync: "Synchronize data",
  agent: "Invoke agent",
  health: "Check connection",
  condition: "Evaluate condition",
  transform: "Transform data",
  approval: "Request approval",
  notify: "Send notification",
  wait: "Wait",
  stop: "Stop workflow",
} satisfies Record<Step["kind"] | "sync", string>;

export const starters = automationSchema.shape.type.or(z.enum(["monitor", "review"]));
export type Starter = z.infer<typeof starters>;
export type StepKind = keyof typeof stepLabels;
export const syncTool = "fitness.syncActivities";
export const previewTool = "fitness.previewSync";
export const isSync = (tool: string) => tool === syncTool || tool === previewTool;

// Keep incomplete JSON in the form, including while switching steps, until validation succeeds.
export type ToolDraft = Omit<Extract<Step, { kind: "tool" }>, "input"> & { input: string };
export type DraftStep =
  | Exclude<Step, { kind: "tool" | "transform" }>
  | ToolDraft
  | (Omit<Extract<Step, { kind: "transform" }>, "value"> & { value: string });
export type Draft = Omit<AutomationInput, "steps"> & { steps: DraftStep[] };
export type StepProps<T extends DraftStep> = {
  step: T;
  change: (patch: Partial<T>) => void;
  variables: string[];
  error: (field: string) => string | undefined;
};

export function isRecord(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readFields(json: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export const jsonText = (value: Fields) => JSON.stringify(value, null, 2);

export function asDraft(input: AutomationInput): Draft {
  const steps = input.steps.map((step) => {
    if (step.kind === "tool") return { ...step, input: jsonText(step.input) };
    if (step.kind === "transform") return { ...step, value: jsonText(step.value) };
    return step;
  });
  return { ...input, steps };
}

// Whitelist only writable fields when duplicating, toggling or exporting a read model.
const writable = z.object(automationSchema.shape);
export function configuration(job: Automation): AutomationInput {
  return writable.parse(job);
}

export function newStep(kind: StepKind, previous: DraftStep[], params?: URLSearchParams): DraftStep {
  let key: string = kind;
  for (let n = 2; previous.some((step) => step.id === key); n++) key = `${kind}${n}`;
  const reference = (name: string) => id.safeParse(params?.get(name)).data ?? "";
  switch (kind) {
    case "sync":
      return {
        id: key,
        kind: "tool",
        tool: syncTool,
        connectionId: reference("sourceId"),
        input: jsonText({ destinationId: reference("destinationId"), count: 20 }),
        approval: false,
      };
    case "tool":
      return { id: key, kind, tool: "", input: "{}", approval: false };
    case "agent":
      return { id: key, kind, agentId: reference("agentId"), session: "fresh", prompt: "" };
    case "health":
      return { id: key, kind, connectionId: "" };
    case "condition":
      return { id: key, kind, condition: { path: previous.at(-1)?.id ?? "", operator: "exists" } };
    case "transform":
      return { id: key, kind, value: "{}" };
    case "approval":
    case "notify":
      return { id: key, kind, message: "" };
    case "wait":
      return { id: key, kind, seconds: 60 };
    case "stop":
      return { id: key, kind };
  }
}

export function newDraft(starter: Starter, settings: Settings, params: URLSearchParams): Draft {
  const type = starter === "monitor" || starter === "review" ? "workflow" : starter;
  const draft: Draft = {
    name: "",
    description: "",
    type,
    enabled: true,
    trigger: { type: "manual", timezone: settings.timezone, missed: "once" },
    steps: [],
    priority: 0,
    retryLimit: 2,
    timeoutSeconds: 900,
    approvalSeconds: 86400,
    maxTokens: settings.tokenLimit,
    notification: { policy: "actionable" },
  };
  switch (starter) {
    case "workflow":
      break;
    case "sync":
    case "review":
      draft.trigger = { ...draft.trigger, type: "cron", cron: "0 23 * * *" };
      draft.steps.push(newStep("sync", [], params));
      if (starter === "review") {
        draft.name = "Nightly fitness review";
        draft.steps.push(
          {
            kind: "agent",
            id: "review",
            agentId: "",
            session: "fresh",
            when: { path: "sync.syncedCount", operator: "gt", value: 0 },
            prompt:
              "Summarize the completed activities below. Include each title and Strava ID.\n{{sync.activities}}",
          },
          {
            kind: "notify",
            id: "notify",
            when: { path: "review", operator: "exists" },
            message: "{{review}}",
          },
        );
      }
      break;
    case "monitor":
      draft.trigger = { ...draft.trigger, type: "condition", cron: "*/30 * * * *" };
      draft.steps = [
        { kind: "tool", id: "status", tool: "automations.getStatus", input: "{}", approval: false },
        { kind: "condition", id: "change", condition: { path: "status.lastStatus", operator: "changed" } },
        { kind: "notify", id: "notify", message: "{{status.name}} changed to {{status.lastStatus}}." },
      ];
      draft.notification.policy = "failure";
      break;
    case "notification":
      draft.trigger = { ...draft.trigger, type: "cron", cron: "0 9 * * *" };
      draft.steps.push(newStep("notify", []));
      draft.notification.policy = "never";
      break;
    case "import": {
      const step = newStep("sync", [], params);
      if (step.kind === "tool") step.input = jsonText({ ...readFields(step.input), days: 365, count: 200 });
      draft.steps.push(step);
      break;
    }
    case "health":
      draft.trigger = { ...draft.trigger, type: "cron", cron: "0 * * * *" };
      draft.notification.policy = "state";
      draft.steps.push(newStep("health", []));
      break;
    case "agent":
    case "tool":
      draft.steps.push(newStep(starter, [], params));
      if (starter === "agent") draft.notification.policy = "summary";
      break;
  }
  return draft;
}
