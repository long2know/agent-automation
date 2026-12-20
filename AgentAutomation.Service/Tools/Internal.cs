namespace AgentAutomation;

internal sealed partial class Tools
{
    private const string AutomationSummary = """
        id,name,enabled AS "bool:enabled",next_run AS "date:nextRun",last_run AS "date:lastRun",
        last_status AS "lastStatus",last_duration_ms AS "lastDurationMs"
        """;

    private async Task<JsonNode?> NativeAsync(RunContext ctx, JsonObject call, Connection? connection)
    {
        if (connection is { Kind: "strava" or "endurain" })
            return await app.Fitness.ExecuteAsync(ctx, call, connection);
        var input = call.Obj("input");
        switch (call.Str("name"))
        {
            case "search.brave" or "search.searxng" or "search.azure":
                return await app.Search.ExecuteAsync(ctx, call, connection);
            case "example.echo":
                return input.Copy();
            case "automations.list":
                return await app.Db.PageAsync($"""
                    SELECT {AutomationSummary} FROM automations WHERE owner_id=$1 AND name {app.Db.Like} $2 ORDER BY name,id
                    """, [ctx.OwnerId, $"%{input.Str("q").Trim()}%"], Page(input), ctx.Ct);
            case "automations.getStatus":
                return await app.Db.OneAsync($"SELECT {AutomationSummary} FROM automations WHERE owner_id=$1 AND id=$2",
                    [ctx.OwnerId, input.Str("automationId")], ctx.Ct) ?? throw NotFound();
            case "automations.run":
                return await StartChildAsync(ctx, input.Str("automationId"));
            case "history.list":
                return await app.Db.PageAsync($"""
                    SELECT id,name,automation_id AS "automationId",status,source,dry_run AS "bool:dryRun",
                      created_at AS "date:createdAt",started_at AS "date:startedAt",finished_at AS "date:finishedAt",error
                    FROM executions WHERE owner_id=$1 AND name {app.Db.Like} $2
                      AND (automation_id=$3 OR $3 IS NULL) AND (status=$4 OR $4 IS NULL)
                      AND (created_at >= $5 OR $5 IS NULL)
                    ORDER BY created_at DESC,id
                    """, [ctx.OwnerId, $"%{input.Str("q").Trim()}%", input.Text("automationId"), input.Text("status"),
                         input.Date("since")], Page(input), ctx.Ct);
            case "notifications.send" or "notifications.sendWebhook":
                await ctx.WhileLeasedAsync(tx => app.Notifications.SendAsync(
                    new(ctx.OwnerId, input.Str("message"), $"tool:{ctx.Id}:{ctx.Key}", ctx.Id,
                        connection?.Id, connection?.AccessRevision), tx, ctx.Ct));
                return J.Object(new { queued = true });
            default:
                throw NotFound();
        }
    }

    private static PageRequest Page(JsonObject input) => new(input.Str("q").Trim(), input.Int("limit", 20), input.Int("offset"));

    private Task<JsonObject> StartChildAsync(RunContext ctx, string automationId)
    {
        var ancestry = ctx.Run.Strings("ancestry");
        if (ctx.AutomationId is { } parent) ancestry = [.. ancestry, parent];
        if (ancestry.Contains(automationId, StringComparer.OrdinalIgnoreCase))
            throw Invalid("An automation cannot start itself or an ancestor");
        return ctx.WhileLeasedAsync(async tx =>
        {
            // Hold the approved child revision through snapshotting and enqueue.
            var target = await tx.OneAsync($"""
                SELECT a.id FROM automations a JOIN approvals p ON p.owner_id=a.owner_id
                WHERE a.owner_id=$1 AND a.id=$2 AND p.execution_id=$3 AND p.key=$4 AND p.status='approved'
                  AND p.details->'automation'->>'revision'=CAST(a.updated_at AS text) {tx.Lock("FOR SHARE OF a")}
                """, [ctx.OwnerId, automationId, ctx.Id, $"tool:{ctx.Key}"], ctx.Ct);
            if (target == null) throw Conflict("The approved automation changed");
            var child = await app.Scheduler.EnqueueAsync(new(ctx.OwnerId, "tool", automationId, Ancestry: ancestry), tx, ctx.Ct);
            return J.Object(new { executionId = child.Str("id") });
        });
    }
}
