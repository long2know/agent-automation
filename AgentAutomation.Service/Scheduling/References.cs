namespace AgentAutomation;

internal sealed partial class Scheduler
{
    private static JsonObject ParseAutomation(JsonObject body)
    {
        Schema.Safe(body);
        return Schema.Parse("automation", body);
    }

    private async Task CheckConnectionsAsync(string ownerId, JsonObject spec, CancellationToken ct)
    {
        var connections = new HashSet<string>();
        var channels = new HashSet<string>();
        var models = new HashSet<(string, string)>();
        if (spec.Obj("notification").Text("channelId") is { } channelId) channels.Add(channelId);
        foreach (var step in spec.Arr("steps").OfType<JsonObject>())
        {
            if (step.Text("connectionId") is { } connection) connections.Add(connection);
            if (step.Text("channelId") is { } channel) channels.Add(channel);
            if (step["model"] is JsonObject model && models.Add((model.Str("providerId"), model.Str("model"))))
                await app.Connections.VerifyModelAsync(ownerId, model, ct: ct);
            // Tool arguments can also be templates, which the workflow resolves and authorizes at dispatch.
            if (step["input"]?["destinationId"] is JsonValue target && target.TryGetValue<string>(out var text)
                && Guid.TryParseExact(text, "D", out var destination)) connections.Add(destination.ToString());
        }
        if (connections.Count == 0 && channels.Count == 0) return;
        var allowed = (await app.Connections.ListAsync(ownerId, ct: ct))
            .ToDictionary(row => row.Str("id"), row => row.Str("kind"));
        if (connections.Any(id => !allowed.ContainsKey(id))) throw NotFound();
        foreach (var channel in channels)
        {
            if (!allowed.TryGetValue(channel, out var kind)) throw NotFound();
            if (kind != "webhook") throw Invalid("Choose a notification channel");
        }
    }

    private static async Task CheckAgentsAsync(Db tx, string ownerId, JsonObject spec, CancellationToken ct)
    {
        var steps = spec.Arr("steps").Where(s => s.Str("kind") == "agent")
            .Select(s => new { agent = s.Str("agentId"), conversation = s.Text("conversationId"), session = s.Str("session") })
            .ToArray();
        if (steps.Length == 0) return;
        if (steps.Any(s => s.session == "conversation" && s.conversation == null))
            throw Invalid("Choose a conversation to continue");
        var references = tx.Sql(
            "jsonb_to_recordset($2::jsonb) AS ref(agent uuid,conversation uuid)",
            "(SELECT value->>'agent' AS agent,value->>'conversation' AS conversation FROM json_each($2)) ref");
        var matches = await tx.OneAsync($"""
            SELECT count(*) AS n FROM {references}
            JOIN agents a ON a.id=ref.agent AND a.owner_id=$1
            LEFT JOIN conversations c ON c.id=ref.conversation AND c.owner_id=$1 AND c.agent_id=a.id
            WHERE ref.conversation IS NULL OR c.id IS NOT NULL
            """, [ownerId, J.Node(steps)], ct);
        if (matches.Int("n") != steps.Length) throw NotFound();
    }

    private static async Task CheckDependencyAsync(Db tx, string ownerId, string id, string afterId, CancellationToken ct)
    {
        var ancestors = await tx.QueryAsync("""
            WITH RECURSIVE predecessors AS (
              SELECT id,after_id FROM automations WHERE owner_id=$1 AND id=$2
              UNION
              SELECT a.id,a.after_id FROM automations a JOIN predecessors p ON p.after_id=a.id
              WHERE a.owner_id=$1
            ) SELECT id FROM predecessors
            """, [ownerId, afterId], ct);
        if (ancestors.Count == 0) throw NotFound();
        if (ancestors.Any(row => row.Str("id") == id)) throw Invalid("Automation dependencies cannot form a cycle");
    }
}
