import { z } from "zod";
import {
  type AgentInput,
  agentSchema,
  fields,
  grantSchema,
  id,
  type SkillInput,
  skillSchema,
  type ToolGrant,
} from "../../../shared/index.js";

// API writes and downloads contain only the definition, never its owner or revision fields.
export const agentInput = z.object(agentSchema.shape);
export const skillInput = z.object(skillSchema.shape);

export function jsonText(value: unknown) {
  return value === undefined ? "" : JSON.stringify(value, null, 2);
}

function parseJson(text: string): unknown {
  return JSON.parse(text, (key, value: unknown) => {
    if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Reserved key");
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite number");
    return value;
  });
}

const jsonObject = z
  .string()
  .trim()
  .transform((text, ctx) => {
    if (!text) return undefined;
    try {
      const parsed = fields.safeParse(parseJson(text));
      if (parsed.success) return parsed.data;
    } catch {
      ctx.addIssue({ code: "custom", message: "Check the JSON syntax, numbers and field names." });
      return z.NEVER;
    }
    ctx.addIssue({ code: "custom", message: "Enter a JSON object with field names of 1–120 characters." });
    return z.NEVER;
  });

export const syncTool = "fitness.syncActivities";

export function permissionDraft({ constraints, ...grant }: ToolGrant) {
  if (grant.name === syncTool && typeof constraints?.destinationId === "string") {
    const { destinationId, ...rest } = constraints;
    return {
      ...grant,
      destination: destinationId,
      constraints: Object.keys(rest).length ? jsonText(rest) : "",
    };
  }
  return { ...grant, destination: "", constraints: jsonText(constraints) };
}

const permission = grantSchema
  .extend({ constraints: jsonObject, destination: z.string() })
  .transform(({ destination, constraints, ...grant }, ctx): ToolGrant => {
    if (grant.name === syncTool) {
      if (grant.mode !== "deny" && !id.safeParse(destination).success) {
        ctx.addIssue({ code: "custom", path: ["destination"], message: "Select a destination connection." });
      }
      if (constraints && Object.hasOwn(constraints, "destinationId")) {
        ctx.addIssue({
          code: "custom",
          path: ["constraints"],
          message: "Set destinationId using Destination.",
        });
      }
      if (destination) return { ...grant, constraints: { ...constraints, destinationId: destination } };
    }
    return { ...grant, constraints };
  });

export const agentEditor = agentSchema
  .extend({
    outputSchema: jsonObject,
    tools: z.array(permission).pipe(agentSchema.shape.tools.unwrap()),
    useFallback: z.boolean(),
    consent: z.boolean(),
  })
  .transform(({ useFallback, consent, ...input }, ctx): AgentInput => {
    if (useFallback) {
      if (!input.fallback) {
        ctx.addIssue({
          code: "custom",
          path: ["fallback"],
          message: "Choose a fallback provider and model.",
        });
      } else if (
        input.fallback.providerId === input.model?.providerId &&
        input.fallback.model === input.model.model
      ) {
        ctx.addIssue({ code: "custom", path: ["fallback"], message: "Choose a different fallback model." });
      }
      if (!consent) {
        ctx.addIssue({
          code: "custom",
          path: ["consent"],
          message: "Authorize this fallback or turn it off.",
        });
      }
    }
    return { ...input, fallback: useFallback ? input.fallback : undefined };
  });

export function agentDefaults(value?: AgentInput): z.input<typeof agentEditor> {
  const initial = value ?? agentSchema.omit({ name: true, instructions: true }).parse({});
  return {
    name: "",
    instructions: "",
    ...initial,
    tools: initial.tools.map(permissionDraft),
    useFallback: !!initial.fallback,
    consent: false,
    outputSchema: jsonText(initial.outputSchema),
  };
}

export const skillEditor = skillSchema.extend({
  parameters: jsonObject.transform((value) => value ?? {}),
  outputSchema: jsonObject,
});

export function skillDefaults(value?: SkillInput): z.input<typeof skillEditor> {
  const initial = value ?? skillSchema.omit({ name: true, instructions: true }).parse({});
  return {
    name: "",
    instructions: "",
    ...initial,
    parameters: jsonText(initial.parameters),
    outputSchema: jsonText(initial.outputSchema),
  };
}

export function skillMarkdown({ instructions, ...metadata }: SkillInput) {
  return `---\n${jsonText(metadata)}\n---\n\n${instructions}\n`;
}

const metadataSchema = skillSchema.omit({ instructions: true });

export const markdownImport = z
  .string()
  .trim()
  .transform((text, ctx) => {
    const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(text);
    if (!match) {
      ctx.addIssue({
        code: "custom",
        message: "Put JSON metadata between --- lines, then add Markdown instructions.",
      });
      return z.NEVER;
    }
    let metadata: unknown;
    try {
      metadata = parseJson(match[1]);
    } catch {
      ctx.addIssue({ code: "custom", message: "The metadata must be valid JSON with no reserved fields." });
      return z.NEVER;
    }
    const parsed = metadataSchema.safeParse(metadata);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      ctx.addIssue({ code: "custom", message: `${issue.path.join(".") || "Metadata"}: ${issue.message}` });
      return z.NEVER;
    }
    const instructions = skillSchema.shape.instructions.safeParse(match[2]);
    if (!instructions.success) {
      ctx.addIssue({ code: "custom", message: "Include 1–32,000 characters of Markdown instructions." });
      return z.NEVER;
    }
    return { ...parsed.data, instructions: instructions.data };
  });

export function download(name: string, extension: "json" | "md", contents: string) {
  const type = extension === "md" ? "text/markdown" : "application/json";
  const url = URL.createObjectURL(new Blob([contents], { type: `${type};charset=utf-8` }));
  const anchor = document.createElement("a");
  anchor.download = `${name.replace(/[^\p{L}\p{N}_-]+/gu, "-")}.${extension}`;
  anchor.href = url;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
