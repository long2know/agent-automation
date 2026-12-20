import { automationSchema, type Fields, type Step } from "../../shared/index.js";
import type { RunContext } from "../core.js";
import { AppError, invalid, Suspension } from "../errors.js";
import { assertSafeData } from "../tools/validation.js";
import { MissingOutput, matches, resolveStep } from "./expressions.js";
import { completedSteps, previousResult, saveStep, whileLeased } from "./progress.js";

export { approve, registerApprovalRoutes } from "./approvals.js";

async function dispatch(
  ctx: RunContext,
  step: Step,
  outputs: Fields,
  previous: unknown,
  started: Date,
): Promise<unknown> {
  const { app, run, signal } = ctx;
  signal.throwIfAborted();
  switch (step.kind) {
    case "tool":
      return app.tools.invoke(ctx, {
        name: step.tool,
        ...(step.connectionId ? { connectionId: step.connectionId } : {}),
        input: step.input,
        approval: step.approval,
      });
    case "agent":
      return app.runAgent(ctx, step);
    case "health": {
      const connection = await app.connections.get(run.ownerId, step.connectionId);
      try {
        await app.tools.test(app, connection, signal);
      } catch (error) {
        signal.throwIfAborted();
        await app.connections.status(
          connection,
          error instanceof AppError && error.code === "authorization_required" ? "authorization" : "error",
        );
        if (error instanceof AppError) assertSafeData(error.message, Object.values(connection.credentials));
        throw error;
      }
      signal.throwIfAborted();
      await app.connections.status(connection, "connected");
      return { healthy: true, status: "connected" };
    }
    case "condition":
      return matches(step.condition, outputs, previous);
    case "transform":
      return step.value;
    case "approval":
      await ctx.approve(`workflow:${ctx.key}`, step.message, { stepId: step.id });
      return { approved: true };
    case "notify":
      await whileLeased(ctx, (client) =>
        app.notifications.send(
          app,
          {
            ownerId: run.ownerId,
            executionId: run.id,
            channelId: step.channelId,
            message: step.message,
            dedupKey: `workflow:${run.id}:${ctx.key}`,
          },
          client,
        ),
      );
      return { queued: true };
    case "wait": {
      // started_at survives lease turnover, so an early wake cannot restart the delay.
      const until = new Date(started.getTime() + step.seconds * 1000);
      if (until.getTime() > Date.now()) throw new Suspension(until, "waiting");
      return { seconds: step.seconds };
    }
    case "stop":
      return { stopped: true };
  }
}

function prepare(ctx: RunContext, step: Step, outputs: Fields, previous: unknown): Step | undefined {
  if (step.when && !matches(step.when, outputs, previous)) return;
  // Tool previews go through the registry's authorization, validation and effect checks.
  if (ctx.run.dryRun && ["agent", "health", "approval", "notify", "wait"].includes(step.kind)) return;
  if (!ctx.run.automationId && (ctx.run.source === "chat" || ctx.run.source === "tool")) return step;
  const resolved = resolveStep(step, outputs);
  assertSafeData(resolved);
  return resolved;
}

function event(ctx: RunContext, step: Step, status: string) {
  return ctx.event(`step.${status}`, `Step ${step.id}: ${status}`, { key: step.id, kind: step.kind });
}

async function failed(ctx: RunContext, step: Step, error: unknown): Promise<never> {
  const status = error instanceof Suspension ? error.reason : "failed";
  const message =
    status !== "failed" ? undefined : error instanceof AppError ? error.message : "Workflow step failed";
  await saveStep(ctx, step, status, undefined, message);
  await event(ctx, step, status);
  throw error;
}

async function executeStep(
  ctx: RunContext,
  step: Step,
  outputs: Fields,
  previous: unknown,
  previews: Set<string>,
): Promise<unknown> {
  let input: Step | undefined;
  try {
    input = prepare(ctx, step, outputs, previous);
  } catch (error) {
    if (!(error instanceof MissingOutput && previews.has(error.path.split(".")[0]))) {
      return failed(ctx, step, error);
    }
  }
  if (!input) {
    await saveStep(ctx, step, "skipped");
    await event(ctx, step, "skipped");
    return undefined;
  }
  const { started_at } = await saveStep(ctx, input, "running");
  await event(ctx, input, "started");
  let output: unknown;
  try {
    output = (await dispatch(ctx, input, outputs, previous, started_at)) ?? null;
    assertSafeData(output);
  } catch (error) {
    return failed(ctx, input, error);
  }
  // Use the persisted JSONB representation so rendered prompts are identical on resume.
  const saved = await saveStep(ctx, input, "succeeded", output);
  await event(ctx, input, saved.status);
  return saved.output;
}

export async function executeWorkflow(ctx: RunContext): Promise<unknown> {
  ctx.signal.throwIfAborted();
  const steps = automationSchema.shape.steps.safeParse(ctx.run.spec.steps);
  if (!steps.success) throw invalid("Invalid workflow steps");
  assertSafeData(Object.fromEntries(steps.data.map((step) => [step.id, step])));
  const completed = await completedSteps(ctx);
  const previous = await previousResult(ctx);
  const outputs: Fields = {};
  const previews = new Set<string>();
  for (const step of steps.data) {
    ctx.signal.throwIfAborted();
    const saved = completed.has(step.id);
    const output = saved
      ? completed.get(step.id)
      : await executeStep({ ...ctx, key: step.id }, step, outputs, previous, previews);
    // A preview cannot supply the real output of a skipped model or a simulated write.
    if (
      ctx.run.dryRun &&
      (output === undefined ||
        (output && typeof output === "object" && "dryRun" in output && output.dryRun === true))
    ) {
      previews.add(step.id);
    }
    if (output === undefined) continue;
    if (saved) assertSafeData(output);
    outputs[step.id] = output;
    if (step.kind === "stop" || (step.kind === "condition" && !output)) break;
  }
  return outputs;
}
