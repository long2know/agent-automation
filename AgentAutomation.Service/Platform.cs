namespace AgentAutomation;

internal sealed class Platform(App app) : IRoutes
{
    public void Map(RouteGroupBuilder api)
    {
        api.MapGet("/session", (Delegate)Session);
        api.MapPut("/settings", (Delegate)Update);
        api.MapGet("/search", (Delegate)Search);
        api.MapGet("/admin/users", (HttpContext ctx, CancellationToken ct) =>
        {
            ctx.Admin();
            var page = ctx.Page();
            return app.Db.PageAsync($"SELECT id,name,enabled,admin FROM users WHERE name {app.Db.Like} $1 ORDER BY name,id",
                [$"%{page.Q}%"], page, ct);
        });
        api.MapPut("/admin/users/{id}", ChangeUser);
        api.MapGet("/admin/settings", async (HttpContext ctx) =>
        {
            ctx.Admin();
            return await ReadPlatform(ctx.RequestAborted);
        });
        api.MapPut("/admin/settings", (Delegate)ChangePlatform);
        api.MapGet("/admin/audit", (HttpContext ctx, CancellationToken ct) =>
        {
            ctx.Admin();
            var page = ctx.Page();
            return app.Db.PageAsync($"""
                SELECT CAST(a.id AS text) AS id,u.name AS actor,a.action,a.resource_id AS "resourceId",
                  a.details,a.created_at AS "createdAt" FROM audit_events a JOIN users u ON u.id=a.owner_id
                  WHERE u.name {app.Db.Like} $1 OR a.action {app.Db.Like} $1 ORDER BY a.id DESC
                """, [$"%{page.Q}%"], page, ct);
        });
    }

    private async Task<JsonObject> ReadPlatform(CancellationToken ct)
    {
        var row = await app.Db.OneAsync("SELECT settings FROM platform WHERE id=1", ct: ct);
        return Schema.Parse("platform", row.Obj("settings"));
    }

    private async Task<JsonObject> Session(HttpContext ctx)
    {
        var owner = ctx.OwnerId();
        var config = app.Config;
        var ct = ctx.RequestAborted;
        var session = J.Object(new
        {
            user = ctx.Actor().Public,
            copilotEnabled = config.GitHubClientId != null,
            logoutUrl = new Uri(new Uri(ctx.PublicOrigin()), config.LogoutUrl).AbsoluteUri,
            canViewAzureCredit = await app.Azure.CanViewCreditAsync(owner, ct),
            stravaEnabled = config.AllowStravaApi && config.StravaClientId != null && config.StravaClientSecret != null,
            stravaWebEnabled = config.AllowStravaWeb,
            stravaWebTestTimeoutSeconds = config.StravaWebTestTimeoutSeconds
        });
        if (config.Azure != null && (await ReadPlatform(ct))["model"] == null)
        {
            var row = await app.Db.OneAsync("""
                SELECT id FROM connections WHERE owner_id=$1 AND managed AND kind='azure' AND deleted_at IS NULL
                """, [owner], ct);
            if (row != null) session["azureDefault"] = J.Object(new { providerId = row.Str("id"), model = config.Azure.Config.Str("defaultModel") });
        }
        return session;
    }

    private async Task<JsonObject> Update(HttpContext ctx)
    {
        var settings = Schema.Parse("settings", await ctx.BodyAsync());
        if (settings["model"] is JsonObject model)
            await app.Connections.VerifyModelAsync(ctx.OwnerId(), model, ct: ctx.RequestAborted);
        await app.Db.ExecuteAsync("UPDATE users SET settings=$2 WHERE id=$1", [ctx.OwnerId(), settings], ctx.RequestAborted);
        return ctx.Actor().Public.With(new { settings });
    }

    private async Task<JsonArray> Search(HttpContext ctx)
    {
        var q = ctx.Page().Q;
        if (q.Length == 0) return [];
        return J.Array(await app.Db.QueryAsync($"""
            SELECT * FROM (
              SELECT id,config->>'name' AS label,'agents' AS area FROM agents WHERE owner_id=$1
              UNION ALL SELECT id,config->>'name','skills' FROM skills WHERE owner_id=$1
              UNION ALL SELECT id,name,'automations' FROM automations WHERE owner_id=$1
              UNION ALL SELECT id,title,'chat' FROM conversations WHERE owner_id=$1
              UNION ALL SELECT id,name,'connections' FROM connections WHERE owner_id=$1 AND deleted_at IS NULL
              UNION ALL SELECT id,name,'history' FROM executions WHERE owner_id=$1
            ) hits WHERE label {app.Db.Like} $2 ORDER BY area,label LIMIT 25
            """, [ctx.OwnerId(), $"%{q}%"], ctx.RequestAborted));
    }

    private async Task<JsonObject> ChangeUser(HttpContext ctx, string id)
    {
        ctx.Admin();
        id = Api.Id(id);
        if (id == ctx.OwnerId()) throw Invalid("You cannot disable your own account");
        var body = await ctx.BodyAsync();
        if (body.Count != 1 || body["enabled"] is not JsonValue node || !node.TryGetValue<bool>(out var enabled))
            throw Invalid("Supply the account's enabled state");
        var ct = ctx.RequestAborted;
        return await app.Db.TransactionAsync(async tx =>
        {
            var row = await tx.OneAsync("UPDATE users SET enabled=$2 WHERE id=$1 RETURNING id,name,admin,enabled", [id, enabled], ct)
                      ?? throw NotFound();
            if (!enabled) await app.Scheduler.CancelOwnerAsync(tx, id, ct);
            await tx.AuditAsync(ctx.OwnerId(), enabled ? "user.enabled" : "user.disabled", id, ct: ct);
            return row;
        }, ct);
    }

    private async Task<JsonObject> ChangePlatform(HttpContext ctx)
    {
        ctx.Admin();
        var ct = ctx.RequestAborted;
        var settings = Schema.Parse("platform", await ctx.BodyAsync());
        if (settings["model"] is JsonObject model)
            await app.Connections.VerifyModelAsync(ctx.OwnerId(), model, true, ct);
        await app.Db.TransactionAsync(async tx =>
        {
            await tx.ExecuteAsync("UPDATE platform SET settings=$1 WHERE id=1", [settings], ct);
            await tx.AuditAsync(ctx.OwnerId(), "platform.updated", details: settings, ct: ct);
        }, ct);
        return settings;
    }
}
