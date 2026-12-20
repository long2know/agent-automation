namespace AgentAutomation;

internal sealed partial class Connections
{
    private sealed record ManagedProvider(string Kind, string Name, JsonObject Config);

    private IEnumerable<ManagedProvider> GrantedProviders(string uid, bool admin)
    {
        bool Allowed(string[] users) => users.Length == 0 ? admin : users.Contains($"authentik:{uid}", StringComparer.Ordinal);
        if (app.Config.Azure is { } azure && Allowed(azure.Users))
            yield return new("azure", "Azure OpenAI (managed)", azure.Config);
        if (app.Config.Ollama is { } ollama && Allowed(ollama.Users))
            yield return new("ollama", "Ollama (managed)", ollama.Config);
    }

    private JsonObject ManagedCredentials(Connection connection, string uid, bool admin)
    {
        if (connection.Visibility != "private") throw Forbidden();
        var provider = GrantedProviders(uid, admin).FirstOrDefault(p => p.Kind == connection.Kind) ?? throw Forbidden();
        if (!JsonNode.DeepEquals(connection.Config, provider.Config))
            throw Conflict("The managed provider configuration changed; sign in again");
        return connection.Kind == "azure" && app.Config.Azure is { } azure
            ? new JsonObject { ["apiKey"] = azure.ApiKey }
            : new JsonObject();
    }

    public Task SyncManagedAsync(Actor actor, CancellationToken ct)
    {
        var active = GrantedProviders(actor.Uid, actor.Admin).ToArray();
        // Preserve each owner's connection IDs across revocation and regrant. Neither
        // the operator key nor the private Ollama endpoint is part of the stored config.
        return app.Db.TransactionAsync(async tx =>
        {
            if (active.Length < 2)
                await tx.ExecuteAsync($$"""
                    UPDATE connections SET deleted_at=now(),status='disconnected',config='{}',
                      revision=revision+1,access_revision=access_revision+1,updated_at=now()
                    WHERE owner_id=$1 AND managed AND deleted_at IS NULL AND NOT (kind {{tx.InList("$2", "text")}})
                    """, [actor.Id, active.Select(p => p.Kind).ToArray()], ct);
            if (active.Length == 0) return;
            await tx.ExecuteAsync($"""
                INSERT INTO connections(owner_id,name,kind,config,managed)
                SELECT $1,value->>'name',value->>'kind',value->'config',true
                FROM {tx.Sql("jsonb_array_elements($2::jsonb)", "json_each($2)")} WHERE true
                ON CONFLICT(owner_id,kind) WHERE managed DO UPDATE SET
                  config=excluded.config,revision=connections.revision+1,access_revision=connections.access_revision+1,
                  updated_at=now(),deleted_at=NULL,last_success=NULL,status='unverified'
                WHERE connections.deleted_at IS NOT NULL OR NOT ({tx.JsonEqual("connections.config", "excluded.config")})
                """, [actor.Id, J.Node(active)], ct);
        }, ct);
    }
}
