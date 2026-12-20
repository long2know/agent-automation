import { z } from "zod";
import { automationSchema, type Condition, id, syncSchema, type Trigger } from "../../../shared/index.js";
import { type Draft, isSync, readFields } from "./definitions";
import { referenceError, safePath } from "./variables";

export const isRecurring = (type: Trigger["type"]) =>
  type === "cron" || type === "heartbeat" || type === "condition";

export function triggerProblem(trigger: Trigger) {
  if (trigger.type === "once" && !trigger.at) return "Choose a date and time.";
  if (trigger.type === "completion" && !trigger.afterId) return "Choose the preceding automation.";
  if (
    isRecurring(trigger.type) &&
    (trigger.cron?.trim().split(/\s+/).length !== 5 || /\bH\b/i.test(trigger.cron))
  ) {
    return "Use five cron fields: minute, hour, day, month and weekday.";
  }
}

function dataProblem(data: unknown, previous: Set<string>, depth = 0): string | undefined {
  if (depth > 32) return "Reduce the nesting of this JSON.";
  if (typeof data === "string") return referenceError(data, previous);
  if (data && typeof data === "object") {
    for (const [key, value] of Object.entries(data)) {
      if (["__proto__", "prototype", "constructor"].includes(key)) return "Remove reserved JSON keys.";
      const problem = dataProblem(value, previous, depth + 1);
      if (problem) return problem;
    }
  }
}

function conditionProblem(condition: Condition, previous: Set<string>) {
  if (!safePath(condition.path) || !previous.has(condition.path.split(".")[0])) {
    return "Choose an earlier step’s output path without braces.";
  }
  if (condition.operator === "changed" || condition.operator === "exists") return;
  if (condition.value === undefined) return "Enter a comparison value.";
  return dataProblem(condition.value, previous);
}

export const editorSchema = z.preprocess(
  (draft: Draft, ctx) => {
    const steps = draft.steps.map((step, index) => {
      if (step.kind !== "tool" && step.kind !== "transform") return step;
      const fields = readFields(step.kind === "tool" ? step.input : step.value);
      const key = step.kind === "tool" ? "input" : "value";
      if (!fields)
        ctx.addIssue({ code: "custom", path: ["steps", index, key], message: "Enter a JSON object." });
      return { ...step, [key]: fields };
    });
    return { ...draft, steps };
  },
  automationSchema.superRefine(({ steps, trigger }, ctx) => {
    const problem = triggerProblem(trigger);
    if (problem) ctx.addIssue({ code: "custom", path: ["trigger", "type"], message: problem });
    if (trigger.type === "condition" && !steps.some((step) => step.kind === "condition" || step.when)) {
      ctx.addIssue({
        code: "custom",
        path: ["steps"],
        message: "A condition monitor needs a condition step or a step guard.",
      });
    }
    const previous = new Set<string>();
    for (const [index, step] of steps.entries()) {
      function issue(field: string, message?: string) {
        if (message) ctx.addIssue({ code: "custom", path: ["steps", index, field], message });
      }
      if (!safePath(step.id)) issue("id", "Choose a non-reserved identifier.");
      if (step.when) issue("when", conditionProblem(step.when, previous));
      switch (step.kind) {
        case "agent":
          if (step.session === "conversation" && !step.conversationId)
            issue("conversationId", "Choose a conversation.");
          issue("prompt", referenceError(step.prompt, previous, true));
          break;
        case "condition":
          issue("condition", conditionProblem(step.condition, previous));
          break;
        case "tool":
          if (isSync(step.tool)) {
            if (!step.connectionId) issue("connectionId", "Choose a source connection.");
            const options = syncSchema.safeParse(step.input);
            if (!options.success && !JSON.stringify(step.input).includes("{{")) {
              const first = options.error.issues[0];
              issue(
                "input",
                first.path[0] === "destinationId"
                  ? "Choose a destination."
                  : `${first.path.join(".")}: ${first.message}`,
              );
            } else if (options.success) {
              const { after, before } = options.data;
              if (after && before && Date.parse(after) >= Date.parse(before))
                issue("input", "Start must precede end.");
            }
          }
          if (["automations.getStatus", "automations.run"].includes(step.tool)) {
            const target = step.input.automationId;
            if (!id.safeParse(target).success && !(typeof target === "string" && target.startsWith("{{"))) {
              issue("input", "Choose an automation.");
            }
          }
          issue("input", dataProblem(step.input, previous));
          break;
        case "transform":
          issue("value", dataProblem(step.value, previous));
          break;
        case "approval":
        case "notify":
          issue("message", referenceError(step.message, previous));
          break;
      }
      previous.add(step.id);
    }
  }),
);
