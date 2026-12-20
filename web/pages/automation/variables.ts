import type { Agent, Fields, ToolDefinition } from "../../../shared/index.js";
import { type DraftStep, isRecord, isSync, readFields } from "./definitions";

const reserved = new Set(["constructor", "prototype", "__proto__"]);

export function safePath(path: string) {
  return (
    path.length <= 200 &&
    /^[a-zA-Z][\w-]*(?:\.[\w-]+)*$/.test(path) &&
    !path.split(".").some((part) => reserved.has(part))
  );
}

export function referenceError(text: string, previous: Set<string>, prompt = false) {
  let start = text.indexOf("{{");
  while (start >= 0) {
    const end = text.indexOf("}}", start + 2);
    if (end === -1) return "Close the variable with }}.";
    const path = text.slice(start + 2, end).trim();
    if (!(prompt && /^skill:[^{}]+$/i.test(path))) {
      if (!safePath(path)) return "Use {{stepId}} or {{stepId.field}}; expressions are not supported.";
      if (!previous.has(path.split(".")[0])) return `“${path}” must refer to an earlier step.`;
    }
    start = text.indexOf("{{", end + 2);
  }
}

function properties(shape: unknown): Fields {
  return isRecord(shape) && isRecord(shape.properties) ? shape.properties : {};
}

function pathsFromShape(prefix: string, source: unknown, schema: boolean): string[] {
  const paths: string[] = [];
  function append(path: string, shape: unknown, depth: number) {
    if (!safePath(path) || depth > 4 || paths.length >= 48) return;
    paths.push(path);
    if (schema && isRecord(shape) && shape.items) append(`${path}.0`, shape.items, depth + 1);
    if (!schema && Array.isArray(shape) && shape.length) append(`${path}.0`, shape[0], depth + 1);
    const fields = schema ? properties(shape) : isRecord(shape) ? shape : {};
    for (const [key, nested] of Object.entries(fields)) {
      if (/^[\w-]+$/.test(key)) append(`${path}.${key}`, nested, depth + 1);
    }
  }
  append(prefix, source, 0);
  return paths;
}

function namedPaths(id: string, ...names: string[]) {
  return [id, ...names.map((name) => `${id}.${name}`)].filter(safePath);
}

export function outputPaths(steps: DraftStep[], agents: Agent[], tools: ToolDefinition[]) {
  return steps.flatMap((step) => {
    const id = step.id;
    switch (step.kind) {
      case "agent":
        return pathsFromShape(id, agents.find((a) => a.id === step.agentId)?.outputSchema, true);
      case "tool": {
        if (isSync(step.tool))
          return namedPaths(
            id,
            "syncedCount",
            "errorCount",
            "skippedCount",
            "activities",
            "activities.0.stravaId",
            "activities.0.title",
            "activities.0.status",
            "activities.0.activityId",
          );
        const tool = tools.find((t) => t.name === step.tool && t.connectionId === step.connectionId);
        return pathsFromShape(id, tool?.outputSchema, true);
      }
      case "transform":
        return pathsFromShape(id, readFields(step.value), false);
      case "health":
        return namedPaths(id, "healthy", "status");
      case "wait":
        return namedPaths(id, "seconds");
      case "approval":
        return namedPaths(id, "approved");
      case "notify":
        return namedPaths(id, "queued");
      case "condition":
        return safePath(id) ? [id] : [];
      default:
        return [];
    }
  });
}

export const notificationVariables = [
  "name",
  "status",
  "executionId",
  "url",
  "summary",
  "error",
  "syncedCount",
  "errorCount",
  "skippedCount",
  "activities",
];
