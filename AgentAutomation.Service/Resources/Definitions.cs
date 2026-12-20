namespace AgentAutomation;

internal sealed class Definitions(App app) : IRoutes
{
    private const string Metadata = "id,owner_id AS \"ownerId\",created_at AS \"createdAt\",updated_at AS \"updatedAt\"";
    private const string Columns = Metadata + ",config,version";
    private const string MemoryColumns = Metadata + ",text,agent_id AS \"agentId\",automation_id AS \"automationId\"";

    public void Map(RouteGroupBuilder api)
    {
        foreach (var kind in new[] { "agent", "skill" })
        {
            var group = api.MapGroup($"/{kind}s");
            group.MapGet("", (HttpContext ctx, CancellationToken ct) =>
            {
                var page = ctx.Page();
                return PageAsync($"""
                    SELECT {Columns} FROM {kind}s WHERE owner_id=$1 AND config->>'name' {app.Db.Like} $2
                    ORDER BY updated_at DESC,id
                    """, [ctx.OwnerId(), $"%{page.Q}%"], page, ct);
            });
            group.MapGet("/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            {
                var row = await app.Db.OneAsync($"SELECT {Columns} FROM {kind}s WHERE owner_id=$1 AND id=$2",
                    [ctx.OwnerId(), Api.Id(id)], ct) ?? throw NotFound();
                return Versioned(ctx, row);
            });
            group.MapGet("/{id}/versions", (HttpContext ctx, string id, CancellationToken ct) =>
                PageAsync($"""
                    SELECT {kind}_id AS id,owner_id AS "ownerId",created_at AS "createdAt",created_at AS "updatedAt",
                      config,version FROM {kind}_versions
                    WHERE owner_id=$1 AND {kind}_id=$2 ORDER BY version DESC
                    """, [ctx.OwnerId(), Api.Id(id)], ctx.Page(), ct));
            group.MapPost("", async (HttpContext ctx, CancellationToken ct) =>
            {
                var row = await SaveAsync(kind, ctx.OwnerId(), await ctx.BodyAsync(), Guid.NewGuid().ToString(), null, ct);
                return Results.Json(Versioned(ctx, row), statusCode: StatusCodes.Status201Created);
            });
            group.MapPut("/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            {
                var version = VersionTag(ctx.Request.Headers.IfMatch.ToString());
                var row = await SaveAsync(kind, ctx.OwnerId(), await ctx.BodyAsync(), Api.Id(id), version, ct);
                return Versioned(ctx, row);
            });
            group.MapDelete("/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            {
                await DeleteAsync(kind, ctx.OwnerId(), Api.Id(id), ct);
                return Results.NoContent();
            });
        }

        api.MapGet("/memory", (HttpContext ctx, CancellationToken ct) =>
        {
            var page = ctx.Page();
            return app.Db.PageAsync($"""
                SELECT {MemoryColumns} FROM memory WHERE owner_id=$1 AND text {app.Db.Like} $2
                ORDER BY updated_at DESC,id
                """, [ctx.OwnerId(), $"%{page.Q}%"], page, ct);
        });
        api.MapGet("/memory/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            await app.Db.OneAsync($"SELECT {MemoryColumns} FROM memory WHERE owner_id=$1 AND id=$2",
                [ctx.OwnerId(), Api.Id(id)], ct) ?? throw NotFound());
        api.MapPost("/memory", async (HttpContext ctx, CancellationToken ct) =>
        {
            var saved = await SaveMemoryAsync(ctx.OwnerId(), await ctx.BodyAsync(), null, ct);
            return Results.Json(saved, statusCode: StatusCodes.Status201Created);
        });
        api.MapPut("/memory/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
            await SaveMemoryAsync(ctx.OwnerId(), await ctx.BodyAsync(), Api.Id(id), ct));
        api.MapDelete("/memory/{id}", async (HttpContext ctx, string id, CancellationToken ct) =>
        {
            var changed = await app.Db.ExecuteAsync("DELETE FROM memory WHERE owner_id=$1 AND id=$2",
                [ctx.OwnerId(), Api.Id(id)], ct);
            if (changed == 0) throw NotFound();
            return Results.NoContent();
        });
    }

    private async Task<JsonObject> SaveMemoryAsync(string ownerId, JsonObject body, string? id, CancellationToken ct)
    {
        var input = Schema.Parse("memory", body);
        Schema.Safe(input);
        // Both scope references have composite foreign keys including owner_id.
        var sql = id is null
            ? "INSERT INTO memory(owner_id,agent_id,automation_id,text) VALUES($1,$2,$3,$4)"
            : "UPDATE memory SET agent_id=$2,automation_id=$3,text=$4,updated_at=now() WHERE owner_id=$1 AND id=$5";
        object?[] args = [ownerId, input.Text("agentId"), input.Text("automationId"), input.Str("text")];
        return await app.Db.OneAsync($"{sql} RETURNING {MemoryColumns}", id is null ? args : [.. args, id], ct)
            ?? throw NotFound();
    }

    private static JsonObject Resource(JsonObject row)
    {
        var config = row.Obj("config");
        row.Remove("config");
        return config.With(row);
    }

    private static JsonObject Versioned(HttpContext ctx, JsonObject row)
    {
        ctx.Response.Headers.ETag = $"\"{row.Int("version")}\"";
        return Resource(row);
    }

    private async Task<JsonObject> PageAsync(string sql, object?[] args, PageRequest page, CancellationToken ct)
    {
        var result = await app.Db.PageAsync(sql, args, page, ct);
        result["items"] = new JsonArray(result.Arr("items").OfType<JsonObject>().Select(Resource).ToArray());
        return result;
    }

    private static int VersionTag(string value)
    {
        if (value.Length == 0) throw new AppError(428, "version_required", "Supply the original version in If-Match");
        if (value.Length is < 3 or > 12 || value[0] != '"' || value[^1] != '"' || value[1] == '0' ||
            !int.TryParse(value.AsSpan(1, value.Length - 2), NumberStyles.None, CultureInfo.InvariantCulture, out var version))
            throw Invalid("If-Match must be a quoted version number");
        return version;
    }

    private async Task<JsonObject> SaveAsync(string kind, string ownerId, JsonObject body, string id, int? version, CancellationToken ct)
    {
        var config = Schema.Parse(kind, body);
        Schema.Safe(config);
        if (config["outputSchema"] is JsonObject output) Schema.Validate(output);
        if (kind == "agent")
        {
            // An otherwise unchanged agent can still be disabled after a grant is revoked.
            var prior = version.HasValue && !config.Bool("enabled")
                ? await app.Db.OneAsync("SELECT config FROM agents WHERE owner_id=$1 AND id=$2 AND version=$3",
                    [ownerId, id, version], ct)
                : null;
            if (prior is null || !JsonNode.DeepEquals(prior.Obj("config").With(new { enabled = false }), config))
                await ValidateAgentAsync(ownerId, config, ct);
        }

        return await app.Db.TransactionAsync(async tx =>
        {
            if (kind == "agent") await LockGraphAsync(tx, ownerId, ct);
            var sql = version.HasValue
                ? $"UPDATE {kind}s SET version=version+1,config=$3,updated_at=now() WHERE owner_id=$1 AND id=$2 AND version=$4"
                : $"INSERT INTO {kind}s(owner_id,id,config) VALUES($1,$2,$3)";
            var row = await tx.OneAsync($"{sql} RETURNING {Columns}",
                version.HasValue ? [ownerId, id, config, version] : [ownerId, id, config], ct);
            if (row is null)
            {
                if (await tx.OneAsync($"SELECT 1 FROM {kind}s WHERE owner_id=$1 AND id=$2", [ownerId, id], ct) is null)
                    throw NotFound();
                throw new AppError(412, "stale_version", $"This {kind} has changed. Reopen it before saving.");
            }
            if (kind == "agent") await AssignAsync(tx, ownerId, id, config, ct);
            var next = row.Int("version");
            await tx.ExecuteAsync($"INSERT INTO {kind}_versions(owner_id,{kind}_id,version,config) VALUES($1,$2,$3,$4)",
                [ownerId, id, next, config], ct);
            await tx.AuditAsync(ownerId, $"{kind}.{(version.HasValue ? "updated" : "created")}", id,
                J.Object(new { version = next }), ct);
            return row;
        }, ct);
    }

    private async Task ValidateAgentAsync(string ownerId, JsonObject config, CancellationToken ct)
    {
        foreach (var key in new[] { "model", "fallback" })
            if (config[key] is JsonObject model) await app.Connections.VerifyModelAsync(ownerId, model, ct: ct);
        var skills = config.Strings("skillIds");
        if (skills.Distinct().Count() != skills.Length) throw Invalid("Select each skill once");
        var tools = config.Arr("tools");
        if (tools.Select(tool => (tool.Str("name"), tool.Text("connectionId"))).Distinct().Count() != tools.Count)
            throw Invalid("Each operation and connection must have a single permission");
        var required = tools.Select(tool => tool.Text("connectionId")).OfType<string>().ToHashSet();
        if (required.Count == 0) return;
        required.ExceptWith((await app.Connections.ListAsync(ownerId, ct: ct)).Select(item => item.Str("id")));
        if (required.Count != 0) throw NotFound();
    }

    // Serialize edits to the entire delegation graph, even those touching disjoint nodes.
    private static Task LockGraphAsync(Db tx, string ownerId, CancellationToken ct) =>
        tx.OneAsync($"SELECT id FROM users WHERE id=$1 {tx.Lock()}", [ownerId], ct);

    private static async Task AssignAsync(Db tx, string ownerId, string id, JsonObject config, CancellationToken ct)
    {
        var delegates = config.Strings("delegates");
        if (delegates.Length > 0)
        {
            var selected = $"id {tx.InList("$3")}";
            var edge = tx.Sql("(t.config->'delegates') ? a.id::text",
                "a.id IN (SELECT value FROM json_each(t.config,'$.delegates'))");
            var graph = await tx.OneAsync($"""
                WITH RECURSIVE targets AS (
                  SELECT id,config FROM agents WHERE owner_id=$1 AND {selected}
                  UNION
                  SELECT a.id,a.config FROM agents a JOIN targets t ON {edge} WHERE a.owner_id=$1
                ) SELECT CAST(count(*) FILTER (WHERE {selected}) AS int) AS found,
                  EXISTS(SELECT 1 FROM targets WHERE id=$2) AS {tx.Sql("cycle", "\"bool:cycle\"")} FROM targets
                """, [ownerId, id, delegates], ct);
            if (graph.Bool("cycle")) throw Invalid("Agent delegation cannot form a cycle");
            if (graph.Int("found") != delegates.Length) throw Invalid("Select distinct agents you own");
        }
        await tx.ExecuteAsync("DELETE FROM agent_tools WHERE agent_id=$1", [id], ct);
        await tx.ExecuteAsync("DELETE FROM agent_skills WHERE owner_id=$1 AND agent_id=$2", [ownerId, id], ct);
        var skills = config.Strings("skillIds");
        if (skills.Length > 0)
            await tx.ExecuteAsync($"""
                INSERT INTO agent_skills(owner_id,agent_id,skill_id)
                SELECT $1,$2,{tx.Sql("unnest($3::uuid[])", "value FROM json_each($3)")}
                """, [ownerId, id, skills], ct);

        var tools = config.Arr("tools");
        if (tools.Count == 0) return;
        var rows = tx.Sql("""
            SELECT $1,name,"connectionId",mode,COALESCE(constraints,'{}'::jsonb)
            FROM jsonb_to_recordset($2::jsonb) AS x(name text,"connectionId" uuid,mode text,constraints jsonb)
            """, """
            SELECT $1,value->>'name',value->>'connectionId',value->>'mode',COALESCE(value->'constraints','{}')
            FROM json_each($2)
            """);
        await tx.ExecuteAsync($"INSERT INTO agent_tools(agent_id,name,connection_id,mode,constraints) {rows}", [id, tools], ct);
    }

    private Task DeleteAsync(string kind, string ownerId, string id, CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        if (kind == "agent")
        {
            await LockGraphAsync(tx, ownerId, ct);
            var delegated = tx.Sql("config->'delegates' ? $2::text", "$2 IN (SELECT value FROM json_each(config,'$.delegates'))");
            var step = tx.Sql("spec->'steps' @> jsonb_build_array(jsonb_build_object('agentId',$2::text))",
                "EXISTS(SELECT 1 FROM json_each(spec,'$.steps') WHERE value->>'agentId'=$2)");
            var reference = await tx.OneAsync($"""
                SELECT 1 FROM agents WHERE owner_id=$1 AND {delegated}
                UNION ALL SELECT 1 FROM automations WHERE owner_id=$1 AND {step}
                UNION ALL SELECT 1 FROM executions WHERE owner_id=$1 AND status IN ('queued','running','approval','waiting')
                  AND {step} LIMIT 1
                """, [ownerId, id], ct);
            if (reference is not null) throw Conflict("Remove references to this agent and finish active runs first");
        }
        var changed = await tx.ExecuteAsync($"DELETE FROM {kind}s WHERE owner_id=$1 AND id=$2", [ownerId, id], ct);
        if (changed == 0) throw NotFound();
        await tx.AuditAsync(ownerId, $"{kind}.deleted", id, ct: ct);
    }, ct);
}
