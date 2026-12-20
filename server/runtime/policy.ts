import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  id,
  type ModelRef,
  promptFields,
  type ToolDefinition,
  type ToolGrant,
  type WebSearch,
} from "../../shared/index.js";
import type { ModelCall, RunContext, ToolCall } from "../core.js";
import { inList, sql } from "../db.js";
import { forbidden, invalid } from "../errors.js";
import { assertSafeData, matchesNativeSchema, matchesSchema } from "../tools/validation.js";
import { checkSkills, type Profile } from "./profile.js";

export const delegate = "agent.delegate";
export const delegateInput = z.strictObject({ agentId: id, prompt: promptFields.prompt });
const maxDepth = 4;
const searchOrder = ["brave", "searxng", "azure"] as const;

export function isSearch(name: string) {
  return searchOrder.some((provider) => name === `search.${provider}`);
}

// Choose by explicit grants, not discovery order, availability or remaining provider quota.
function restrictSearch(permissions: ToolGrant[], requested?: WebSearch) {
  const eligible = permissions.filter((grant) => {
    if (!isSearch(grant.name)) return true;
    if (grant.mode !== "allow" && grant.mode !== "ask") return false;
    if (permissions.some((other) => other !== grant && sameTool(other, grant))) return false;
    return grant.name === "search.azure" ? !!grant.connectionId : !grant.connectionId;
  });
  const webSearch: WebSearch =
    searchOrder.find(
      (provider) =>
        (!requested || requested === provider) &&
        eligible.some((grant) => grant.name === `search.${provider}`),
    ) ?? "off";
  const grants = eligible.filter((grant) => !isSearch(grant.name) || grant.name === `search.${webSearch}`);
  return { grants, webSearch };
}

function matchesModel(tool: ToolDefinition, model: ModelRef) {
  if (tool.supportedModels)
    return tool.connectionId === model.providerId && tool.supportedModels.includes(model.model);
  return tool.name !== "search.azure" || tool.connectionId === model.providerId;
}

function sameTool(a: Pick<ToolGrant, "name" | "connectionId">, b: ToolGrant) {
  return a.name === b.name && a.connectionId === b.connectionId;
}

// Delegation is not a way to borrow the delegate's broader permissions.
function permissions(profile: Profile, parents: Profile[]) {
  if (!profile.agent.maxToolCalls) return [];
  return profile.agent.tools.flatMap((grant): ToolGrant[] => {
    if (grant.name === delegate) return [];
    const effective = { ...grant };
    for (const parent of parents) {
      const limit = parent.agent.tools.find((item) => sameTool(grant, item));
      if (!limit || limit.mode === "deny" || effective.mode === "deny") return [];
      if (limit.mode === "read" || effective.mode === "read") effective.mode = "read";
      else if (limit.mode === "ask") effective.mode = "ask";
      if (limit.constraints && Object.keys(limit.constraints).length) {
        if (
          effective.constraints &&
          Object.keys(effective.constraints).length &&
          !isDeepStrictEqual(limit.constraints, effective.constraints)
        )
          return [];
        effective.constraints = limit.constraints;
      }
    }
    return [effective];
  });
}

async function delegation(
  ctx: RunContext,
  profile: Profile,
  parents: Profile[],
): Promise<ToolDefinition | undefined> {
  const lineage = [...parents, profile];
  if (lineage.length >= maxDepth || !profile.agent.maxToolCalls) return;
  // The delegate list is an explicit allow. A tool grant may narrow, never widen, that list.
  let allowed = profile.agent.delegates.filter((id) =>
    lineage.every((p) => p.id !== id && p.agent.delegates.includes(id)),
  );
  let prompt: string | undefined;
  for (const p of lineage) {
    for (const grant of p.agent.tools) {
      if (grant.name !== delegate) continue;
      if (grant.connectionId || grant.mode === "deny" || grant.mode === "read") return;
      for (const [key, value] of Object.entries(grant.constraints ?? {})) {
        if (key === "agentId") allowed = allowed.filter((id) => id === value);
        else if (key === "prompt" && typeof value === "string" && (prompt === undefined || prompt === value))
          prompt = value;
        else return;
      }
    }
  }
  if (!allowed.length) return;
  const enabled = sql(ctx.app.db, "(config->>'enabled')::boolean", "json_type(config,'$.enabled')='true'");
  const { rows } = await ctx.app.db.query<{ id: string; name: string }>(
    `SELECT id,config->>'name' AS name FROM agents
     WHERE owner_id=$1 AND id${inList(ctx.app.db, "$2")} AND ${enabled} ORDER BY id`,
    [ctx.run.ownerId, allowed],
  );
  if (!rows.length) return;
  return {
    name: delegate,
    description: `Ask an authorized agent for help. Available agents: ${JSON.stringify(rows)}`,
    effect: "communicate",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", enum: rows.map((row) => row.id) },
        prompt: {
          type: "string",
          minLength: 1,
          maxLength: 64000,
          ...(prompt !== undefined ? { const: prompt } : {}),
        },
      },
      required: ["agentId", "prompt"],
      additionalProperties: false,
    },
    outputSchema: {},
  };
}

export async function discover(ctx: RunContext, profile: Profile, parents: Profile[], requested?: WebSearch) {
  const { grants, webSearch } = restrictSearch(permissions(profile, parents), requested);
  const discovered = await ctx.app.tools.discover(ctx.app, ctx.run.ownerId, grants);
  const tools = discovered.filter((tool) => {
    const grant = grants.find((entry) => sameTool(tool, entry));
    return (
      grant &&
      grant.mode !== "deny" &&
      tool.agentAllowed !== false &&
      (grant.mode !== "read" || tool.effect === "read")
    );
  });
  const bindings = new Map<string, ToolDefinition>();
  const definitions: ToolDefinition[] = [];
  const duplicates = new Set(
    grants
      .filter((g, i) => grants.findIndex((entry) => entry.name === g.name) !== i)
      .map((grant) => grant.name),
  );
  const connections = duplicates.size ? await ctx.app.connections.list(ctx.run.ownerId) : [];
  for (const tool of tools) {
    // Use the versioned grant's position, never remote discovery order or a model-supplied connection ID.
    const multiple = duplicates.has(tool.name);
    const position = grants.findIndex((grant) => sameTool(tool, grant)) + 1;
    const name = multiple ? `${tool.name}__${position}` : tool.name;
    if (bindings.has(name) || tool.name === delegate) throw invalid("Ambiguous agent tool name");
    bindings.set(name, tool);
    const { effect, inputSchema, outputSchema } = tool;
    const connection = connections.find((item) => item.id === tool.connectionId);
    const description =
      multiple && connection ? `${tool.description} Connection: ${connection.name}` : tool.description;
    definitions.push({ name, description, effect, inputSchema, outputSchema });
  }
  const delegationTool = await delegation(ctx, profile, parents);
  if (delegationTool) {
    bindings.set(delegate, delegationTool);
    definitions.push(delegationTool);
  }
  assertSafeData(definitions);
  const offered = (model: ModelRef, allowSearch: boolean) => {
    // A required capability must exist on the actual deployment, including a
    // fallback. Spending the search allowance doesn't revoke a fulfilled skill.
    checkSkills(
      profile,
      [...bindings.values()].filter((tool) => matchesModel(tool, model)),
    );
    const tools = definitions.filter(({ name }) => {
      const tool = bindings.get(name);
      return tool && (allowSearch || !isSearch(tool.name)) && matchesModel(tool, model);
    });
    return { tools, definitions };
  };
  const bind = (call: ModelCall, model: ModelRef): ToolCall => {
    const tool = bindings.get(call.name);
    if (!tool || !matchesModel(tool, model)) throw forbidden();
    let input = call.input;
    if (tool.name === delegate) {
      const parsed = delegateInput.safeParse(input);
      if (!parsed.success) throw invalid("Invalid delegation arguments from the model");
      input = parsed.data;
    }
    const matches =
      tool.connectionKind === "mcp" || tool.name === delegate ? matchesSchema : matchesNativeSchema;
    if (!matches(tool.inputSchema, input)) {
      if (tool.name === delegate) throw forbidden();
      throw invalid("Invalid tool arguments from the model");
    }
    const approval = [...parents, profile].some((p) =>
      p.agent.tools.some((grant) => sameTool(tool, grant) && grant.mode === "ask"),
    );
    return {
      name: tool.name,
      ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
      input,
      approval,
    };
  };
  return { offered, grants, bind, webSearch };
}
