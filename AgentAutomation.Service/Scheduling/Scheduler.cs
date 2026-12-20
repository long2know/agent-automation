using Microsoft.AspNetCore.Http.Features;

namespace AgentAutomation;

internal sealed partial class Scheduler(App app) : IScheduler
{
    private const string AutomationColumns = """
        id, owner_id AS "ownerId", spec AS "json:spec", next_run AS "date:nextRun", last_run AS "date:lastRun",
        last_status AS "lastStatus", last_duration_ms AS "lastDurationMs",
        created_at AS "date:createdAt", updated_at AS "date:updatedAt"
        """;

    public void Map(RouteGroupBuilder api)
    {
        var jobs = api.MapGroup("/automations");
        jobs.MapGet("", ListAsync);
        jobs.MapGet("/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            PublicJob(await JobAsync(app.Db, ctx.OwnerId(), Api.Id(id), false, ct)));
        jobs.MapPost("", async (HttpContext ctx, CancellationToken ct) =>
            Results.Json(await SaveAsync(ctx.OwnerId(), await ctx.BodyAsync(), null, ct), statusCode: 201));
        jobs.MapPut("/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            await SaveAsync(ctx.OwnerId(), await ctx.BodyAsync(), Api.Id(id), ct));
        jobs.MapPost("/{id}/pause", (HttpContext ctx, string id, CancellationToken ct) =>
            PauseAsync(ctx.OwnerId(), Api.Id(id), ct));
        jobs.MapDelete("/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
        {
            await DeleteAsync(ctx.OwnerId(), Api.Id(id), ct);
            return Results.NoContent();
        });
        jobs.MapPost("/{id}/run", (HttpContext ctx, string id) => RunAsync(ctx, Api.Id(id), "manual"));
        jobs.MapPost("/{id}/webhook", (HttpContext ctx, string id) => RunAsync(ctx, Api.Id(id), "webhook"));
        api.MapPost("/schedules/preview", async (HttpContext ctx, CancellationToken _) =>
            Schedule.Preview(Schema.Parse("trigger", await ctx.BodyAsync()), app.Now));
    }

    private async Task<IResult> RunAsync(HttpContext ctx, string id, string source)
    {
        var dryRun = false;
        if (ctx.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody ?? ctx.Request.ContentLength > 0)
        {
            var body = await ctx.BodyAsync();
            if (body.Count != 0 && (body.Count != 1 || body["dryRun"] is not JsonValue value || !value.TryGetValue(out dryRun)))
                throw Invalid("Expected only a boolean dryRun option");
        }
        var execution = await EnqueueAsync(new(ctx.OwnerId(), source, id, DryRun: dryRun), ct: ctx.RequestAborted);
        return Results.Json(execution, statusCode: 202);
    }

    private async Task<JsonObject> ListAsync(HttpContext ctx, CancellationToken ct)
    {
        var page = ctx.Page();
        var workflows = ctx.Request.Query.TryGetValue("scope", out var scope);
        if (workflows && scope != "workflows") throw Invalid("Invalid automation scope");
        var db = app.Db;
        var result = await db.PageAsync($"""
            SELECT {AutomationColumns} FROM automations WHERE owner_id=$1 AND name {db.Like} $2
              AND (NOT $3 OR spec->>'type'='workflow' OR {db.Sql("jsonb_array_length", "json_array_length")}(spec->'steps')>1)
            ORDER BY updated_at DESC,id
            """, [ctx.OwnerId(), $"%{page.Q}%", workflows], page, ct);
        result["items"] = new JsonArray(result.Arr("items").OfType<JsonObject>().Select(PublicJob).ToArray());
        return result;
    }

    private static JsonObject PublicJob(JsonObject row)
    {
        var spec = row.Obj("spec");
        row.Remove("spec");
        if (!spec.Bool("enabled")) row["nextRun"] = null;
        return spec.With(row);
    }

    private static async Task<JsonObject> JobAsync(Db db, string ownerId, string id, bool locked, CancellationToken ct) =>
        await db.OneAsync($"""
            SELECT {AutomationColumns} FROM automations WHERE owner_id=$1 AND id=$2 {(locked ? db.Lock() : "")}
            """, [ownerId, id], ct) ?? throw NotFound();

    // Approval revisions must advance even for two edits within the clock's precision.
    private static string Revision(Db db) =>
        db.Sql("greatest(clock_timestamp(),updated_at+interval '1 microsecond')",
            "greatest(clock_timestamp(),time_add(updated_at,1))");

    private static async Task ClearOccurrencesAsync(Db tx, JsonObject previous, CancellationToken ct)
    {
        if (previous.Obj("spec")["trigger"] is JsonObject trigger && JsonNode.DeepEquals(trigger["type"], "completion"))
            await tx.ExecuteAsync("DELETE FROM completion_occurrences WHERE owner_id=$1 AND automation_id=$2",
                [previous.Str("ownerId"), previous.Str("id")], ct);
    }

    private async Task<JsonObject> SaveAsync(string ownerId, JsonObject body, string? existingId, CancellationToken ct)
    {
        var spec = ParseAutomation(body);
        var id = existingId ?? Guid.NewGuid().ToString();
        await CheckConnectionsAsync(ownerId, spec, ct);
        return await app.Db.TransactionAsync(async tx =>
        {
            // Lock the graph, not just the edited job: concurrent new edges could otherwise form a cycle.
            var owner = await tx.OneAsync($"""
                SELECT now() AS "date:now" FROM users WHERE id=$1 AND enabled {tx.Lock("FOR NO KEY UPDATE")}
                """, [ownerId], ct) ?? throw NotFound();
            var previous = existingId == null ? null : await JobAsync(tx, ownerId, id, true, ct);
            var next = Schedule.InitialRun(spec, owner.Date("now") ?? app.Now, previous);
            var afterId = spec.Obj("trigger").Text("afterId");
            if (afterId != null) await CheckDependencyAsync(tx, ownerId, id, afterId, ct);
            await CheckAgentsAsync(tx, ownerId, spec, ct);
            if (previous != null && !JsonNode.DeepEquals(previous["spec"], spec))
                await ClearOccurrencesAsync(tx, previous, ct);
            var statement = existingId == null
                ? "INSERT INTO automations(owner_id,id,spec,after_id,next_run) VALUES($1,$2,$3,$4,$5)"
                : $"UPDATE automations SET spec=$3,after_id=$4,next_run=$5,updated_at={Revision(tx)} WHERE owner_id=$1 AND id=$2";
            var row = await tx.OneAsync($"{statement} RETURNING {AutomationColumns}", [ownerId, id, spec, afterId, next], ct)
                ?? throw NotFound();
            await tx.AuditAsync(ownerId, existingId == null ? "automation.created" : "automation.updated", id, ct: ct);
            return PublicJob(row);
        }, ct);
    }

    private Task<JsonObject> PauseAsync(string ownerId, string id, CancellationToken ct) =>
        app.Db.TransactionAsync(async tx =>
        {
            var previous = await JobAsync(tx, ownerId, id, true, ct);
            var spec = previous.Obj("spec");
            if (!spec.Bool("enabled")) return PublicJob(previous);
            // A missing provider must not prevent a pause; preserve the one-time cursor without revalidating.
            var paused = await tx.OneAsync($"""
                UPDATE automations SET spec=$3,updated_at={Revision(tx)},
                  next_run=CASE WHEN spec->'trigger'->>'type'='once' THEN next_run END
                WHERE owner_id=$1 AND id=$2 RETURNING {AutomationColumns}
                """, [ownerId, id, spec.With(new { enabled = false })], ct) ?? throw NotFound();
            await ClearOccurrencesAsync(tx, previous, ct);
            await tx.AuditAsync(ownerId, "automation.paused", id, ct: ct);
            return PublicJob(paused);
        }, ct);

    private Task DeleteAsync(string ownerId, string id, CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        await JobAsync(tx, ownerId, id, true, ct);
        object?[] args = [ownerId, id];
        var used = await tx.OneAsync("""
            SELECT 1 FROM executions WHERE owner_id=$1 AND automation_id=$2 AND finished_at IS NULL
            UNION ALL SELECT 1 FROM automations WHERE owner_id=$1 AND after_id=$2 LIMIT 1
            """, args, ct);
        if (used != null) throw Conflict("Finish active runs and remove dependent triggers first");
        await tx.ExecuteAsync("DELETE FROM automations WHERE owner_id=$1 AND id=$2", args, ct);
        await tx.AuditAsync(ownerId, "automation.deleted", id, ct: ct);
    }, ct);
}
