using System.Security.Cryptography;
using System.Text.Encodings.Web;

namespace AgentAutomation;

internal sealed partial class Tools
{
    private static readonly JsonSerializerOptions WireJson = new(J.Options) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static readonly JsonObject Identifier = J.Object(new { type = "string", format = "uuid" });

    private sealed record PreparedTool(JsonObject Definition, bool NeedsApproval, JsonObject Details,
        List<string> Secrets, Func<RunContext, Task<JsonNode?>> Execute);

    private static JsonObject ParseCall(JsonObject request, bool direct)
    {
        var flag = direct ? "dryRun" : "approval";
        if (request.Any(pair => pair.Key is not ("name" or "connectionId" or "input") && pair.Key != flag) ||
            request["name"]?.GetValueKind() != JsonValueKind.String ||
            request.Str("name").Trim().Length is < 1 or > 120 ||
            request.ContainsKey("connectionId") && !Schema.Matches(Identifier, request["connectionId"], native: true) ||
            request.ContainsKey(flag) && request[flag]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False) ||
            request["input"] is not JsonObject input || input.Any(pair => pair.Key.Length is < 1 or > 120))
            throw Invalid("Invalid tool request");
        Schema.Safe(input);
        var call = request.Copy();
        call["name"] = request.Str("name").Trim();
        if (request.Text("connectionId") is { } id) call["connectionId"] = Api.Id(id);
        return call;
    }

    // Before opening a remote session only the name and binding are known. MCP always has admin effect.
    private static JsonObject? GrantFor(JsonArray grants, string name, string? connectionId, JsonObject? definition = null)
    {
        if (!definition.Bool("agentAllowed", true)) return null;
        var matches = grants.OfType<JsonObject>()
            .Where(g => g.Str("name") == name && g.Text("connectionId") == connectionId).Take(2).ToArray();
        if (matches.Length != 1) return null;
        var grant = matches[0];
        if (grant.Str("mode") is not ("ask" or "allow") &&
            !(grant.Str("mode") == "read" && definition.Text("effect") == "read")) return null;
        if (grant["constraints"] is not (null or JsonObject)) return null;
        if (name == "fitness.syncActivities" && !Schema.Matches(Identifier, grant["constraints"]?["destinationId"], native: true))
            return null;
        return grant;
    }

    private async Task<T> WithToolAsync<T>(string ownerId, JsonObject call, JsonArray? grants, CancellationToken ct,
        Func<PreparedTool, Task<T>> use)
    {
        ct.ThrowIfCancellationRequested();
        var name = call.Str("name");
        var id = call.Text("connectionId");
        if (name.StartsWith("mcp.", StringComparison.Ordinal))
        {
            if (id == null || grants != null && GrantFor(grants, name, id) == null) throw Forbidden();
            var server = await app.Connections.GetAsync(ownerId, id, "mcp", ct);
            if (!Enabled(server, name)) throw Forbidden();
            return await WithMcpAsync(server, ct, async catalog =>
            {
                if (!catalog.TryGetValue(name, out var remote)) throw NotFound();
                var prepared = await PrepareAsync(ownerId, call, grants, remote.Definition, server, ct, remote.Execute);
                return await use(prepared);
            });
        }

        if (!Registry().TryGetValue(name, out var definition)) throw NotFound();
        if (grants != null && GrantFor(grants, name, id, definition) == null) throw Forbidden();
        var kind = definition.Text("connectionKind");
        if ((id == null) != (kind == null)) throw Invalid("Check the tool's connection");
        var connection = id == null ? null : await app.Connections.GetAsync(ownerId, id, kind, ct);
        if (connection != null) definition = Bind(definition, connection.Public);
        return await use(await PrepareAsync(ownerId, call, grants, definition, connection, ct));
    }

    private async Task<PreparedTool> PrepareAsync(string ownerId, JsonObject call, JsonArray? grants,
        JsonObject definition, Connection? connection, CancellationToken ct,
        Func<JsonObject, Task<JsonNode?>>? remote = null)
    {
        var name = definition.Str("name");
        var input = call.Obj("input");
        var grant = grants == null ? null : GrantFor(grants, name, definition.Text("connectionId"), definition);
        if (grants != null && grant == null) throw Forbidden();
        if (grant?["constraints"] is JsonObject constraints)
        {
            foreach (var (key, value) in constraints)
                if (!input.TryGetPropertyValue(key, out var argument) || !JsonNode.DeepEquals(argument, value))
                    throw Forbidden();
        }
        if (!Schema.Matches(definition.Obj("inputSchema"), input, native: remote == null))
            throw Invalid("Tool input does not match its schema");

        // Approvals and recovery compare the supplied arguments, not defaults applied by the connector.
        var normalized = remote == null ? Schema.ToolInput(name, input) : input;
        var effect = definition.Str("effect");
        var details = J.Object(new { effect, input, connectionId = connection?.Id });
        var secrets = new List<string>();
        if (connection != null)
        {
            secrets.AddRange(ConnectionSecrets(connection));
            details["connection"] = connection.Name;
            details["revision"] = connection.AccessRevision;
        }
        if (remote != null)
            details["contract"] = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(definition, WireJson)));
        if (name.StartsWith("search.", StringComparison.Ordinal) && app.Config.Search.BraveApiKey is { } braveKey)
            secrets.Add(braveKey);
        if (connection?.Kind == "strava" && normalized.Text("destinationId") is { } destinationId)
        {
            var destination = await app.Connections.GetAsync(ownerId, Api.Id(destinationId), "endurain", ct);
            details["destination"] = destination.Name;
            details["destinationRevision"] = destination.AccessRevision;
            secrets.AddRange(ConnectionSecrets(destination));
        }
        if (connection?.Kind == "endurain" && normalized.Text("sourceId") is { } sourceId)
        {
            var source = await app.Connections.GetAsync(ownerId, Api.Id(sourceId), "strava", ct);
            details["source"] = source.Name;
            details["sourceRevision"] = source.AccessRevision;
            secrets.AddRange(ConnectionSecrets(source));
        }
        if (name == "automations.run")
        {
            details["automation"] = await app.Db.OneAsync(
                "SELECT name,CAST(updated_at AS text) AS revision FROM automations WHERE owner_id=$1 AND id=$2",
                [ownerId, normalized.Str("automationId")], ct) ?? throw NotFound();
        }
        Schema.Safe(details, secrets);
        var needsApproval = call.Bool("approval") || grant.Text("mode") == "ask" || effect is "delete" or "admin";
        return new(definition, needsApproval, details, secrets, ctx => remote != null
            ? remote(input)
            : NativeAsync(ctx, call.With(new { input = normalized }), connection));
    }
}
