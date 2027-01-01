namespace AgentAutomation;

internal sealed partial class Fitness
{
    private sealed record Candidate(string StravaId, string Title, bool HasFile, JsonObject? Activity,
        JsonObject? Previous = null, bool Restaged = false, string? CursorStart = null, bool CanDownload = false);
    private sealed record Batch(List<Candidate> Items, Dictionary<string, JsonObject> Receipts);

    private static string? StopReason(JsonObject previous, Accounts scope, JsonObject input, string executionId)
    {
        var status = previous.Str("status");
        var final = status is "completed" or "migrated";
        if (final && !input.Bool("updateExisting")) return "skipped";
        if (previous.Bool("running") && previous.Text("execution_id") != executionId) return "in_progress";
        if (status == "import_failed") return "import_failed";
        if (previous.Str("source_id") != scope.SourceId || status == "needs_reconciliation" ||
            final && previous["activity_id"] == null) return "needs_reconciliation";
        return null;
    }

    private static string Preview(Candidate candidate, Accounts scope, JsonObject input, string executionId)
    {
        if (candidate.Previous is { } previous)
        {
            if (StopReason(previous, scope, input, executionId) is string stop) return stop;
            if (previous.Str("status") == "uploading") return "needs_reconciliation";
            if (previous.Str("status") == "upload_rejected" && !candidate.Restaged) return "upload_rejected";
            if (previous["activity_id"] != null) return "pending_metadata";
            if (previous["job_id"] != null) return "awaiting_import";
        }
        return candidate.HasFile ? "ready" : candidate.CanDownload ? "download_on_sync" : "needs_file";
    }

    private async Task<List<JsonObject>> SelectedAsync(Connection source, string id, CancellationToken ct)
    {
        try { return [await ReadSourceAsync(source, id, ct)]; }
        catch (AppError error) when (error.Code == "not_found")
        {
            // A saved import can be resumed even if the source is no longer available.
            return [];
        }
    }

    private async Task<List<Candidate>> PlanAsync(RunContext ctx, Connection source, Accounts scope,
        JsonObject input, string? selectedId)
    {
        var count = input.Int("count", 20);
        var (bounds, incremental) = await IncrementalRangeAsync(ctx, scope, input);
        var discovered = selectedId == null
            ? await DiscoverAsync(source, input, bounds, ctx.Ct, incremental ? null : count)
            : await SelectedAsync(source, selectedId, ctx.Ct);
        string[] ids = selectedId != null ? [selectedId] : discovered.Select(item => item.Str("stravaId")).ToArray();
        var db = app.Db;
        var metadata = db.Sql("activity - 'description' - '_sync'", "json_remove(activity,'$.description','$._sync')");
        var prior = await db.QueryAsync($"""
            SELECT strava_id,title,source_id,execution_id,status,activity_id,job_id,
              {metadata} AS "json:activity",activity->'_sync'->>'version' AS file_version,{RunningExecution(db)}
            FROM sync_records r WHERE owner_id=$1 AND source_account=$2 AND destination_account=$3
              AND (strava_id{db.InList("$4", "text")} OR ($5 AND source_id=$6 AND (
                status IN ('awaiting_import','imported','updating_metadata','uploading','refreshing_metadata','verify_activity')
                OR (status IN ('failed','needs_authorization') AND (activity_id IS NOT NULL OR job_id IS NOT NULL))
                OR (status IN ('needs_file','needs_metadata','needs_authorization','failed','upload_rejected')
                  AND EXISTS (SELECT 1 FROM activity_files f WHERE f.owner_id=$1 AND f.source_id=$6
                    AND f.strava_id=r.strava_id AND f.expires_at>now()
                    AND (r.status<>'upload_rejected' OR CAST(f.created_at AS text)<>r.activity->'_sync'->>'version')))
              ))) ORDER BY updated_at,id
            """, [scope.OwnerId, scope.SourceAccount, scope.DestinationAccount, ids, selectedId == null, source.Id], ctx.Ct);
        var previous = prior.ToDictionary(row => row.Str("strava_id"));
        var available = await db.QueryAsync($"""
            SELECT strava_id,CAST(created_at AS text) AS version FROM activity_files
            WHERE owner_id=$1 AND source_id=$2 AND expires_at>now() AND strava_id{db.InList("$3", "text")}
            """, [scope.OwnerId, source.Id, ids.Union(previous.Keys).ToArray()], ctx.Ct);
        var files = available.ToDictionary(row => row.Str("strava_id"), row => row.Str("version"));

        var website = source.Config.Str("auth") == "web";
        var candidates = new List<Candidate>();
        var deferred = new List<Candidate>();
        // Backlogs run oldest first; overlap updates and previously reported blockers come last.
        if (incremental) discovered.Reverse();
        foreach (var activity in discovered)
        {
            var id = activity.Str("stravaId");
            previous.Remove(id, out var record);
            var hasFile = files.TryGetValue(id, out var version);
            var restaged = hasFile && record.Text("file_version") is string old && version != old;
            var item = new Candidate(id, activity.Str("title"), hasFile, activity, record, restaged,
                input.Bool("incremental") ? activity.Str("start") : null, website);
            if (incremental && record != null)
            {
                var reason = StopReason(record, scope, input, ctx.Id);
                if (reason == "skipped") continue;
                var status = record.Str("status");
                if (reason != null || status is "completed" or "migrated" ||
                    status == "upload_rejected" && !restaged || status == "needs_file" && !hasFile)
                {
                    deferred.Add(item);
                    continue;
                }
            }
            candidates.Add(item);
        }

        var pending = new List<Candidate>();
        var inRange = ActivityFilter(input, DateRange(input));
        var filtered = HasSportFilter(input) || input["after"] != null || input["before"] != null || input["days"] != null;
        foreach (var (id, record) in previous)
        {
            if (record.Str("source_id") != scope.SourceId) continue;
            var activity = record["activity"] as JsonObject;
            if (activity == null ? filtered : !inRange(activity)) continue;
            var hasFile = files.TryGetValue(id, out var version);
            pending.Add(new(id, record.Str("title"), hasFile, activity, record,
                record.Str("status") == "upload_rejected" && hasFile && record.Text("file_version") != version,
                CanDownload: website));
        }
        if (selectedId != null && candidates.Count == 0 && pending.Count == 0) throw NotFound();
        return pending.Concat(candidates).Concat(deferred).Take(count).ToList();
    }

    private static string OutcomeKey(RunContext ctx, string id) => $"fitness:{ctx.Key}:item:{id}";

    private static JsonObject CheckpointItem(Candidate item)
    {
        var result = J.Object(new { item.StravaId, item.Title, item.HasFile });
        if (item.CursorStart != null) result["cursorStart"] = item.CursorStart;
        // Untimed desktop metadata stays on the import record, not in a discovery snapshot.
        if (item.Activity?["start"] != null)
        {
            var metadata = item.Activity.Copy();
            metadata.Remove("description");
            metadata.Remove("_sync");
            result["activity"] = metadata;
        }
        return result;
    }

    private static Candidate RestoreCandidate(JsonNode? node)
    {
        if (node is not JsonObject item || StringValue(item["stravaId"]) is not string id || NumericId(id) == null ||
            StringValue(item["title"]) is not { Length: > 0 and <= 500 } title ||
            item.ContainsKey("cursorStart") && !IsInstant(item["cursorStart"]) ||
            item.ContainsKey("activity") && item["activity"] is not JsonObject ||
            item["hasFile"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
            throw Conflict("Invalid synchronization checkpoint");
        var activity = item["activity"] is JsonObject saved ? Schema.Parse("activity", saved.With(new { description = "" })) : null;
        if (activity != null && activity.Str("stravaId") != id) throw Conflict("Invalid synchronization checkpoint");
        return new(id, title, item.Bool("hasFile"), activity, CursorStart: item.Text("cursorStart"));
    }

    private async Task<Batch> ExecutionPlanAsync(RunContext ctx, Connection source, Accounts scope,
        JsonObject input, string? selectedId)
    {
        var key = $"fitness:{ctx.Key}:plan";
        var prior = await ctx.LoadAsync(key);
        if (prior == null)
        {
            var items = await PlanAsync(ctx, source, scope, input, selectedId);
            // Freeze the ordered batch, not the file bytes, private descriptions or mutable claim state.
            await ctx.SaveAsync(key, J.Object(new { scope.SourceId, scope.DestinationId, items = items.Select(CheckpointItem) }));
            return new(items, []);
        }
        if (prior is not JsonObject plan || StringValue(plan["sourceId"]) != source.Id ||
            StringValue(plan["destinationId"]) != scope.DestinationId || plan["items"] is not JsonArray saved ||
            saved.Count > input.Int("count", 20))
            throw Conflict("Saved synchronization plan no longer matches this step");
        var restored = saved.Select(RestoreCandidate).ToList();
        if (selectedId != null && (restored.Count != 1 || restored[0].StravaId != selectedId))
            throw Conflict("Saved synchronization plan no longer matches this step");
        var keys = restored.Select(item => OutcomeKey(ctx, item.StravaId)).ToArray();
        if (keys.Distinct().Count() != keys.Length) throw Conflict("Invalid synchronization checkpoint");
        var rows = await app.Db.QueryAsync($"""
            SELECT c.key,c.value FROM checkpoints c JOIN executions e ON e.id=c.execution_id
            WHERE e.id=$1 AND e.owner_id=$2 AND c.key{app.Db.InList("$3", "text")}
            """, [ctx.Id, scope.OwnerId, keys], ctx.Ct);
        var receipts = new Dictionary<string, JsonObject>();
        foreach (var row in rows)
        {
            if (row["value"] is not JsonObject outcome || StringValue(outcome["stravaId"]) is not string id ||
                NumericId(id) == null || OutcomeKey(ctx, id) != row.Str("key") || StringValue(outcome["title"]) == null ||
                StringValue(outcome["status"]) == null || outcome.ContainsKey("activityId") &&
                (StringValue(outcome["activityId"]) is not string remote || NumericId(remote) == null && Uuid(remote) == null))
                throw Conflict("Invalid synchronization checkpoint");
            receipts[id] = outcome.Copy();
        }
        return new(restored, receipts);
    }
}
