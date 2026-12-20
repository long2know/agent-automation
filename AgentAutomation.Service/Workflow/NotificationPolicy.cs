using System.Text.RegularExpressions;

namespace AgentAutomation;

internal static class NotificationPolicy
{
    private const long MaxSafeInteger = 9_007_199_254_740_991;
    private const string SyncInvocation = """
        t.name IN ('fitness.syncActivities','endurain.importActivity','endurain.updateActivity')
        AND t.status IN ('succeeded','partial','failed') AND t.output IS NOT NULL
        """;

    private sealed record Details(List<string> States, string? Health, bool Changed, bool Actionable, bool Authorization,
        long SyncedCount, long ErrorCount, long SkippedCount, string Activities, string Summary);

    public static async Task<Delivery?> CompletionAsync(Db db, JsonObject run, JsonObject spec, string origin, CancellationToken ct)
    {
        var notification = spec["notification"] as JsonObject;
        var policy = notification.Str("policy", "actionable");
        var status = run.Str("status");
        if (run.Bool("dryRun") || policy == "never" || status is not ("succeeded" or "failed" or "cancelled")) return null;

        var ownerId = run.Str("ownerId");
        var executionId = run.Str("id");
        var channelId = notification.Text("channelId");
        var steps = spec.Arr("steps");
        List<JsonObject> syncCalls = [];
        if (steps.Any(step => step.Str("kind") is "tool" or "agent"))
        {
            syncCalls = await db.QueryAsync($"""
                SELECT t.output AS "json:output" FROM tool_invocations t JOIN executions e ON e.id=t.execution_id
                WHERE e.owner_id=$1 AND e.id=$2 AND {SyncInvocation}
                ORDER BY t.created_at,t.key
                """, [ownerId, executionId], ct);
        }
        var details = Describe(steps, run, syncCalls);
        var selected = policy switch
        {
            "success" => status == "succeeded",
            "failure" => status == "failed",
            "changed" => details.Changed,
            "actionable" => details.Actionable,
            "summary" => details.Summary.Length > 0,
            "state" or "always" => true,
            _ => false
        };
        if (!selected) return null;
        if (policy == "state" ||
            policy == "actionable" && (details.Authorization || status == "failed") && details.SyncedCount == 0)
        {
            var prior = await PreviousAsync(db, run, ct);
            var previous = prior == null ? null : Describe(steps, prior, []);
            if (policy == "state")
            {
                if (previous == null || previous.States.SequenceEqual(details.States)) return null;
            }
            else if (previous != null && (previous.Authorization || prior.Bool("authorization")) &&
                     prior.Text("error") == run.Text("error")) return null;
        }
        if (policy == "actionable" && details.SyncedCount > 0 && details.ErrorCount == 0 && status == "succeeded")
        {
            var sent = await db.OneAsync("""
                SELECT 1 FROM notifications WHERE owner_id=$1 AND execution_id=$2 AND status<>'failed'
                AND channel_id IS NOT DISTINCT FROM $3 AND dedup_key NOT LIKE 'approval:%' LIMIT 1
                """, [ownerId, executionId, channelId], ct);
            if (sent != null) return null;
        }
        var message = Render(run, details, origin, policy, notification.Text("template"));
        return new Delivery(ownerId, message, $"finished:{executionId}", executionId, channelId);
    }

    private static Task<JsonObject?> PreviousAsync(Db db, JsonObject run, CancellationToken ct)
    {
        var authorization = db.Sql("""t.output->'activities' @> '[{"status":"needs_authorization"}]'::jsonb""",
            """
            json_type(t.output,'$.activities')='array' AND EXISTS (
              SELECT 1 FROM json_each(t.output,'$.activities') a
              WHERE CASE WHEN a.type='object' THEN a.value->>'status' END='needs_authorization'
            )
            """);
        return db.OneAsync($"""
            SELECT prior.status,prior.result AS "json:result",prior.error,EXISTS (
              SELECT 1 FROM execution_events v WHERE v.execution_id=prior.id
                AND v.type='failed' AND v.data->>'code'='authorization_required'
            ) OR EXISTS (
              SELECT 1 FROM tool_invocations t WHERE t.execution_id=prior.id AND {SyncInvocation}
                AND {authorization}
            ) AS "bool:authorization" FROM executions prior
            WHERE prior.owner_id=$1 AND prior.automation_id=$2 AND prior.id<>$3 AND NOT prior.dry_run
              AND prior.status IN ('succeeded','failed','cancelled')
            ORDER BY prior.created_at DESC,prior.id DESC LIMIT 1
            """, [run.Str("ownerId"), run.Text("automationId"), run.Str("id")], ct);
    }

    private static long Count(JsonNode? value)
    {
        if (value?.GetValueKind() != JsonValueKind.Number) return 0;
        var count = double.Parse(value.ToJsonString(), CultureInfo.InvariantCulture);
        return count is > 0 and <= MaxSafeInteger && double.IsInteger(count) ? (long)count : 0;
    }

    private static string? StringValue(JsonNode? value) =>
        value?.GetValueKind() == JsonValueKind.String ? value.GetValue<string>() : null;

    private static Details Describe(JsonArray steps, JsonObject run, List<JsonObject> syncCalls)
    {
        var result = run["result"];
        var states = new List<string> { run.Str("status") };
        string? health = null;
        var summary = "";
        var changed = false;
        var actionable = run.Str("status") == "failed";
        var authorization = Regex.IsMatch(run.Str("error"),
            @"reauthori[sz]|authori[sz]ation[_ ]required|reconnect|expired (token|credentials)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        foreach (var step in steps)
        {
            var kind = step.Str("kind");
            if (kind == "transform" || kind == "tool" && step.Str("tool") == "fitness.previewSync") continue;
            var value = result is JsonObject outputs && outputs.TryGetPropertyValue(step.Str("id"), out var output)
                ? output : steps.Count == 1 ? result : null;
            if (kind == "agent")
            {
                var text = StringValue(value is JsonObject agent ? agent["summary"] : value);
                if (!string.IsNullOrWhiteSpace(text)) summary = text.Trim();
            }
            if (value is not JsonObject data) continue;
            var healthy = data["healthy"]?.GetValueKind();
            if (healthy is JsonValueKind.True or JsonValueKind.False)
            {
                health = healthy == JsonValueKind.True ? "healthy" : "unhealthy";
                states.Add(health);
            }
            var state = StringValue(data["state"] ?? data["status"]);
            if (state != null) states.Add(state);
            if (state == "needs_authorization" || data["needsAuthorization"]?.GetValueKind() == JsonValueKind.True)
                authorization = true;
            if (data["actionable"]?.GetValueKind() == JsonValueKind.True || healthy == JsonValueKind.False ||
                state is "unhealthy" or "needs_reconciliation" or "failed") actionable = true;
            if (data["changed"]?.GetValueKind() == JsonValueKind.True || Count(data["changedCount"]) > 0) changed = true;
        }

        // A step can copy a sync result, or omit it after a later failure. Count only validated invocations.
        long syncedCount = 0, errorCount = 0, skippedCount = 0;
        var activities = new Dictionary<string, string>();
        foreach (var call in syncCalls)
        {
            if (call["output"] is not JsonObject data) continue;
            syncedCount += Count(data["syncedCount"]);
            errorCount += Count(data["errorCount"]);
            skippedCount += Count(data["skippedCount"]);
            if (data["activities"] is not JsonArray items) continue;
            foreach (var item in items.OfType<JsonObject>())
            {
                var status = StringValue(item["status"]);
                if (status == "needs_authorization") authorization = true;
                if (status is "needs_reconciliation" or "failed") actionable = true;
                if (status == "completed" && StringValue(item["title"]) is { } title &&
                    StringValue(item["stravaId"]) is { } id && Regex.IsMatch(id, @"\A[0-9]{1,24}\z"))
                    activities[id] = title;
            }
        }

        return new Details(states, health, changed || syncedCount > 0, actionable || authorization || syncedCount > 0 || errorCount > 0,
            authorization, syncedCount, errorCount, skippedCount,
            string.Join(", ", activities.Select(pair => $"{pair.Value} (Strava {pair.Key})")), summary);
    }

    private static string Render(JsonObject run, Details details, string origin, string policy, string? template)
    {
        var name = run.Str("name");
        var status = run.Str("status");
        var url = $"{origin}/history/{run.Str("id")}";
        var error = run.Str("error");
        if (error.Length == 0 && details.Authorization) error = "Reauthorize your Strava or Endurain connection.";
        var parts = new List<string>();
        if (details.SyncedCount > 0)
        {
            var activities = details.Activities.Length > 0 ? $": {details.Activities}" : "";
            parts.Add($"Synchronized {details.SyncedCount}{activities}.");
        }
        if (details.ErrorCount > 0)
            parts.Add($"{details.ErrorCount} sync {(details.ErrorCount == 1 ? "error needs" : "errors need")} attention.");
        if (error.Length > 0) parts.Add(error);
        if (status == "failed" || details.ErrorCount > 0 || details.Authorization) parts.Add(url);
        var description = string.Join(" ", parts);
        if (template != null)
        {
            // Do not expose arbitrary tool/provider result paths to notification templates.
            var values = new Dictionary<string, string>
            {
                ["name"] = name,
                ["status"] = status,
                ["executionId"] = run.Str("id"),
                ["url"] = url,
                ["summary"] = details.Summary.Length > 0 ? details.Summary : description,
                ["error"] = error,
                ["syncedCount"] = details.SyncedCount.ToString(CultureInfo.InvariantCulture),
                ["errorCount"] = details.ErrorCount.ToString(CultureInfo.InvariantCulture),
                ["skippedCount"] = details.SkippedCount.ToString(CultureInfo.InvariantCulture),
                ["activities"] = details.Activities
            };
            var custom = Regex.Replace(template, @"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}", match =>
                values.TryGetValue(match.Groups[1].Value, out var value) ? value[..Math.Min(value.Length, 16000)] : match.Value).Trim();
            if (custom.Length > 0) return custom;
        }
        if (policy == "summary") return $"{name}: {details.Summary}";
        if (description.Length > 0) return $"{name}: {description}";
        if (details.Health != null) return $"{name}: {details.Health}";
        if (policy == "actionable") return $"{name}: {(details.Summary.Length > 0 ? details.Summary : "Review required.")} {url}";
        return $"{name}: {status}";
    }
}
