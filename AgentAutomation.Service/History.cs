using System.Reflection;

namespace AgentAutomation;

internal sealed class History(App app) : IRoutes
{
    private const int Batch = 500;
    private static readonly string Version = typeof(History).Assembly
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
        ?? throw new InvalidOperationException("Missing application version");
    private const string Columns = """
        id,owner_id AS "ownerId",automation_id AS "automationId",conversation_id AS "conversationId",
        name,status,source,dry_run AS "dryRun",attempt,created_at AS "createdAt",updated_at AS "updatedAt",
        started_at AS "startedAt",finished_at AS "finishedAt",error,result
        """;

    public void Map(RouteGroupBuilder api)
    {
        api.MapGet("/dashboard", (Delegate)Dashboard);
        api.MapGet("/executions", (Delegate)List);
        api.MapGet("/executions/{id}", Detail);
        api.MapPost("/executions/{id}/cancel", async (HttpContext ctx, string id) =>
        {
            await app.Scheduler.CancelAsync(ctx.OwnerId(), Api.Id(id), ctx.RequestAborted);
            return Results.NoContent();
        });
        api.MapGet("/executions/{id}/events", async (HttpContext ctx, string id) =>
            (await Events(ctx.OwnerId(), Api.Id(id), Cursor(ctx), ctx.RequestAborted)).Items);
        api.MapGet("/executions/{id}/stream", Stream);
    }

    private Task<JsonObject> List(HttpContext ctx)
    {
        var page = ctx.Page();
        var query = ctx.Request.Query;
        string? Filter(string name) => query.ContainsKey(name) ? Api.Id(query[name].ToString()) : null;
        var status = query["status"].FirstOrDefault();
        if (status is not (null or "queued" or "running" or "waiting" or "approval" or "succeeded" or "failed" or "cancelled"))
            throw Invalid("Invalid execution status");
        return app.Db.PageAsync($"""
            SELECT {Columns} FROM executions WHERE owner_id=$1 AND name {app.Db.Like} $2
              AND (status=$3 OR $3 IS NULL) AND (automation_id=$4 OR $4 IS NULL)
              AND (conversation_id=$5 OR $5 IS NULL) ORDER BY created_at DESC,id
            """, [ctx.OwnerId(), $"%{page.Q}%", status, Filter("automationId"), Filter("conversationId")], page, ctx.RequestAborted);
    }

    private async Task<JsonObject> Detail(HttpContext ctx, string id)
    {
        var ct = ctx.RequestAborted;
        object?[] args = [ctx.OwnerId(), Api.Id(id)];
        var run = await app.Db.OneAsync($"SELECT {Columns} FROM executions WHERE owner_id=$1 AND id=$2", args, ct) ?? throw NotFound();
        run["steps"] = J.Array(await app.Db.QueryAsync("""
            SELECT key,status,input,output,error,duration_ms AS "durationMs" FROM (
              SELECT execution_id,key,status,input,output,error,duration_ms,started_at AS at FROM execution_steps
              UNION ALL
              SELECT execution_id,'tool:'||key||':'||name,status,input,output,error,duration_ms,created_at FROM tool_invocations
            ) s WHERE execution_id=(SELECT id FROM executions WHERE owner_id=$1 AND id=$2) ORDER BY at,key
            """, args, ct));
        run["usage"] = J.Array(await app.Db.QueryAsync("""
            SELECT id,provider_id AS "providerId",model,input_tokens AS "inputTokens",output_tokens AS "outputTokens",
              cached_tokens AS "cachedTokens",cost,limits,tool_calls AS "toolCalls",duration_ms AS "durationMs"
            FROM usage_records WHERE owner_id=$1 AND execution_id=$2 ORDER BY created_at
            """, args, ct));
        return run;
    }

    private static long Cursor(HttpContext ctx)
    {
        var value = ctx.Request.Query["after"].FirstOrDefault() ?? ctx.Request.Headers["Last-Event-ID"].FirstOrDefault() ?? "0";
        return long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var cursor) ? cursor : throw Invalid("Invalid event cursor");
    }

    private async Task<(bool Terminal, List<JsonObject> Items)> Events(string ownerId, string id, long after, CancellationToken ct)
    {
        var rows = await app.Db.QueryAsync("""
            SELECT e.status IN ('succeeded','failed','cancelled') AS terminal,
              CAST(v.id AS text) AS id,v.execution_id AS "executionId",v.type,v.message,v.data,v.created_at AS "createdAt"
            FROM executions e JOIN users u ON e.owner_id=u.id
            LEFT JOIN execution_events v ON v.execution_id=e.id AND v.id>$3
            WHERE e.owner_id=$1 AND e.id=$2 AND u.enabled ORDER BY v.id LIMIT $4
            """, [ownerId, id, after, Batch], ct);
        if (rows.Count == 0) throw NotFound();
        var terminal = rows[0].Bool("terminal");
        rows.RemoveAll(row => row["id"] == null);
        foreach (var row in rows) row.Remove("terminal");
        return (terminal, rows);
    }

    private async Task Stream(HttpContext ctx, string id, IHostApplicationLifetime lifetime)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted, lifetime.ApplicationStopping);
        var ct = linked.Token;
        id = Api.Id(id);
        var after = Cursor(ctx);
        var heartbeat = app.Now;
        var response = ctx.Response;
        response.ContentType = "text/event-stream";
        response.Headers["X-Accel-Buffering"] = "no";
        ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpResponseBodyFeature>()?.DisableBuffering();
        while (!ct.IsCancellationRequested)
        {
            var (terminal, items) = await Events(ctx.OwnerId(), id, after, ct);
            if (!response.HasStarted) await response.WriteAsync(": connected\n\n", ct);
            foreach (var item in items)
            {
                after = item.Long("id");
                await response.WriteAsync($"id: {after}\ndata: {item.ToJsonString()}\n\n", ct);
            }
            if (terminal && items.Count < Batch)
            {
                await response.WriteAsync("event: end\ndata: {}\n\n", ct);
                return;
            }
            if (app.Now - heartbeat > TimeSpan.FromSeconds(15))
            {
                heartbeat = app.Now;
                await response.WriteAsync(": keepalive\n\n", ct);
            }
            await response.Body.FlushAsync(ct);
            if (items.Count < Batch) await Task.Delay(500, ct);
        }
    }

    private async Task<JsonObject> Dashboard(HttpContext ctx)
    {
        var owner = ctx.OwnerId();
        var ct = ctx.RequestAborted;
        var zone = TimeZoneInfo.FindSystemTimeZoneById(ctx.Actor().Settings.Str("timezone"));
        var today = TimeZoneInfo.ConvertTime(app.Now, zone).Date;
        DateTimeOffset Midnight(DateTime day)
        {
            var local = DateTime.SpecifyKind(day, DateTimeKind.Unspecified);
            while (zone.IsInvalidTime(local)) local = local.AddMinutes(1);
            return zone.IsAmbiguousTime(local) ? new DateTimeOffset(local, zone.GetAmbiguousTimeOffsets(local).Max()).ToUniversalTime() :
                TimeZoneInfo.ConvertTimeToUtc(local, zone);
        }
        var days = Enumerable.Range(-13, 14).Select(i => new
        {
            day = today.AddDays(i).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            start_at = Midnight(today.AddDays(i)).Iso(),
            end_at = Midnight(today.AddDays(i + 1)).Iso()
        });
        var ranges = app.Db.Sql(
            "SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(day text,start_at timestamptz,end_at timestamptz)",
            "SELECT value->>'day' AS day,value->>'start_at' AS start_at,value->>'end_at' AS end_at FROM json_each($2)");
        const string tokens = "CASE WHEN count(*)=count(input_tokens) AND count(*)=count(output_tokens) THEN sum(input_tokens)+sum(output_tokens) END";
        const string cost = "CASE WHEN count(*)=count(cost) THEN sum(cost) END";
        var result = await app.Db.OneAsync($"""
            SELECT
              (SELECT count(*) FROM automations WHERE owner_id=$1 AND enabled) AS active,
              count(*) FILTER (WHERE status='running') AS running,
              count(*) FILTER (WHERE status='succeeded' AND finished_at>=$2) AS succeeded,
              count(*) FILTER (WHERE status='failed' AND finished_at>=$2) AS failed,
              (SELECT count(*) FROM approvals WHERE owner_id=$1 AND status='pending' AND expires_at>now()) AS pending,
              (SELECT count(*) FROM sync_records WHERE owner_id=$1 AND lower(status)='completed') AS synchronized,
              (SELECT {tokens} FROM usage_records WHERE owner_id=$1 AND created_at>=$2) AS tokens,
              (SELECT {cost} FROM usage_records WHERE owner_id=$1 AND created_at>=$2) AS cost
            FROM executions WHERE owner_id=$1
            """, [owner, Midnight(today)], ct) ?? throw NotFound();
        result["version"] = Version;
        result["recent"] = J.Array(await app.Db.QueryAsync($"""
            SELECT {Columns} FROM executions WHERE owner_id=$1 ORDER BY (status='running') DESC,created_at DESC LIMIT 10
            """, [owner], ct));
        var upcoming = await app.Db.QueryAsync("""
            SELECT id,owner_id AS "ownerId",spec,next_run AS "nextRun",last_run AS "lastRun",last_status AS "lastStatus",
              last_duration_ms AS "lastDurationMs",created_at AS "createdAt",updated_at AS "updatedAt"
            FROM automations WHERE owner_id=$1 AND enabled AND next_run IS NOT NULL ORDER BY next_run LIMIT 8
            """, [owner], ct);
        result["upcoming"] = J.Array(upcoming.Select(row =>
        {
            var spec = row.Obj("spec");
            row.Remove("spec");
            return spec.With(row);
        }));
        var connections = await app.Connections.ListAsync(owner, ct: ct);
        result["attention"] = connections.Count(c => c.Str("status") is "authorization" or "error" or "disconnected");
        result["connections"] = connections;
        result["workers"] = J.Array(await app.Db.QueryAsync("""
            SELECT id,last_seen AS "lastSeen",last_seen>$1 AS "bool:healthy" FROM workers ORDER BY last_seen DESC LIMIT 10
            """, [app.Now.AddSeconds(-30)], ct));
        result["history"] = J.Array(await app.Db.QueryAsync($"""
            WITH days AS ({ranges})
            SELECT d.day,count(*) FILTER (WHERE e.status='succeeded') AS succeeded,
              count(*) FILTER (WHERE e.status='failed') AS failed FROM days d
            LEFT JOIN executions e ON e.owner_id=$1 AND e.finished_at>=d.start_at AND e.finished_at<d.end_at
            GROUP BY d.day ORDER BY d.day
            """, [owner, JsonSerializer.Serialize(days)], ct));
        result["usage"] = J.Array(await app.Db.QueryAsync($"""
            SELECT model,{tokens} AS tokens,{cost} AS cost,count(*) AS calls
            FROM usage_records WHERE owner_id=$1 AND created_at>=$2 GROUP BY model ORDER BY calls DESC LIMIT 20
            """, [owner, app.Now.AddDays(-14)], ct));
        return result;
    }
}
