import { z } from "zod";
import type { ToolGrant } from "../../shared/index.js";
import type { RunContext, ToolCall } from "../core.js";
import { jsonEqual } from "../db.js";
import { AppError, conflict, forbidden, invalid, Suspension, ToolFailure, unsupported } from "../errors.js";
import { whileLeased } from "../workflow/progress.js";
import { callSchema, type PreparedTool, withTool } from "./policy.js";
import { assertSafeData, matchesNativeSchema, matchesSchema } from "./validation.js";

const invocationSchema = callSchema.extend({ approval: z.boolean().optional() });
const uncertain = () =>
  new AppError(
    409,
    "needs_reconciliation",
    "The tool may have made changes. Verify the outcome before starting another run.",
  );

type Status = "approval" | "running" | "succeeded" | "partial" | "failed" | "needs_reconciliation";

// A replacement worker may reuse an exact result, not redispatch an unconfirmed write.
function reserve(ctx: RunContext, call: ToolCall, tool: PreparedTool, repeatable: boolean) {
  return whileLeased(ctx, async (db) => {
    const { rows } = await db.query<{ status: Status; output: unknown }>(
      `INSERT INTO tool_invocations AS t (execution_id,key,name,connection_id,input,status,effect,resumable)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (execution_id,key) DO UPDATE SET
         effect=excluded.effect,resumable=excluded.resumable,
         status=CASE WHEN t.status IN ('succeeded','partial','approval','needs_reconciliation') THEN t.status
                     WHEN $9 THEN excluded.status ELSE 'needs_reconciliation' END
       WHERE t.name=excluded.name AND t.connection_id IS NOT DISTINCT FROM excluded.connection_id
         AND ${jsonEqual(db, "t.input", "excluded.input")}
         AND (t.effect IS NULL OR (t.effect=excluded.effect AND t.resumable=excluded.resumable))
       RETURNING status,output`,
      [
        ctx.run.id,
        ctx.key,
        call.name,
        call.connectionId,
        JSON.stringify(call.input),
        !ctx.run.dryRun && tool.needsApproval ? "approval" : "running",
        tool.definition.effect,
        tool.definition.resumable === true,
        repeatable,
      ],
    );
    if (!rows[0]) throw conflict("Tool, connection or arguments changed during recovery");
    return rows[0];
  });
}

async function update(
  ctx: RunContext,
  from: Status,
  status: Status,
  started: number,
  output?: unknown,
  error?: string,
) {
  await whileLeased(ctx, async (db) => {
    const result = await db.query(
      `UPDATE tool_invocations SET status=$4,output=$5,error=$6,duration_ms=$7
       WHERE execution_id=$1 AND key=$2 AND status=$3`,
      [
        ctx.run.id,
        ctx.key,
        from,
        status,
        JSON.stringify(output),
        error,
        Math.round(performance.now() - started),
      ],
    );
    if (!result.rowCount) throw conflict("Tool invocation changed during execution");
  });
}

function validateResult(tool: PreparedTool, raw: unknown) {
  // Normalize database timestamps and optional fields to the representation persisted by JSONB.
  if (raw === undefined) throw unsupported("The tool did not return a result");
  const output: unknown = JSON.parse(JSON.stringify(raw));
  assertSafeData(output, tool.secrets);
  const matches = tool.definition.connectionKind === "mcp" ? matchesSchema : matchesNativeSchema;
  if (!matches(tool.definition.outputSchema, output))
    throw unsupported("Tool output does not match its schema");
  return output;
}

async function execute(ctx: RunContext, call: ToolCall, tool: PreparedTool): Promise<unknown> {
  const { name, effect, connectionId, supportsPreview, resumable, failureCountField } = tool.definition;
  const started = performance.now();
  const preview = ctx.run.dryRun && effect !== "read" && !supportsPreview;
  const repeatable = ctx.run.dryRun || effect === "read" || resumable === true;
  const prior = await reserve(ctx, call, tool, repeatable);
  if (prior.status === "succeeded" || prior.status === "partial") {
    return preview ? prior.output : validateResult(tool, prior.output);
  }
  if (prior.status === "needs_reconciliation") throw uncertain();
  if (prior.status === "approval") {
    try {
      await ctx.approve(`tool:${ctx.key}`, name, tool.details);
    } catch (error) {
      if (error instanceof AppError)
        await update(ctx, "approval", "failed", started, undefined, error.message);
      throw error;
    }
    await update(ctx, "approval", "running", started);
  }
  const data = { key: ctx.key, name, connectionId, effect, dryRun: ctx.run.dryRun };
  await ctx.event("tool.started", `Starting ${name}`, data);
  ctx.signal.throwIfAborted();
  let output: unknown;
  try {
    output = preview ? { dryRun: true, tool: name, effect } : validateResult(tool, await tool.execute(ctx));
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof Suspension) throw error;
    const ambiguous =
      !repeatable &&
      (!(error instanceof AppError) || error.retryable || tool.definition.connectionKind === "mcp");
    let failure = ambiguous
      ? uncertain()
      : error instanceof AppError
        ? error
        : new AppError(500, "tool_failed", "Connector failed");
    let verified: unknown;
    try {
      assertSafeData([failure.code, failure.message], tool.secrets);
      if (error instanceof ToolFailure) verified = validateResult(tool, error.output);
    } catch {
      // Never leave an invocation running or publish unverified failure payloads.
      failure = ambiguous ? uncertain() : unsupported("The connector returned invalid failure details");
    }
    await update(
      ctx,
      "running",
      ambiguous ? "needs_reconciliation" : "failed",
      started,
      verified,
      failure.message,
    );
    await ctx.event("tool.failed", `${name} failed`, { ...data, code: failure.code });
    throw failure;
  }
  const failed: unknown =
    failureCountField && output && Object.getOwnPropertyDescriptor(output, failureCountField)?.value;
  if (!ctx.run.dryRun && typeof failed === "number" && failed > 0) {
    const message = `${name} reported ${failed} failed items`;
    await update(ctx, "running", "partial", started, output, message);
    await ctx.event("tool.partial", message, { ...data, failureCount: failed });
  } else {
    await update(ctx, "running", "succeeded", started, output);
    await ctx.event("tool.succeeded", `Completed ${name}`, data);
  }
  return output;
}

export async function invoke(ctx: RunContext, request: ToolCall, grants?: ToolGrant[]): Promise<unknown> {
  assertSafeData(request.input);
  const parsed = invocationSchema.safeParse(request);
  if (!parsed.success || !ctx.key) throw invalid("Invalid tool request");
  const call = parsed.data;
  // Omitted grants mean an explicit tool step, never an unrestricted agent.
  if (grants === undefined) {
    const step = ctx.run.spec.steps.find((step) => step.id === ctx.key);
    if (step?.kind !== "tool" || step.tool !== call.name || step.connectionId !== call.connectionId)
      throw forbidden();
    if (step.approval) call.approval = true;
  }
  return withTool(ctx.app, ctx.run.ownerId, call, grants, ctx.signal, (tool) => execute(ctx, call, tool));
}
