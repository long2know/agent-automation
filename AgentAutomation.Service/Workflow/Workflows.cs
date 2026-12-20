namespace AgentAutomation;

internal sealed partial class Workflows(App app) : IWorkflows
{
    public async Task<JsonNode?> ExecuteAsync(RunContext ctx)
    {
        ctx.Ct.ThrowIfCancellationRequested();
        var steps = ParseSteps(ctx.Spec);
        var saved = await app.Db.QueryAsync("""
            SELECT s.key,s.status,s.output AS "json:output" FROM execution_steps s
            JOIN executions e ON e.id=s.execution_id
            WHERE e.id=$1 AND e.owner_id=$2 AND e.lease_token=$3 AND s.status IN ('succeeded','partial','skipped')
            """, [ctx.Id, ctx.OwnerId, ctx.LeaseToken], ctx.Ct);
        var completed = saved.ToDictionary(row => row.Str("key"));
        JsonNode? previous = null;
        if (ctx.AutomationId != null && steps.Any(s =>
                s["when"].Text("operator") == "changed" || s["condition"].Text("operator") == "changed"))
        {
            var prior = await app.Db.OneAsync("""
                SELECT result AS "json:result" FROM executions WHERE owner_id=$1 AND automation_id=$2 AND id<>$3
                AND status='succeeded' AND NOT dry_run ORDER BY finished_at DESC,id DESC LIMIT 1
                """, [ctx.OwnerId, ctx.AutomationId, ctx.Id], ctx.Ct);
            previous = prior?["result"];
        }

        var outputs = new JsonObject();
        var previews = new HashSet<string>();
        foreach (var step in steps)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            var key = step.Str("id");
            var resumed = completed.TryGetValue(key, out var row);
            row ??= await ExecuteStepAsync(ctx with { Key = key }, step, outputs, previous, previews);
            var output = row["output"];
            var skipped = row.Str("status") == "skipped";
            if (ctx.DryRun && (skipped || output is JsonObject obj && obj["dryRun"]?.GetValueKind() == JsonValueKind.True))
                previews.Add(key);
            if (skipped) continue;
            if (resumed) Schema.Safe(output);
            outputs[key] = output?.DeepClone();
            if (step.Str("kind") == "stop" || step.Str("kind") == "condition" && output?.GetValueKind() != JsonValueKind.True)
                break;
        }
        return outputs;
    }

    private static JsonObject[] ParseSteps(JsonObject spec)
    {
        if (spec["steps"] is not JsonArray { Count: >= 1 and <= 50 } raw) throw Invalid("Invalid workflow steps");
        var steps = new JsonObject[raw.Count];
        var indexed = new JsonObject();
        for (var i = 0; i < raw.Count; i++)
        {
            if (raw[i] is not JsonObject input) throw Invalid("Invalid workflow steps");
            try { steps[i] = Schema.Parse("step", input); }
            catch (AppError) { throw Invalid("Invalid workflow steps"); }
            if (!indexed.TryAdd(steps[i].Str("id"), steps[i])) throw Invalid("Invalid workflow steps");
        }
        Schema.Safe(indexed);
        return steps;
    }

    private static JsonObject? Prepare(RunContext ctx, JsonObject step, JsonObject outputs, JsonNode? previous)
    {
        if (step["when"] is JsonObject when && !WorkflowExpressions.Matches(when, outputs, previous)) return null;
        // Tool previews still go through the registry's authorization and effect checks.
        if (ctx.DryRun && step.Str("kind") is "agent" or "health" or "approval" or "notify" or "wait") return null;
        if (ctx.AutomationId == null && ctx.Run.Str("source") is "chat" or "tool") return step;
        var resolved = WorkflowExpressions.Resolve(step, outputs);
        Schema.Safe(resolved);
        return resolved;
    }

    private async Task<JsonObject> ExecuteStepAsync(RunContext ctx, JsonObject step, JsonObject outputs,
        JsonNode? previous, HashSet<string> previews)
    {
        JsonObject? input;
        try { input = Prepare(ctx, step, outputs, previous); }
        catch (WorkflowExpressions.MissingOutput missing) when (previews.Contains(missing.StepId))
        {
            input = null;
        }
        catch (Exception error)
        {
            await FailedAsync(ctx, step, error);
            throw;
        }
        if (input == null) return await SaveStepAsync(ctx, step, "skipped");
        var started = await SaveStepAsync(ctx, input, "running");
        JsonNode? output;
        try
        {
            output = await DispatchAsync(ctx, input, outputs, previous, started);
            Schema.Safe(output);
        }
        catch (Exception error)
        {
            await FailedAsync(ctx, input, error);
            throw;
        }
        // Use the persisted JSON so prompt rendering is identical after a lease turnover.
        return await SaveStepAsync(ctx, input, "succeeded", output);
    }

    private static Task FailedAsync(RunContext ctx, JsonObject step, Exception error) =>
        error is Suspension pause ? SaveStepAsync(ctx, step, pause.Reason)
            : SaveStepAsync(ctx, step, "failed", error: error is AppError ? error.Message : "Workflow step failed");

    private static Task<JsonObject> SaveStepAsync(RunContext ctx, JsonObject step, string status,
        JsonNode? output = null, string? error = null)
    {
        ctx.Ct.ThrowIfCancellationRequested();
        return ctx.WhileLeasedAsync(async tx =>
        {
            var duration = tx.Sql("least(2147483647,extract(epoch FROM clock_timestamp()-s.started_at)*1000)::int",
                "least(2147483647,elapsed_ms(clock_timestamp(),s.started_at))");
            var row = await tx.OneAsync($"""
                INSERT INTO execution_steps AS s (execution_id,key,status,input,output,error,duration_ms)
                VALUES ($1,$2,CASE WHEN $3='succeeded' AND EXISTS (
                  SELECT 1 FROM tool_invocations WHERE execution_id=$1 AND status='partial'
                    AND (key=$2 OR starts_with(key,$2||':turn:'))
                ) THEN 'partial' ELSE $3 END,$4,$5,$6,CASE WHEN $3='running' THEN NULL ELSE 0 END)
                ON CONFLICT (execution_id,key) DO UPDATE SET
                  status=excluded.status,output=excluded.output,error=excluded.error,
                  duration_ms=CASE WHEN excluded.status='running' THEN NULL ELSE {duration} END
                WHERE s.status NOT IN ('succeeded','partial','skipped') AND {tx.JsonEqual("s.input", "excluded.input")}
                RETURNING started_at AS "date:startedAt",output AS "json:output",status
                """, [ctx.Id, ctx.Key, status, step, status == "succeeded" ? output?.ToJsonString() ?? "null" : null, error], ctx.Ct)
                ?? throw Conflict("Execution lease or step input changed");
            var eventStatus = status == "running" ? "started" : row.Str("status");
            await tx.ExecuteAsync("INSERT INTO execution_events(execution_id,type,message,data) VALUES($1,$2,$3,$4)",
                [ctx.Id, $"step.{eventStatus}", $"Step {ctx.Key}: {eventStatus}", J.Object(new { ctx.Key, kind = step.Str("kind") })], ctx.Ct);
            return row;
        });
    }

    private async Task<JsonNode?> DispatchAsync(RunContext ctx, JsonObject step, JsonObject outputs,
        JsonNode? previous, JsonObject started)
    {
        ctx.Ct.ThrowIfCancellationRequested();
        switch (step.Str("kind"))
        {
            case "tool":
                var call = J.Object(new { name = step.Str("tool"), input = step.Obj("input"), approval = step.Bool("approval") });
                if (step.Text("connectionId") is { } connectionId) call["connectionId"] = connectionId;
                return await app.Tools.InvokeAsync(ctx, call);
            case "agent":
                return await app.Agents.RunAsync(ctx, step);
            case "health":
                return await HealthAsync(ctx, step.Str("connectionId"));
            case "condition":
                return WorkflowExpressions.Matches(step.Obj("condition"), outputs, previous);
            case "transform":
                return step["value"];
            case "approval":
                await ctx.ApproveAsync($"workflow:{ctx.Key}", step.Str("message"), J.Object(new { stepId = ctx.Key }));
                return J.Object(new { approved = true });
            case "notify":
                var delivery = new Delivery(ctx.OwnerId, step.Str("message"), $"workflow:{ctx.Id}:{ctx.Key}",
                    ctx.Id, step.Text("channelId"));
                await ctx.WhileLeasedAsync(tx => app.Notifications.SendAsync(delivery, tx, ctx.Ct));
                return J.Object(new { queued = true });
            case "wait":
                // started_at survives early wakes and lease replacements.
                var seconds = step.Int("seconds");
                var until = started.Date("startedAt")?.AddSeconds(seconds) ?? throw Conflict("Missing step start time");
                if (until > app.Now) throw new Suspension(until, "waiting");
                return J.Object(new { seconds });
            case "stop":
                return J.Object(new { stopped = true });
            default:
                throw Invalid("Invalid workflow step");
        }
    }

    private async Task<JsonObject> HealthAsync(RunContext ctx, string connectionId)
    {
        var connection = await app.Connections.GetAsync(ctx.OwnerId, connectionId, ct: ctx.Ct);
        try { await app.Tools.TestAsync(connection, ctx.Ct); }
        catch (Exception error)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            var status = error is AppError { Code: "authorization_required" } ? "authorization" : "error";
            await app.Connections.StatusAsync(connection, status, ctx.Ct);
            if (error is AppError)
                Schema.Safe(error.Message, connection.Credentials.Select(p => p.Value?.GetValue<string>() ?? ""));
            throw;
        }
        ctx.Ct.ThrowIfCancellationRequested();
        await app.Connections.StatusAsync(connection, "connected", ctx.Ct);
        return J.Object(new { healthy = true, status = "connected" });
    }
}
