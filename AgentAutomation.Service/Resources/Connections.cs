namespace AgentAutomation;

internal sealed partial class Connections(App app) : IConnections
{
    private const string Access = """
        c.deleted_at IS NULL AND (c.owner_id=$1 OR (c.visibility<>'private' AND EXISTS
          (SELECT 1 FROM access_grants WHERE connection_id=c.id AND user_id=$1)))
        AND EXISTS (SELECT 1 FROM users WHERE id=c.owner_id AND enabled)
        AND EXISTS (SELECT 1 FROM users WHERE id=$1 AND enabled)
        """;

    private static string Columns(Db db) => $"""
        c.id,c.owner_id AS "ownerId",c.name,c.kind,c.visibility,c.config,c.status,c.managed,
        c.created_at AS "createdAt",c.updated_at AS "updatedAt",c.last_success AS "lastSuccess",
        {db.Sql(
            "ARRAY(SELECT user_id FROM access_grants WHERE connection_id=c.id AND c.owner_id=$1) AS grants",
            "(SELECT json_group_array(user_id) FROM access_grants WHERE connection_id=c.id AND c.owner_id=$1) AS \"json:grants\"")}
        """;

    private static string Binding(string ownerId, string id) =>
        $"connection:{ownerId.ToLowerInvariant()}:{id.ToLowerInvariant()}";

    private static bool PrivateEndpoint(string kind) => kind is "webhook" or "mcp";

    public void Map(RouteGroupBuilder api)
    {
        api.MapGet("/connections", (HttpContext ctx, CancellationToken ct) =>
        {
            var page = ctx.Page();
            var kind = ctx.Request.Query["kind"].FirstOrDefault();
            if (kind is not (null or "azure" or "copilot" or "ollama" or "strava" or "endurain" or "mcp" or "webhook")
                || ctx.Request.Query["kind"].Count > 1)
                throw Invalid("Check the value of kind");
            return app.Db.PageAsync($"""
                SELECT {Columns(app.Db)} FROM connections c WHERE {Access}
                AND (c.kind=$2 OR $2 IS NULL) AND c.name {app.Db.Like} $3 ORDER BY c.name,c.id
                """, [ctx.OwnerId(), kind, $"%{page.Q}%"], page, ct);
        });
        api.MapGet("/connections/{id}", (HttpContext ctx, string id, CancellationToken ct) =>
            ReadAsync(app.Db, ctx.OwnerId(), Api.Id(id), ct));
        api.MapGet("/connections/{id}/models", async (HttpContext ctx, string id, CancellationToken ct) =>
            await app.Providers.ModelsAsync(await GetAsync(ctx.OwnerId(), Api.Id(id), ct: ct), ct));
        api.MapPost("/connections", async (HttpContext ctx, CancellationToken ct) =>
        {
            var saved = await SaveAsync(ctx.Actor(), Schema.Parse("connection", await ctx.BodyAsync()), null, ct);
            return Results.Json(saved, statusCode: StatusCodes.Status201Created);
        });
        api.MapPut("/connections/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            await SaveAsync(ctx.Actor(), Schema.Parse("connection", await ctx.BodyAsync()), Api.Id(id), ct));
        api.MapPost("/connections/{id}/test", (HttpContext ctx, string id, CancellationToken ct) =>
            TestAsync(ctx.OwnerId(), Api.Id(id), ct));
        api.MapPost("/connections/{id}/disconnect", (HttpContext ctx, string id, CancellationToken ct) =>
            DisconnectAsync(ctx.OwnerId(), Api.Id(id), ct));
        api.MapDelete("/connections/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
        {
            await DeleteAsync(ctx.OwnerId(), Api.Id(id), ct);
            return Results.NoContent();
        });
        new Definitions(app).Map(api);
    }

    public async Task<JsonArray> ListAsync(string ownerId, string? kind = null, CancellationToken ct = default) =>
        J.Array(await app.Db.QueryAsync($"""
            SELECT {Columns(app.Db)} FROM connections c WHERE {Access}
            AND (c.kind=$2 OR $2 IS NULL) ORDER BY c.name,c.id
            """, [ownerId, kind], ct));

    private static async Task<JsonObject> ReadAsync(Db db, string ownerId, string id, CancellationToken ct, bool locked = false) =>
        await db.OneAsync($"""
            SELECT {Columns(db)} FROM connections c WHERE {Access} AND c.id=$2
            {(locked ? db.Lock("FOR UPDATE OF c") : "")}
            """, [ownerId, id], ct) ?? throw NotFound();

    public Task<Connection> GetAsync(string ownerId, string id, string? kind = null, CancellationToken ct = default) =>
        ResolveAsync(app.Db, ownerId, id, kind, false, ct);

    private async Task<Connection> ResolveAsync(Db db, string ownerId, string id, string? kind, bool revoking, CancellationToken ct)
    {
        var row = await db.OneAsync($"""
            SELECT {Columns(db)},s.ciphertext,c.revision,c.access_revision AS "accessRevision",u.uid,u.admin,
              c.updated_at < {db.Sql("now()-interval '2 minutes' AS retry", "time_add(now(),-120000) AS \"bool:retry\"")}
            FROM connections c JOIN users u ON u.id=c.owner_id LEFT JOIN credentials s ON s.connection_id=c.id
            WHERE {Access} AND c.id=$2 AND (c.kind=$3 OR $3 IS NULL) {(revoking ? db.Lock("FOR UPDATE OF c") : "")}
            """, [ownerId, id, kind], ct) ?? throw NotFound();

        var ciphertext = row.Text("ciphertext");
        var retry = row.Bool("retry");
        var uid = row.Str("uid");
        var admin = row.Bool("admin");
        var connection = new Connection(row, new JsonObject(), row.Int("revision"), row.Int("accessRevision"));
        foreach (var key in new[] { "ciphertext", "retry", "uid", "admin", "revision", "accessRevision" })
            row.Remove(key);

        if (connection.Managed)
        {
            if (revoking || connection.OwnerId != ownerId) throw Forbidden();
            connection.Credentials = ManagedCredentials(connection, uid, admin);
            return connection;
        }
        if (revoking && connection.OwnerId != ownerId) throw Forbidden();
        if (connection.Status == "disconnected") throw Authorization($"Reconnect {connection.Name}");
        if (connection.Status == "disconnecting" && !(revoking && retry)) throw Conflict("Disconnect is in progress");
        if (ciphertext is not null)
            connection.Credentials = app.Vault.Open(Binding(connection.OwnerId, connection.Id), ciphertext);
        if (PrivateEndpoint(connection.Kind) && connection.Credentials.Text("serviceUrl") is { } endpoint)
            connection.Config["endpoint"] = endpoint;
        return connection;
    }

    public async Task LockAsync(Db db, string ownerId, string[] ids, CancellationToken ct = default)
    {
        var rows = await db.QueryAsync($"""
            SELECT c.id FROM connections c WHERE {Access} AND c.id {db.InList("$2")}
            AND c.status NOT IN ('disconnecting','disconnected') ORDER BY c.id {db.Lock("FOR SHARE OF c")}
            """, [ownerId, ids], ct);
        if (rows.Count != ids.Length) throw Conflict("A selected connection is no longer available");
    }

    private Task PutSecretAsync(Db db, string ownerId, string id, JsonObject credentials, CancellationToken ct) =>
        db.ExecuteAsync("""
            INSERT INTO credentials(connection_id,ciphertext) VALUES($1,$2)
            ON CONFLICT(connection_id) DO UPDATE SET ciphertext=excluded.ciphertext
            """, [id, app.Vault.Seal(Binding(ownerId, id), credentials)], ct);

    public async Task UpdateAsync(Connection connection, JsonObject credentials, JsonObject? config = null, CancellationToken ct = default)
    {
        if (connection.Managed) throw Forbidden();
        if (PrivateEndpoint(connection.Kind)) throw Invalid("Edit this service in Connections");
        var parsed = Schema.Parse("config", config ?? connection.Config);
        var changedGrant = connection.Config.Text("accountId") != parsed.Text("accountId")
            || (connection.Credentials.Str("accessToken").Length == 0 && credentials.Str("accessToken").Length > 0);
        var revision = connection.Revision;
        await app.Db.TransactionAsync(async tx =>
        {
            var count = await tx.ExecuteAsync("""
                UPDATE connections SET config=$4,revision=revision+1,access_revision=access_revision+$5,updated_at=now()
                WHERE owner_id=$1 AND id=$2 AND revision=$3 AND status<>'disconnected' AND NOT managed
                """, [connection.OwnerId, connection.Id, revision, parsed, changedGrant ? 1 : 0], ct);
            if (count == 0) throw Conflict("Connection changed during authorization; try again");
            await PutSecretAsync(tx, connection.OwnerId, connection.Id, credentials, ct);
        }, ct);
        connection.Credentials = credentials;
        connection.Public["config"] = parsed.Copy();
        connection.Revision = revision + 1;
        if (changedGrant) connection.AccessRevision++;
    }

    public async Task StatusAsync(Connection connection, string status, CancellationToken ct = default)
    {
        var result = await app.Db.OneAsync("""
            UPDATE connections SET status=CASE WHEN status='disconnecting' THEN status ELSE $4 END,
              last_success=CASE WHEN $4='connected' THEN now() ELSE last_success END
            WHERE owner_id=$1 AND id=$2 AND revision=$3 AND status<>'disconnected'
            RETURNING status,last_success AS "lastSuccess"
            """, [connection.OwnerId, connection.Id, connection.Revision, status], ct)
            ?? throw Conflict("Connection changed; reload before continuing");
        connection.Public["status"] = result.Str("status");
        connection.Public["lastSuccess"] = result["lastSuccess"]?.DeepClone();
    }

    public Task RotateAsync(CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        var rows = await tx.QueryAsync($"""
            SELECT c.id,c.owner_id AS "ownerId",s.ciphertext FROM connections c JOIN credentials s
            ON s.connection_id=c.id ORDER BY c.id {tx.Lock()}
            """, ct: ct);
        foreach (var row in rows)
        {
            var owner = row.Str("ownerId");
            var id = row.Str("id");
            var credentials = app.Vault.Open(Binding(owner, id), row.Str("ciphertext"));
            await PutSecretAsync(tx, owner, id, credentials, ct);
        }
    }, ct);

    public async Task VerifyModelAsync(string ownerId, JsonObject model, bool system = false, CancellationToken ct = default)
    {
        var connection = await GetAsync(ownerId, model.Str("providerId"), ct: ct);
        var selected = model.Str("model");
        if (connection.Kind is not ("azure" or "ollama" or "copilot")) throw Invalid("Choose an AI provider");
        if (connection.Kind == "ollama" && connection.Config.Text("defaultModel") != selected)
            throw Invalid("Choose the configured Ollama model");
        if (connection.Kind == "azure" && !connection.Config.Arr("deployments").Any(item => item.Text("id") == selected))
            throw Invalid("Choose a configured Azure deployment");
        if (system && (connection.Visibility != "system" || connection.OwnerId != ownerId))
            throw Invalid("Choose a system connection you manage");
    }

    private async Task<JsonObject> TestAsync(string ownerId, string id, CancellationToken ct)
    {
        var connection = await GetAsync(ownerId, id, ct: ct);
        var stravaWeb = connection.Kind == "strava" && connection.Config.Str("auth") == "web";
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(stravaWeb ? app.Config.StravaWebTestTimeoutSeconds : 30));
        try
        {
            await app.Tools.TestAsync(connection, timeout.Token);
        }
        catch (Exception error) when (!ct.IsCancellationRequested)
        {
            await StatusAsync(connection, error is AppError { Code: "authorization_required" } ? "authorization" : "error", ct);
            if (error is OperationCanceledException)
                throw new AppError(504, "timeout", stravaWeb ? "The Strava website connection test timed out" : "Operation timed out");
            throw;
        }
        await StatusAsync(connection, "connected", ct);
        return await ReadAsync(app.Db, ownerId, id, ct);
    }

    private async Task<JsonObject> DisconnectAsync(string ownerId, string id, CancellationToken ct)
    {
        // Reserve the revision before revocation so an old refresh cannot resurrect the grant.
        var connection = await app.Db.TransactionAsync(async tx =>
        {
            var current = await ResolveAsync(tx, ownerId, id, null, true, ct);
            await tx.ExecuteAsync("""
                UPDATE connections SET revision=revision+1,access_revision=access_revision+1,status='disconnecting',updated_at=now()
                WHERE id=$1 AND owner_id=$2
                """, [id, ownerId], ct);
            await tx.AuditAsync(ownerId, "connection.disconnecting", id, ct: ct);
            current.Revision++;
            current.AccessRevision++;
            return current;
        }, ct);

        var revoked = false;
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            await app.Tools.DisconnectAsync(connection, timeout.Token);
            revoked = true;
        }
        catch (Exception error)
        {
            app.Log.LogWarning("Remote revocation not confirmed for connection {ConnectionId}: {Code}",
                id, error is AppError failure ? failure.Code : "revocation_error");
            throw new AppError(502, "revocation_unconfirmed",
                "Disconnected locally. Check the account and revoke access at the provider.");
        }
        finally
        {
            // Complete local removal even when the request was cancelled or the provider failed.
            await app.Db.TransactionAsync(async tx =>
            {
                var changed = await tx.ExecuteAsync("""
                    UPDATE connections SET revision=revision+1,status='disconnected',updated_at=now()
                    WHERE id=$1 AND owner_id=$2 AND revision=$3 AND status='disconnecting'
                    """, [id, ownerId, connection.Revision]);
                if (changed == 0) throw Conflict("A newer disconnect has taken over");
                await tx.ExecuteAsync("DELETE FROM credentials WHERE connection_id=$1", [id]);
                await tx.AuditAsync(ownerId, "connection.disconnected", id, J.Object(new { providerError = !revoked }));
            });
        }
        return await ReadAsync(app.Db, ownerId, id, ct);
    }

    private Task DeleteAsync(string ownerId, string id, CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        var row = await ReadAsync(tx, ownerId, id, ct, locked: true);
        if (row.Str("ownerId") != ownerId || row.Bool("managed")) throw Forbidden();
        if (row.Str("status") == "disconnecting") throw Conflict("Disconnect is in progress");
        if (row.Str("kind") is "strava" or "endurain")
        {
            var unresolved = await tx.OneAsync("""
                SELECT 1 FROM sync_records WHERE (source_id=$1 OR destination_id=$1)
                AND status NOT IN ('completed','migrated') LIMIT 1
                """, [id], ct);
            if (unresolved is not null)
                throw Conflict("Resolve unfinished imports before deleting this connection. You can disconnect it instead.");
        }
        if (row.Obj("config").Str("auth") is "device" or "oauth" && row.Str("status") != "disconnected")
            throw Conflict("Disconnect this account before deleting it");

        // Preserve the foreign key for immutable history and duplicate prevention.
        var count = await tx.ExecuteAsync("""
            UPDATE connections SET name='Deleted connection',deleted_at=now(),status='disconnected',
              visibility='private',config='{}',revision=revision+1,access_revision=access_revision+1,updated_at=now()
            WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
            """, [id, ownerId], ct);
        if (count == 0) throw NotFound();
        await tx.ExecuteAsync("DELETE FROM credentials WHERE connection_id=$1", [id], ct);
        await tx.ExecuteAsync("DELETE FROM access_grants WHERE connection_id=$1", [id], ct);
        await tx.AuditAsync(ownerId, "connection.deleted", id, ct: ct);
    }, ct);
}
