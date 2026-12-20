import { isDeepStrictEqual } from "node:util";
import { type Condition, type Fields, type Step, stepSchema } from "../../shared/index.js";
import { AppError, invalid } from "../errors.js";

const forbidden = new Set(["__proto__", "prototype", "constructor"]);
// Bound repeated expansion of large outputs, including references nested in arrays.
const maxExpansion = 8 * 1024 * 1024;
type References = { outputs: Fields; remaining: number };

export class MissingOutput extends AppError {
  constructor(readonly path: string) {
    super(400, "invalid", `Missing workflow output: ${path}`);
  }
}

function lookup(data: unknown, path: string): unknown {
  const parts = path.split(".");
  if (
    path.length > 200 ||
    !/^[a-zA-Z][\w-]*(?:\.[\w-]+)*$/.test(path) ||
    parts.some((part) => forbidden.has(part))
  ) {
    throw invalid("Invalid workflow reference");
  }
  let value = data;
  for (const part of parts) {
    if (!value || typeof value !== "object") return undefined;
    value = Object.getOwnPropertyDescriptor(value, part)?.value;
  }
  return value;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

// A whole-field reference keeps its JSON type. Inserted data is never parsed as another template.
function render(template: string, refs: References, prompt = false): unknown {
  let cursor = 0;
  let result = "";
  while (true) {
    const start = template.indexOf("{{", cursor);
    if (start === -1) return result + template.slice(cursor);
    const end = template.indexOf("}}", start + 2);
    if (end === -1) throw invalid("Unclosed workflow reference");
    const path = template.slice(start + 2, end).trim();
    result += template.slice(cursor, start);
    cursor = end + 2;
    if (prompt && /^skill:[^{}]+$/i.test(path)) {
      result += template.slice(start, cursor);
      continue;
    }
    const value = lookup(refs.outputs, path);
    if (value === undefined) throw new MissingOutput(path);
    const rendered = text(value);
    refs.remaining -= rendered.length;
    if (refs.remaining < 0) throw invalid("Workflow references expand to too much data");
    if (!prompt && !start && cursor === template.length) return value;
    result += rendered;
  }
}

function substitute(value: unknown, refs: References): unknown {
  if (typeof value === "string") return render(value, refs);
  if (Array.isArray(value)) return value.map((item) => substitute(item, refs));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, refs)]));
}

export function resolveStep(step: Step, outputs: Fields): Step {
  const refs = { outputs, remaining: maxExpansion };
  let resolved: unknown;
  switch (step.kind) {
    case "tool":
      resolved = { ...step, input: substitute(step.input, refs) };
      break;
    case "transform":
      resolved = { ...step, value: substitute(step.value, refs) };
      break;
    case "notify":
    case "approval":
      resolved = { ...step, message: text(render(step.message, refs)) };
      break;
    case "agent": {
      const prompt = text(render(step.prompt, refs, true));
      const skills = /\{\{\s*skill:[^{}]*\}\}/gi;
      if (!isDeepStrictEqual(prompt.match(skills), step.prompt.match(skills))) {
        throw invalid("Workflow output cannot select agent skills");
      }
      resolved = { ...step, prompt };
      break;
    }
    default:
      return step;
  }
  const parsed = stepSchema.safeParse(resolved);
  if (!parsed.success) throw invalid(`Invalid resolved input for step ${step.id}`);
  return parsed.data;
}

export function matches(condition: Condition, outputs: Fields, previous: unknown): boolean {
  const { path, operator, value } = condition;
  const current = lookup(outputs, path);
  if (operator === "exists") return current !== undefined;
  if (operator === "changed") {
    const prior = lookup(previous, path);
    return current !== undefined && prior !== undefined && !isDeepStrictEqual(current, prior);
  }
  if (value === undefined) throw invalid("A comparison requires a value");
  if (current === undefined) return false;
  const expected = typeof value === "string" ? render(value, { outputs, remaining: maxExpansion }) : value;
  if (operator === "eq") return isDeepStrictEqual(current, expected);
  if (operator === "ne") return !isDeepStrictEqual(current, expected);
  if (
    !(typeof current === "number" && typeof expected === "number") &&
    !(typeof current === "string" && typeof expected === "string")
  ) {
    return false;
  }
  switch (operator) {
    case "lt":
      return current < expected;
    case "lte":
      return current <= expected;
    case "gt":
      return current > expected;
    case "gte":
      return current >= expected;
  }
}
