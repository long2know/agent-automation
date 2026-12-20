import { CronExpressionParser } from "cron-parser";
import cronstrue from "cronstrue";
import type { AutomationInput, SchedulePreview, Trigger } from "../../shared/index.js";
import { invalid } from "../errors.js";

// Five-field cron has minute precision. Normal polling latency is not a missed occurrence.
const MISSED_AFTER_MS = 60_000;

function occurrences(trigger: Trigger, start: Date, count: number): Date[] {
  if (trigger.type === "once") {
    if (!trigger.at) throw invalid("Choose a date and time for a one-time schedule");
    return [new Date(trigger.at)];
  }
  if (trigger.type === "completion" && !trigger.afterId) throw invalid("Choose a preceding automation");
  if (!["cron", "condition", "heartbeat"].includes(trigger.type)) return [];

  const expression = trigger.cron;
  if (expression?.split(/\s+/).length !== 5 || /\bH\b/i.test(expression)) {
    throw invalid("Enter a five-field cron expression (minute, hour, day, month, weekday)");
  }
  try {
    const iterator = CronExpressionParser.parse(expression, { currentDate: start, tz: trigger.timezone });
    return Array.from({ length: count }, () => iterator.next().toDate());
  } catch {
    throw invalid("Invalid cron expression or time zone");
  }
}

export function previewSchedule(trigger: Trigger, now = new Date()): SchedulePreview {
  const dates = occurrences(trigger, now, 5);
  const times = dates.map((date) => date.toISOString());
  switch (trigger.type) {
    case "manual":
      return { description: "On demand", times };
    case "webhook":
      return { description: "On an authenticated webhook", times };
    case "completion":
      return { description: "After the selected automation succeeds", times };
    case "once": {
      const date = dates[0].toLocaleString("en-US", { timeZone: trigger.timezone });
      return { description: `Once on ${date} (${trigger.timezone})`, times };
    }
    default: {
      const expression = trigger.cron ?? "";
      const description = cronstrue.toString(expression, { throwExceptionOnParseError: false });
      return { description: `${description} (${trigger.timezone})`, times };
    }
  }
}

export function initialRun(
  spec: AutomationInput,
  now: Date,
  previous?: { spec: AutomationInput; next_run: Date | null },
): Date | null {
  const { trigger } = spec;
  if (trigger.type === "condition" && !spec.steps.some((step) => step.kind === "condition" || step.when)) {
    throw invalid("Add a condition step or a step condition to a condition monitor");
  }
  if (trigger.type !== "completion" && trigger.afterId) {
    throw invalid("Only completion triggers can depend on another automation");
  }
  const [next] = occurrences(trigger, now, 1);
  const old = previous?.spec.trigger;
  if (trigger.type === "once") {
    // An edit (including a pause and resume) must not re-arm a consumed occurrence.
    if (old?.type === "once" && old.at && Date.parse(old.at) === next.getTime()) {
      return previous?.next_run ?? null;
    }
    return next;
  }
  if (!spec.enabled || !next) return null;
  if (
    previous?.spec.enabled &&
    old?.type === trigger.type &&
    old.cron === trigger.cron &&
    old.timezone === trigger.timezone
  ) {
    return previous.next_run;
  }
  return next;
}

export function advanceSchedule(trigger: Trigger, due: Date, now: Date) {
  const missed = now.getTime() - due.getTime() >= MISSED_AFTER_MS;
  // Catch up serially, one durable occurrence per tick, without materializing a backlog.
  const start = trigger.missed === "catchup" ? due : now;
  return {
    enqueue: !missed || trigger.missed !== "skip",
    next: trigger.type === "once" ? null : (occurrences(trigger, start, 1)[0] ?? null),
  };
}

export function completionAction(missed: Trigger["missed"], active: boolean, pending: boolean) {
  if (!active && !pending) return "queue";
  if (missed === "skip" || (missed === "once" && pending)) return "skip";
  return "defer";
}
