namespace AgentAutomation;

internal sealed class AgentPolicy
{
    public const string Delegate = "agent.delegate";
    private const int MaxDepth = 4;
    private static readonly string[] SearchOrder = ["brave", "searxng", "azure"];
    private readonly AgentProfile[] lineage;
    private readonly Dictionary<string, JsonObject> bindings = new();
    private readonly JsonArray definitions = [];
    public JsonArray Grants { get; }
    public string WebSearch { get; }

    private AgentPolicy(AgentProfile[] lineage, JsonArray grants, string webSearch)
    {
        this.lineage = lineage;
        Grants = grants;
        WebSearch = webSearch;
    }

    public static bool IsSearch(string name) => name is "search.brave" or "search.searxng" or "search.azure";

    private static bool Same(JsonNode? tool, JsonNode? grant) =>
        tool.Text("name") == grant.Text("name") && tool.Text("connectionId") == grant.Text("connectionId");

    private static bool MatchesModel(JsonObject tool, JsonObject model)
    {
        var sameProvider = tool.Text("connectionId") == model.Str("providerId");
        if (tool["supportedModels"] is not null)
            return sameProvider && tool.Strings("supportedModels").Contains(model.Str("model"));
        return tool.Str("name") != "search.azure" || sameProvider;
    }

    private static JsonObject? Intersect(JsonObject grant, AgentProfile[] parents)
    {
        var effective = grant.Copy();
        foreach (var parent in parents)
        {
            var matching = parent.Agent.Arr("tools").Where(item => Same(grant, item)).ToList();
            if (matching.Count != 1 || matching[0] is not JsonObject limit
                || limit.Str("mode") == "deny" || effective.Str("mode") == "deny") return null;
            if (limit.Str("mode") == "read" || effective.Str("mode") == "read") effective["mode"] = "read";
            else if (limit.Str("mode") == "ask") effective["mode"] = "ask";
            if (limit["constraints"] is not JsonObject { Count: > 0 } constraints) continue;
            if (effective["constraints"] is JsonObject { Count: > 0 } child && !JsonNode.DeepEquals(child, constraints))
                return null;
            effective["constraints"] = constraints.Copy();
        }
        return effective;
    }

    private static (JsonArray Grants, string Search) Permissions(AgentProfile profile, AgentProfile[] parents, string? requested)
    {
        if (profile.Agent.Int("maxToolCalls") == 0) return ([], "off");
        var permissions = profile.Agent.Arr("tools").OfType<JsonObject>()
            .Where(g => g.Str("name") != Delegate).Select(g => Intersect(g, parents)).OfType<JsonObject>().ToList();
        // Select by explicit grants, not discovery order or provider availability. Never switch on quota.
        var eligible = permissions.Where(grant =>
        {
            var name = grant.Str("name");
            if (!IsSearch(name)) return true;
            if (grant.Str("mode") is not ("allow" or "ask") || permissions.Count(g => Same(grant, g)) != 1) return false;
            return (name == "search.azure") == (grant["connectionId"] is not null);
        }).ToList();
        var search = SearchOrder.FirstOrDefault(provider => (requested is null || requested == provider)
            && eligible.Any(g => g.Str("name") == $"search.{provider}")) ?? "off";
        return (J.Array(eligible.Where(g => !IsSearch(g.Str("name")) || g.Str("name") == $"search.{search}")), search);
    }

    private async Task<JsonObject?> DelegationAsync(RunContext ctx)
    {
        var profile = lineage[^1];
        if (lineage.Length >= MaxDepth || profile.Agent.Int("maxToolCalls") == 0) return null;
        var allowed = profile.Agent.Strings("delegates").Where(id =>
            lineage.All(p => p.Id != id && p.Agent.Strings("delegates").Contains(id))).ToList();
        string? prompt = null;
        foreach (var grant in lineage.SelectMany(p => p.Agent.Arr("tools")).Where(g => g.Str("name") == Delegate))
        {
            if (grant.Text("connectionId") is not null || grant.Str("mode") is "deny" or "read") return null;
            if (grant?["constraints"] is not JsonObject constraints) continue;
            foreach (var (key, value) in constraints)
            {
                if (value is not JsonValue scalar || !scalar.TryGetValue<string>(out var required)) return null;
                if (key == "agentId") allowed.RemoveAll(id => id != required);
                else if (key == "prompt" && (prompt is null || prompt == required)) prompt = required;
                else return null;
            }
        }
        if (allowed.Count == 0) return null;
        var db = ctx.App.Db;
        var enabled = db.Sql("(config->>'enabled')::boolean", "json_type(config,'$.enabled')='true'");
        var rows = await db.QueryAsync($"""
            SELECT id,config->>'name' AS name FROM agents
            WHERE owner_id=$1 AND id {db.InList("$2")} AND {enabled} ORDER BY id
            """, [ctx.OwnerId, allowed.ToArray()], ctx.Ct);
        if (rows.Count == 0) return null;
        var promptSchema = J.Object(new { type = "string", minLength = 1, maxLength = 64000 });
        if (prompt is not null) promptSchema["const"] = prompt;
        return J.Object(new
        {
            name = Delegate,
            description = $"Ask an authorized agent for help. Available agents: {AgentBudget.Json(rows)}",
            effect = "communicate",
            inputSchema = new
            {
                type = "object",
                properties = new
                {
                    agentId = new { type = "string", @enum = rows.Select(r => r.Str("id")) },
                    prompt = promptSchema
                },
                required = new[] { "agentId", "prompt" },
                additionalProperties = false
            },
            outputSchema = new JsonObject()
        });
    }

    public static async Task<AgentPolicy> DiscoverAsync(RunContext ctx, AgentProfile profile, AgentProfile[] parents, string? requested)
    {
        var (grants, search) = Permissions(profile, parents, requested);
        var policy = new AgentPolicy([.. parents, profile], grants, search);
        var found = await ctx.App.Tools.DiscoverAsync(ctx.OwnerId, grants, ct: ctx.Ct);
        var permissions = grants.OfType<JsonObject>().ToList();
        var duplicates = permissions.GroupBy(g => g.Str("name")).Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet();
        JsonArray connections = duplicates.Count == 0 ? [] : await ctx.App.Connections.ListAsync(ctx.OwnerId, ct: ctx.Ct);
        foreach (var tool in found.OfType<JsonObject>())
        {
            var index = permissions.FindIndex(g => Same(tool, g));
            if (index < 0 || !tool.Bool("agentAllowed", true)) continue;
            var mode = permissions[index].Str("mode");
            if (mode == "deny" || mode == "read" && tool.Str("effect") != "read") continue;
            // Bind aliases to the position in the versioned grant, independent of remote discovery order.
            var actual = tool.Str("name");
            var multiple = duplicates.Contains(actual);
            var name = multiple ? $"{actual}__{index + 1}" : actual;
            if (actual == Delegate || !policy.bindings.TryAdd(name, tool)) throw Invalid("Ambiguous agent tool name");
            var description = tool.Str("description");
            if (multiple && connections.FirstOrDefault(c => c.Str("id") == tool.Text("connectionId")) is { } connection)
                description += $" Connection: {connection.Str("name")}";
            policy.definitions.Add(J.Object(new
            {
                name,
                description,
                effect = tool.Str("effect"),
                inputSchema = tool.Obj("inputSchema"),
                outputSchema = tool.Obj("outputSchema")
            }));
        }
        if (await policy.DelegationAsync(ctx) is { } delegateTool)
        {
            policy.bindings.Add(Delegate, delegateTool);
            policy.definitions.Add(delegateTool);
        }
        Schema.Safe(policy.definitions);
        return policy;
    }

    public JsonArray Offered(JsonObject model, bool allowSearch)
    {
        // A spent search slot does not revoke a fulfilled skill, but a different model may lack it.
        lineage[^1].CheckSkills(bindings.Values.Where(t => MatchesModel(t, model)));
        return J.Array(definitions.Where(definition =>
        {
            var tool = bindings[definition.Str("name")];
            return (allowSearch || !IsSearch(tool.Str("name"))) && MatchesModel(tool, model);
        }));
    }

    public JsonArray HistoryTools(JsonArray messages, JsonArray offered)
    {
        var previous = messages.Where(m => m.Str("role") == "assistant")
            .SelectMany(m => m.Arr("calls")).Select(c => c.Str("name")).ToHashSet();
        previous.ExceptWith(offered.Select(t => t.Str("name")));
        return J.Array(definitions.Where(t => previous.Contains(t.Str("name"))));
    }

    public JsonObject Bind(JsonObject call, JsonObject model)
    {
        if (!bindings.TryGetValue(call.Str("name"), out var tool) || !MatchesModel(tool, model)) throw Forbidden();
        var name = tool.Str("name");
        var input = call.Obj("input");
        if (name == Delegate)
        {
            try
            {
                if (input.Count != 2) throw Invalid("Expected two arguments");
                input = Schema.Parse("chat", input.Copy());
            }
            catch (AppError) { throw Invalid("Invalid delegation arguments from the model"); }
        }
        var native = name != Delegate && tool.Text("connectionKind") != "mcp";
        if (!Schema.Matches(tool.Obj("inputSchema"), input, native))
            throw name == Delegate ? Forbidden() : Invalid("Invalid tool arguments from the model");
        var approval = lineage.Any(p => p.Agent.Arr("tools").Any(g => Same(tool, g) && g.Str("mode") == "ask"));
        var result = J.Object(new { name, input, approval });
        if (tool.Text("connectionId") is { } connectionId) result["connectionId"] = connectionId;
        return result;
    }
}
