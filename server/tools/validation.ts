import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import type { Fields } from "../../shared/index.js";
import { invalid } from "../errors.js";

const credentialKey =
  /^(?:authorization|proxyauthorization|cookie|setcookie|credentials?|password|passwd|secret|clientsecret|privatekey|apikey|xapikey|token|authtoken|accesstoken|refreshtoken|idtoken)$/i;
const credentialText =
  /\b(?:bearer\s+[\w./+~-]{6,}|basic\s+[\w/+]{16,})|\b(?:authorization|password|cookie|api[_-]?key|(?:(?:auth|access|refresh)[_-]?)?token|(?:client[_-]?)?secret)["']?\s*[:=]\s*\S|https?:\/\/[^\s/@]+@/i;

/** Reject rather than redact: approval, storage and dispatch must agree on the exact data. */
export function assertSafeData(value: unknown, secrets: readonly string[] = []): void {
  let nodes = 0;
  function checkText(text: string) {
    if (
      text.includes("\0") ||
      !text.isWellFormed() ||
      credentialText.test(text) ||
      secrets.some((secret) => secret && text.includes(secret))
    ) {
      throw invalid("Data must not contain credentials or invalid text");
    }
  }
  function visit(data: unknown, depth: number) {
    if (depth > 32 || ++nodes > 200_000) throw invalid("Data is too complex");
    if (typeof data === "string") return checkText(data);
    if (data === null || typeof data === "boolean" || Number.isFinite(data)) return;
    if (Array.isArray(data)) {
      for (const part of data) visit(part, depth + 1);
      return;
    }
    if (typeof data !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(data))) {
      throw invalid("Expected JSON data");
    }
    for (const [key, part] of Object.entries(data)) {
      checkText(key);
      if (
        ["__proto__", "prototype", "constructor"].includes(key) ||
        credentialKey.test(key.replace(/[-_]/g, ""))
      ) {
        throw invalid("Data contains a reserved or credential field");
      }
      visit(part, depth + 1);
    }
  }
  visit(value, 0);
}

const formats: Record<string, z.ZodType> = {
  uuid: z.uuid(),
  "date-time": z.iso.datetime({ offset: true }),
  date: z.iso.date(),
  time: z.iso.time(),
  email: z.email(),
  uri: z.url(),
};
const ajv = new Ajv2020({
  ownProperties: true,
  logger: false,
  strictTypes: false,
  addUsedSchema: false,
});
for (const [format, validator] of Object.entries(formats)) {
  ajv.addFormat(format, (value: string) => validator.safeParse(value).success);
}

const annotations = new Set([
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "type",
  "enum",
  "const",
  "required",
  "minimum",
  "maximum",
  "multipleOf",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minProperties",
  "maxProperties",
]);
const dialects = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "http://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema#",
]);
const badSchema = () => invalid("Invalid or unsupported JSON schema");

function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Ajv assumes trusted schemas. Bound compilation and exclude references, regexes,
// recursive definitions and extension keywords before passing external schemas to it.
function externalSchema(schema: Fields): Fields {
  assertSafeData(schema);
  if (!record(schema) || Buffer.byteLength(JSON.stringify(schema)) > 16_384) throw badSchema();
  let nodes = 0;
  function inspect(part: unknown, depth: number) {
    if (depth > 10 || ++nodes > 128) throw badSchema();
    if (typeof part === "boolean") return;
    if (!record(part)) throw badSchema();
    for (const [key, value] of Object.entries(part)) {
      if (annotations.has(key)) continue;
      if (key === "format" && typeof value === "string" && Object.hasOwn(formats, value)) continue;
      if (key === "properties" && record(value)) {
        for (const child of Object.values(value)) inspect(child, depth + 1);
      } else if (key === "items" || key === "additionalProperties") {
        inspect(value, depth + 1);
      } else if (["oneOf", "allOf", "anyOf"].includes(key) && Array.isArray(value) && value.length <= 8) {
        for (const child of value) inspect(child, depth + 1);
      } else {
        throw badSchema();
      }
    }
  }
  const { $schema, ...body } = schema;
  if ($schema !== undefined && (typeof $schema !== "string" || !dialects.has($schema))) throw badSchema();
  inspect(body, 0);
  if (!ajv.validateSchema(body)) throw badSchema();
  return body;
}

export function validateSchema(schema: Fields): void {
  externalSchema(schema);
}

function matches(schema: Fields, value: unknown): boolean {
  try {
    return ajv.compile(schema)(value) === true;
  } catch {
    throw badSchema();
  } finally {
    // Never keep a process-wide cache of remote or user-provided schemas.
    ajv.removeSchema(schema);
  }
}

export function matchesSchema(schema: Fields, value: unknown): boolean {
  return matches(externalSchema(schema), value);
}

export function matchesNativeSchema(schema: Fields, value: unknown): boolean {
  return matches(schema, value);
}
