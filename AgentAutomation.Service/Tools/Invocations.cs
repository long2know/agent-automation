using System.Diagnostics;

namespace AgentAutomation;

internal sealed partial class Tools
{
    public Task<JsonNode?> InvokeAsync(RunContext ctx, JsonObject call, JsonArray? grants = null)
    {
        var parsed = ParseCall(call, direct: false);
        if (ctx.Key.Length == 0) throw Invalid("Invalid tool request");
        // Omitted grants mean a deterministic step, never an unrestricted agent.
        if (grants == null)
        {
            var step = ctx.Spec.Arr("steps").FirstOrDefault(s => s.Text("id") == ctx.Key);
            if (step.Text("kind") != "tool" || step.Text("tool") != parsed.Str("name") ||
                step.Text("connectionId") != parsed.Text("connectionId")) throw Forbidden();
            if (step.Bool("approval")) parsed["approval"] = true;
        }
        return WithToolAsync(ctx.OwnerId, parsed, grants, ctx.Ct, tool => ExecuteAsync(ctx, parsed, tool));
    }

    private static AppError Uncertain() => new(409, "needs_reconciliation",
        "The tool may have made changes. Verify the outcome before starting another run.");

    private static Task<JsonObject> ReserveAsync(RunContext ctx, JsonObject call, PreparedTool tool, bool repeatable) =>
        ctx.WhileLeasedAsync(async tx =>
        {
            // A new worker may reuse the exact result, not redispatch an unconfirmed write.
            return await tx.OneAsync($"""
                INSERT INTO tool_invocations AS t (execution_id,key,name,connection_id,input,status,effect,resumable)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                ON CONFLICT (execution_id,key) DO UPDATE SET
                  effect=excluded.effect,resumable=excluded.resumable,
                  status=CASE WHEN t.status IN ('succeeded','partial','approval','needs_reconciliation') THEN t.status
                              WHEN $9 THEN excluded.status ELSE 'needs_reconciliation' END
                WHERE t.name=excluded.name AND t.connection_id IS NOT DISTINCT FROM excluded.connection_id
                  AND {tx.JsonEqual("t.input", "excluded.input")}
                  AND (t.effect IS NULL OR (t.effect=excluded.effect AND t.resumable=excluded.resumable))
                RETURNING status,output AS "json:output"
                """, [ctx.Id, ctx.Key, call.Str("name"), call.Text("connectionId"), call.Obj("input"),
                     !ctx.DryRun && tool.NeedsApproval ? "approval" : "running", tool.Definition.Str("effect"),
                     tool.Definition.Bool("resumable"), repeatable], ctx.Ct)
                ?? throw Conflict("Tool, connection or arguments changed during recovery");
        });

    private static Task UpdateAsync(RunContext ctx, string from, string status, long started, JsonNode? output = null,
        string? error = null) => ctx.WhileLeasedAsync(async tx =>
    {
        var duration = (int)Math.Round(Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        var changed = await tx.ExecuteAsync("""
            UPDATE tool_invocations SET status=$4,output=$5,error=$6,duration_ms=$7
            WHERE execution_id=$1 AND key=$2 AND status=$3
            """, [ctx.Id, ctx.Key, from, status, output, error, duration], ctx.Ct);
        if (changed != 1) throw Conflict("Tool invocation changed during execution");
    });

    private static JsonNode ValidateResult(PreparedTool tool, JsonNode? output)
    {
        if (output == null) throw Unsupported("The tool did not return a result");
        Schema.Safe(output, tool.Secrets);
        if (!Schema.Matches(tool.Definition.Obj("outputSchema"), output, native: tool.Definition.Text("connectionKind") != "mcp"))
            throw Unsupported("Tool output does not match its schema");
        return output;
    }

    private static async Task<JsonNode?> ExecuteAsync(RunContext ctx, JsonObject call, PreparedTool tool)
    {
        var definition = tool.Definition;
        var name = definition.Str("name");
        var effect = definition.Str("effect");
        var started = Stopwatch.GetTimestamp();
        var preview = ctx.DryRun && effect != "read" && !definition.Bool("supportsPreview");
        var repeatable = ctx.DryRun || effect == "read" || definition.Bool("resumable");
        var prior = await ReserveAsync(ctx, call, tool, repeatable);
        switch (prior.Str("status"))
        {
            case "succeeded" or "partial":
                var saved = prior["output"]?.DeepClone();
                return preview ? saved : ValidateResult(tool, saved);
            case "needs_reconciliation":
                throw Uncertain();
            case "approval":
                try
                {
                    await ctx.ApproveAsync($"tool:{ctx.Key}", name, tool.Details);
                    await AgentProfile.AssertApprovedAsync(ctx);
                }
                catch (AppError error)
                {
                    await UpdateAsync(ctx, "approval", "failed", started, error: error.Message);
                    throw;
                }
                await UpdateAsync(ctx, "approval", "running", started);
                break;
        }
        var data = J.Object(new { ctx.Key, name, effect, ctx.DryRun });
        if (definition.Text("connectionId") is { } id) data["connectionId"] = id;
        await ctx.EventAsync("tool.started", $"Starting {name}", data);
        ctx.Ct.ThrowIfCancellationRequested();
        JsonNode output;
        try
        {
            output = preview
                ? J.Object(new { dryRun = true, tool = name, effect })
                : ValidateResult(tool, await tool.Execute(ctx));
        }
        catch (Exception error) when (error is not Suspension)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            var ambiguous = !repeatable && (error is not AppError { Retryable: false } || definition.Text("connectionKind") == "mcp");
            var failure = ambiguous ? Uncertain() : error as AppError ?? new AppError(500, "tool_failed", "Connector failed");
            JsonNode? verified = null;
            try
            {
                Schema.Safe(new JsonArray(failure.Code, failure.Message), tool.Secrets);
                if (error is ToolFailure batch) verified = ValidateResult(tool, batch.Output);
            }
            catch (AppError)
            {
                failure = ambiguous ? Uncertain() : Unsupported("The connector returned invalid failure details");
            }
            await UpdateAsync(ctx, "running", ambiguous ? "needs_reconciliation" : "failed", started, verified, failure.Message);
            await ctx.EventAsync("tool.failed", $"{name} failed", data.With(new { failure.Code }));
            throw failure;
        }

        var failures = definition.Text("failureCountField") is { } field && output is JsonObject result
            ? result.Long(field) : 0;
        if (!ctx.DryRun && failures > 0)
        {
            var message = $"{name} reported {failures} failed items";
            await UpdateAsync(ctx, "running", "partial", started, output, message);
            await ctx.EventAsync("tool.partial", message, data.With(new { failureCount = failures }));
        }
        else
        {
            await UpdateAsync(ctx, "running", "succeeded", started, output);
            await ctx.EventAsync("tool.succeeded", $"Completed {name}", data);
        }
        return output;
    }
}
