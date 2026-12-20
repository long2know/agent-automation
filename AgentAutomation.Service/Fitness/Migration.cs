using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    private const int MaxMigrationRows = 100000;
    private sealed class MigrationResult(int duplicates, bool dryRun)
    {
        public int Processed { get; set; }
        public int Pending { get; set; }
        public int Ambiguous { get; set; }
        public int Duplicates { get; set; } = duplicates;
        public bool DryRun { get; } = dryRun;
    }

    private static string? LegacyId(JsonNode? value) => NumericId(value) ?? Uuid(StringValue(value));

    private static JsonObject? LegacyActivity(string id, JsonObject source, bool desktopPending)
    {
        // The desktop checkpoint has enough metadata to finish an import, but no start time.
        if (source["start"] == null && !desktopPending) return null;
        var activity = new JsonObject { ["stravaId"] = id };
        foreach (var field in new[] { "title", "start", "trainer", "description", "distance", "duration", "elevation" })
            if (source[field] is { } value) activity[field] = value.DeepClone();
        if ((source["type"] ?? source["sport"]) is { } sport) activity["type"] = sport.DeepClone();
        try { return Schema.Parse(activity["start"] == null ? "pendingActivity" : "activity", activity); }
        catch (AppError error) when (error.Code == "invalid")
        {
            // Older files can have incomplete metadata but still contain authoritative import evidence.
            return null;
        }
    }

    private static JsonObject LegacyRecord(string id, JsonNode? raw, bool processed)
    {
        var item = raw as JsonObject ?? new JsonObject();
        var source = item["activity"] as JsonObject ?? item;
        var mismatch = item["stravaId"] != null && LegacyId(item["stravaId"]) != id ||
            source["stravaId"] != null && LegacyId(source["stravaId"]) != id;
        var invalidEvidence = false;

        string? Evidence(Func<JsonNode?, string?> parse, params string[] aliases)
        {
            string? result = null;
            foreach (var alias in aliases)
            {
                if (item[alias] is not { } field) continue;
                var value = parse(field);
                if (value == null || result != null && result != value)
                {
                    invalidEvidence = true;
                    return null;
                }
                result = value;
            }
            return result;
        }

        var remoteId = Evidence(LegacyId, "activityId", "endurainActivityId", "endurainId");
        var jobId = Evidence(LegacyId, "jobId", "ingestionJobId");
        var current = jobId == null ? null : $"/api/v1/jobs/{jobId}";
        var legacy = jobId == null ? null : $"/api/v1/activities/ingestion-jobs/{jobId}";
        string? JobRoute(JsonNode? field)
        {
            if (jobId == null || StringValue(field) is not string path) return null;
            // Desktop routes are relative to /api/v1. Never follow a URL supplied in a state file.
            if (!path.StartsWith("/api/v1/", StringComparison.Ordinal)) path = "/api/v1" + path;
            path = Regex.Replace(path, @"[0-9a-fA-F-]{36}\z", match => match.Value.ToLowerInvariant());
            return path == current || path == legacy ? path : null;
        }
        var route = item["jobRoute"] == null && item["jobPath"] == null ? current : Evidence(JobRoute, "jobRoute", "jobPath");
        static string? Unquote(JsonNode? field)
        {
            var text = StringValue(field);
            return text is { Length: > 1 } && text[0] == '"' && text[^1] == '"' ? text[1..^1] : text;
        }
        var key = Evidence(Unquote, "idempotencyKey", "uploadKey") ?? "";
        var validKey = key.StartsWith($"strava-{id}-", StringComparison.Ordinal) &&
            Regex.IsMatch(key, @"\A[a-zA-Z0-9_.-]{1,200}\z");
        var activity = LegacyActivity(id, source, !processed && validKey && item["uploadKey"] != null);
        var label = StringValue(item["title"] ?? item["name"]);
        var title = activity.Text("title") ?? (label is { Length: > 0 and <= 500 } ? label : $"Strava activity {id}");
        var status = "needs_reconciliation";
        if (processed) status = "migrated";
        else if (!mismatch && !invalidEvidence && (key.Length == 0 || validKey))
        {
            if (Uuid(jobId) != null && route == current) status = "awaiting_import";
            else if (jobId == null && Uuid(remoteId) != null) status = "verify_activity";
        }

        // Project an allowlist; desktop credentials and arbitrary history payloads never enter storage.
        return J.Object(new
        {
            strava_id = id,
            title,
            activity = mismatch ? null : activity,
            activity_id = mismatch ? null : remoteId,
            job_id = jobId,
            job_route = route,
            idempotency_key = validKey ? key : ImportKey(id),
            status
        });
    }

    private static IEnumerable<string> Claims(JsonObject row)
    {
        if (row.Text("job_id") is string job) yield return $"job:{job}";
        if (row.Text("activity_id") is string activity) yield return $"activity:{activity}";
    }

    internal static (Dictionary<string, JsonObject> Records, int Duplicates) ParseState(byte[] bytes)
    {
        static AppError InvalidState() => Invalid("Check the processed Strava IDs, pending imports and state.json structure");
        JsonObject state;
        try
        {
            var text = StrictUtf8.GetString(bytes);
            state = JsonNode.Parse(text.TrimStart('\uFEFF'), documentOptions: StrictJson) as JsonObject ?? throw InvalidState();
        }
        catch (Exception error) when (error is JsonException or DecoderFallbackException)
        {
            throw Invalid("Upload a valid UTF-8 state.json file");
        }
        if (!state.ContainsKey("processedStravaIds") && !state.ContainsKey("pendingImports") ||
            state.ContainsKey("processedStravaIds") && state["processedStravaIds"] is not JsonArray { Count: <= MaxMigrationRows } ||
            state.ContainsKey("pendingImports") && state["pendingImports"] is not JsonObject ||
            state.ContainsKey("history") && state["history"] is not JsonArray { Count: <= MaxMigrationRows })
            throw InvalidState();
        if (state["lastRun"] != null && !IsInstant(state["lastRun"])) throw InvalidState();
        var history = new Dictionary<string, JsonObject>();
        foreach (var item in state.Arr("history").OfType<JsonObject>())
            if (NumericId(item["stravaId"]) is string id) history[id] = item;
        var records = new Dictionary<string, JsonObject>();
        var duplicates = 0;
        foreach (var raw in state.Arr("processedStravaIds"))
        {
            var id = NumericId(raw) ?? throw InvalidState();
            if (records.ContainsKey(id)) duplicates++;
            else records[id] = LegacyRecord(id, history.GetValueOrDefault(id), true);
        }
        if (state["pendingImports"] is JsonObject pending)
        {
            foreach (var (id, raw) in pending)
            {
                if (NumericId(id) == null) throw InvalidState();
                if (records.ContainsKey(id)) duplicates++;
                else records[id] = LegacyRecord(id, raw, false);
                if (records.Count > MaxMigrationRows)
                    throw Invalid("Split large state files into batches of at most 100,000 activities");
            }
        }

        var seen = new Dictionary<string, JsonObject>();
        foreach (var row in records.Values)
        {
            foreach (var claim in Claims(row))
            {
                if (seen.TryAdd(claim, row)) continue;
                seen[claim]["status"] = "needs_reconciliation";
                row["status"] = "needs_reconciliation";
            }
        }
        return (records, duplicates);
    }

    private static async Task MergeExistingAsync(Db tx, Accounts scope, Dictionary<string, JsonObject> records,
        MigrationResult result, CancellationToken ct)
    {
        static void CheckInactive(JsonObject row)
        {
            if (row.Bool("active")) throw Conflict("Finish active synchronization before importing this history");
        }
        string[] Incoming(string field) => records.Values.Select(row => row.Text(field)).OfType<string>().ToArray();
        var stored = await tx.QueryAsync($"""
            SELECT r.id,r.source_account,r.strava_id,r.status,r.file_hash,lower(r.job_id) AS job_id,
              lower(r.activity_id) AS activity_id,
              EXISTS(SELECT 1 FROM executions e WHERE e.id=r.execution_id AND e.owner_id=r.owner_id
                AND e.finished_at IS NULL) AS "bool:active"
            FROM sync_records r WHERE r.owner_id=$1 AND r.destination_account=$2 AND
              ((r.source_account=$3 AND r.strava_id{tx.InList("$4", "text")})
                OR lower(r.job_id){tx.InList("$5", "text")}
                OR lower(r.activity_id){tx.InList("$6", "text")})
            ORDER BY r.id {tx.Lock("FOR UPDATE OF r")}
            """, [scope.OwnerId, scope.DestinationAccount, scope.SourceAccount, records.Keys.ToArray(),
                Incoming("job_id"), Incoming("activity_id")], ct);
        var claims = records.Values.SelectMany(record => Claims(record).Select(key => (key, record)))
            .ToLookup(entry => entry.key, entry => entry.record);
        var quarantine = new HashSet<string>();
        foreach (var row in stored)
        {
            var same = row.Str("source_account") == scope.SourceAccount ? records.GetValueOrDefault(row.Str("strava_id")) : null;
            var status = row.Str("status");
            var final = status is "completed" or "migrated";
            foreach (var key in Claims(row))
            {
                foreach (var claim in claims[key])
                {
                    if (ReferenceEquals(claim, same)) continue;
                    claim["status"] = "needs_reconciliation";
                    if (final || status == "needs_reconciliation") continue;
                    CheckInactive(row);
                    quarantine.Add(row.Str("id"));
                }
            }
            if (same == null) continue;
            CheckInactive(row);
            // A local discovery without a remote attempt must not override historical evidence.
            var beforeUpload = row["activity_id"] == null && row["job_id"] == null &&
                (row["file_hash"] == null || status == "upload_rejected") &&
                status is not ("uploading" or "needs_reconciliation" or "import_failed");
            if (beforeUpload && !final) continue;
            if (!final && status != "needs_reconciliation" &&
                (same.Str("status") is "migrated" or "needs_reconciliation" ||
                 same["job_id"] != null && same.Text("job_id") != row.Text("job_id") ||
                 same["activity_id"] != null && same.Text("activity_id") != row.Text("activity_id")))
                quarantine.Add(row.Str("id"));
            else
                result.Duplicates++;
            records.Remove(row.Str("strava_id"));
        }
        result.Ambiguous += quarantine.Count;
        if (quarantine.Count > 0 && !result.DryRun)
            await tx.ExecuteAsync($"""
                UPDATE sync_records SET status='needs_reconciliation',updated_at=now(),
                  error='Conflicting historical import evidence; verify the destination'
                WHERE owner_id=$1 AND id{tx.InList("$2")}
                """, [scope.OwnerId, quarantine.ToArray()], ct);
    }

    private static Task<List<JsonObject>> InsertHistoryAsync(Db tx, Accounts scope, JsonObject[] batch, CancellationToken ct)
    {
        // SQLite needs a WHERE clause to distinguish the upsert from a SELECT join condition.
        var rows = tx.Sql("""
            jsonb_to_recordset($6::jsonb) AS r(strava_id text,title text,activity jsonb,activity_id text,
              job_id text,job_route text,idempotency_key text,status text)
            """, """
            (SELECT value->>'strava_id' AS strava_id,value->>'title' AS title,value->>'activity' AS activity,
              value->>'activity_id' AS activity_id,value->>'job_id' AS job_id,value->>'job_route' AS job_route,
              value->>'idempotency_key' AS idempotency_key,value->>'status' AS status
              FROM json_each($6)) AS r WHERE true
            """);
        return tx.QueryAsync($"""
            INSERT INTO sync_records(owner_id,source_account,destination_account,source_id,destination_id,
              strava_id,title,activity,activity_id,job_id,job_route,idempotency_key,status,error)
            SELECT $1,$2,$3,$4,$5,strava_id,title,activity,activity_id,job_id,job_route,idempotency_key,status,
              CASE WHEN status='needs_reconciliation' THEN 'Verify the previous import in Endurain' END
            FROM {rows}
            ON CONFLICT(owner_id,source_account,destination_account,strava_id) DO UPDATE SET
              status=excluded.status,source_id=excluded.source_id,destination_id=excluded.destination_id,
              activity=coalesce(excluded.activity,sync_records.activity),
              title=CASE WHEN excluded.activity IS NULL THEN sync_records.title ELSE excluded.title END,
              activity_id=excluded.activity_id,job_id=excluded.job_id,job_route=excluded.job_route,
              idempotency_key=excluded.idempotency_key,error=excluded.error,updated_at=now()
            WHERE sync_records.job_id IS NULL AND sync_records.activity_id IS NULL
              AND (sync_records.file_hash IS NULL OR sync_records.status='upload_rejected')
              AND sync_records.status NOT IN ('completed','migrated','uploading','needs_reconciliation','import_failed')
            RETURNING status
            """, [scope.OwnerId, scope.SourceAccount, scope.DestinationAccount, scope.SourceId, scope.DestinationId, J.Array(batch)], ct);
    }

    private async Task<JsonObject> MigrateStateAsync(string ownerId, string sourceId, string destinationId,
        byte[] bytes, bool dryRun, CancellationToken ct)
    {
        var source = await app.Connections.GetAsync(ownerId, sourceId, "strava", ct);
        var destination = await app.Connections.GetAsync(ownerId, destinationId, "endurain", ct);
        CheckSource(source);
        var scope = AccountScope(ownerId, source, destination);
        var (records, duplicates) = ParseState(bytes);
        return await app.Db.TransactionAsync(async tx =>
        {
            var result = new MigrationResult(duplicates, dryRun);
            await LockAccountsAsync(tx, scope, ct);
            await MergeExistingAsync(tx, scope, records, result, ct);
            foreach (var batch in records.Values.Chunk(1000))
            {
                ct.ThrowIfCancellationRequested();
                IReadOnlyList<JsonObject> inserted = dryRun ? batch : await InsertHistoryAsync(tx, scope, batch, ct);
                result.Duplicates += batch.Length - inserted.Count;
                foreach (var row in inserted)
                {
                    switch (row.Str("status"))
                    {
                        case "migrated": result.Processed++; break;
                        case "needs_reconciliation": result.Ambiguous++; break;
                        default: result.Pending++; break;
                    }
                }
            }
            var response = J.Object(result);
            if (!dryRun) await tx.AuditAsync(ownerId, "fitness.migrated", sourceId, response.With(new { destinationId }), ct);
            return response;
        }, ct);
    }
}
