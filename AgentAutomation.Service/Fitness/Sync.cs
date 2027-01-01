namespace AgentAutomation;

internal sealed partial class Fitness
{
    private const string UncertainUpload = "Upload acceptance is unknown; verify the original import in Endurain";
    private static AppError ReplacementRequired() =>
        new(422, "upload_rejected", "Supply a corrected, different activity file");

    private sealed class ImportState(JsonObject saved, string status)
    {
        public string Id { get; } = saved.Str("id");
        public string StravaId { get; } = saved.Str("strava_id");
        public string SourceId { get; } = saved.Str("source_id");
        public int Attempts { get; } = saved.Int("attempts") + 1;
        public string Title { get; set; } = saved.Str("title");
        public string Status { get; set; } = status;
        public string Key { get; set; } = saved.Str("idempotency_key");
        public string? Hash { get; set; } = saved.Text("file_hash");
        public string? ActivityId { get; set; } = saved.Text("activity_id");
        public string? JobId { get; set; } = saved.Text("job_id");
        public string? Route { get; set; } = saved.Text("job_route");
        public JsonObject? Activity { get; set; } = saved["activity"] as JsonObject;
        public JsonObject? Checkpoint { get; set; } = saved["checkpoint"] as JsonObject;
    }

    private static JsonObject Outcome(Candidate item, string status, string? activityId = null)
    {
        var result = J.Object(new { item.StravaId, item.Title, status });
        if (activityId != null) result["activityId"] = activityId;
        return result;
    }

    private Task<(ImportState? State, JsonObject? Outcome)> ClaimAsync(RunContext ctx, Accounts scope,
        JsonObject input, Candidate item, bool metadataOnly) =>
        ctx.WhileLeasedAsync<(ImportState?, JsonObject?)>(async tx =>
        {
            await LockAccountsAsync(tx, scope, ctx.Ct);
            object?[] key = [scope.OwnerId, scope.SourceAccount, scope.DestinationAccount, item.StravaId];
            if (!metadataOnly && item.Previous == null)
            {
                await tx.ExecuteAsync("""
                    INSERT INTO sync_records(owner_id,source_account,destination_account,strava_id,
                      source_id,destination_id,idempotency_key,title,activity,status)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'discovered')
                    ON CONFLICT(owner_id,source_account,destination_account,strava_id) DO NOTHING
                    """, [.. key, scope.SourceId, scope.DestinationId, ImportKey(item.StravaId), item.Title, item.Activity], ctx.Ct);
            }
            var activity = tx.Sql("activity - '_sync'", "json_remove(activity,'$._sync')");
            var row = await tx.OneAsync($"""
                SELECT id,source_id,execution_id,strava_id,title,activity_id,job_id,job_route,idempotency_key,
                  file_hash,status,attempts,{activity} AS "json:activity",activity->'_sync' AS "json:checkpoint",
                  {RunningExecution(tx)}
                FROM sync_records r WHERE owner_id=$1 AND source_account=$2 AND destination_account=$3
                  AND strava_id=$4 {tx.Lock()}
                """, key, ctx.Ct);
            if (row == null || metadataOnly && row["activity_id"] == null)
                throw Conflict("Link an existing Endurain activity first");
            if (StopReason(row, scope, input, ctx.Id) is string reason)
                return (null, Outcome(item, reason, row.Text("activity_id")));
            var status = row.Str("status");
            if (status == "uploading")
            {
                await tx.ExecuteAsync("""
                    UPDATE sync_records SET status='needs_reconciliation',error=$3,updated_at=now()
                    WHERE owner_id=$1 AND id=$2
                    """, [scope.OwnerId, row.Str("id"), UncertainUpload], ctx.Ct);
                return (null, Outcome(item, "needs_reconciliation"));
            }
            if (input.Bool("updateExisting") && row["activity_id"] != null &&
                status is not ("migrated" or "verify_activity" or "awaiting_import")) status = "refreshing_metadata";
            if (status == "migrated") status = "verify_activity";
            await tx.ExecuteAsync("""
                UPDATE sync_records SET execution_id=$3,automation_id=$4,destination_id=$5,attempts=attempts+1,
                  updated_at=now(),error=NULL,status=$6 WHERE owner_id=$1 AND id=$2
                """, [scope.OwnerId, row.Str("id"), ctx.Id, ctx.AutomationId, scope.DestinationId, status], ctx.Ct);
            return (new ImportState(row, status), null);
        });

    private static async Task PersistAsync(Db db, RunContext ctx, ImportState row, string status, string? error = null)
    {
        var activity = row.Checkpoint != null && status != "completed"
            ? (row.Activity ?? new JsonObject()).With(new { _sync = row.Checkpoint })
            : row.Activity;
        // Attempts fence late responses, even after another worker claims the same execution ID.
        var count = await db.ExecuteAsync("""
            UPDATE sync_records SET status=$5,title=$6,activity=$7,job_id=$8,job_route=$9,
              activity_id=$10,file_hash=$11,error=$12,idempotency_key=$14,updated_at=now(),
              completed_at=CASE WHEN $5='completed' THEN now() ELSE completed_at END
            WHERE owner_id=$1 AND id=$2 AND execution_id=$3 AND attempts=$4 AND status=$13
            """, [ctx.OwnerId, row.Id, ctx.Id, row.Attempts, status, row.Title, activity, row.JobId, row.Route,
                row.ActivityId, row.Hash, error, row.Status, row.Key]);
        if (count == 0) throw Conflict("Synchronization ownership changed; reload the saved record");
    }

    private static async Task SaveRecordAsync(RunContext ctx, ImportState row, string status, string? error = null)
    {
        // Fence every dispatch with the current execution lease. Acknowledgments must remain
        // durable even when cancellation races with an already dispatched operation.
        if (status is "uploading" or "updating_metadata")
            await ctx.WhileLeasedAsync(tx => PersistAsync(tx, ctx, row, status, error));
        else
            await PersistAsync(ctx.App.Db, ctx, row, status, error);
        row.Status = status;
    }

    private async Task<JsonObject> FinishAsync(RunContext ctx, ImportState row, Candidate item, Accounts scope, JsonObject input)
    {
        var result = Outcome(item with { Title = row.Title }, "completed", row.ActivityId);
        await app.Db.TransactionAsync(async tx =>
        {
            await PersistAsync(tx, ctx, row, "completed");
            // Receipt, watermark and retention change atomically with verified completion.
            await tx.ExecuteAsync("INSERT INTO checkpoints(execution_id,key,value) VALUES($1,$2,$3)",
                [ctx.Id, OutcomeKey(ctx, item.StravaId), result]);
            if (input.Bool("incremental") && item.CursorStart != null)
                await AdvanceCursorAsync(tx, ctx, scope, input, DateTimeOffset.Parse(item.CursorStart, CultureInfo.InvariantCulture));
            if (row.Checkpoint == null) return;
            var archiveDays = row.Checkpoint.Int("archiveDays");
            object?[] args = [ctx.OwnerId, row.SourceId, row.StravaId, row.Checkpoint.Str("version")];
            const string where = "owner_id=$1 AND source_id=$2 AND strava_id=$3 AND CAST(created_at AS text)=$4";
            if (archiveDays > 0)
                await tx.ExecuteAsync($"UPDATE activity_files SET expires_at={ArtifactExpiry(tx, "$5")} WHERE {where}", [.. args, archiveDays]);
            else
                await tx.ExecuteAsync($"DELETE FROM activity_files WHERE {where}", args);
        });
        return result;
    }

    private async Task<ImportJob> UploadOriginalAsync(RunContext ctx, Connection source, Endurain target,
        JsonObject input, ImportState row)
    {
        Task<JsonObject?> StagedAsync() => app.Db.OneAsync("""
            SELECT filename,bytes,activity,CAST(created_at AS text) AS version FROM activity_files
            WHERE owner_id=$1 AND source_id=$2 AND strava_id=$3 AND expires_at>now()
            """, [ctx.OwnerId, row.SourceId, row.StravaId], ctx.Ct);
        var rejected = row.Status == "upload_rejected";
        var original = await StagedAsync();
        if (original == null && source.Config.Str("auth") == "web" && !rejected)
        {
            await DownloadWebOriginalAsync(source, row.StravaId, ctx.Ct);
            original = await StagedAsync();
        }
        if (original == null)
            throw new AppError(422, "needs_file", "Metadata only: supply the original exported activity file");
        var version = original.Str("version");
        if (rejected && (row.Hash == null || row.Checkpoint == null || row.Checkpoint.Text("version") == version))
            throw ReplacementRequired();
        var activity = source.Config.Str("auth") == "oauth"
            ? await ReadSourceAsync(source, row.StravaId, ctx.Ct)
            : Schema.Parse("activity", original.Obj("activity"));
        if (activity.Str("stravaId") != row.StravaId) throw Ambiguous("The supplied recording belongs to another source activity");
        if (!rejected) await SaveRecordAsync(ctx, row, "converting");
        var file = ActivityFiles.Prepare(original.Str("filename"), original.Bytes("bytes"), activity, app.Config.UploadBytes);
        var hash = Hash(file.Bytes);
        if (rejected && row.Hash == hash) throw ReplacementRequired();
        if (!rejected && row.Hash != null && row.Hash != hash)
            throw Ambiguous("The file changed after the initial import attempt");
        await ctx.EventAsync("fitness.file", $"Prepared {file.Format} activity file", J.Object(new { recordId = row.Id }));

        // Only a definitive refusal and a new revision with different bytes constitute a new operation.
        if (rejected) row.Key = ImportKey(row.StravaId);
        row.Activity = activity;
        row.Title = activity.Str("title");
        row.Hash = hash;
        row.Checkpoint = J.Object(new { version, mappings = input.Obj("mappings"), archiveDays = input.Int("archiveDays") });
        await SaveRecordAsync(ctx, row, "uploading");
        ctx.Ct.ThrowIfCancellationRequested();
        var job = await target.UploadAsync(file, row.Key, ctx.Ct);
        row.JobId = job.Id;
        row.Route = job.Route;
        row.Checkpoint["pollAfter"] = app.Now.ToUnixTimeMilliseconds() + job.RetryAfter * 1000L;
        await SaveRecordAsync(ctx, row, "awaiting_import");
        return job;
    }

    private async Task ApplyAsync(RunContext ctx, Connection source, Endurain target, JsonObject input, ImportState row)
    {
        var refresh = row.Status == "refreshing_metadata" || input.Bool("updateExisting") && row.ActivityId != null;
        ImportJob? job = null;
        if (row.ActivityId == null && row.JobId == null)
            job = await UploadOriginalAsync(ctx, source, target, input, row);
        if (row.JobId != null && (row.ActivityId == null || row.Status == "awaiting_import"))
        {
            if (row.Route == null) throw Ambiguous("The saved import job has no validated route");
            var wait = Math.Max(0, Math.Ceiling((row.Checkpoint.Long("pollAfter") - app.Now.ToUnixTimeMilliseconds()) / 1000d));
            var activityId = await target.WaitAsync(job ?? new(row.JobId, row.Route, (int)Math.Min(int.MaxValue, wait)), ctx.Ct);
            if (row.ActivityId != null && row.ActivityId != activityId)
                throw Ambiguous("The saved job returned a different activity");
            row.ActivityId = activityId;
            await SaveRecordAsync(ctx, row, "imported");
        }
        if (row.ActivityId == null) throw Ambiguous("The imported activity was not identified");
        if (row.Status == "verify_activity")
        {
            if (!MatchesSource(await target.GetAsync(row.ActivityId, ctx.Ct), row.StravaId))
                throw Ambiguous("Verify the migrated Endurain activity");
            await SaveRecordAsync(ctx, row, "imported");
        }
        if (row.Activity == null || refresh)
        {
            try { row.Activity = await ReadSourceAsync(source, row.StravaId, ctx.Ct); }
            catch (AppError error) when (error.Code == "not_found")
            {
                throw new AppError(422, "needs_metadata", "Supply source metadata for this imported activity");
            }
            row.Title = row.Activity.Str("title");
            if (refresh && row.Checkpoint != null) row.Checkpoint["mappings"] = input.Obj("mappings").Copy();
        }
        if (row.Activity.Str("stravaId") != row.StravaId) throw Ambiguous("The saved activity has a different Strava identifier");
        await SaveRecordAsync(ctx, row, "updating_metadata");
        ctx.Ct.ThrowIfCancellationRequested();
        await target.MetadataAsync(row.ActivityId, row.Activity, row.Checkpoint?["mappings"] as JsonObject ?? input.Obj("mappings"), ctx.Ct);
    }

    internal static string FailureStatus(string status, Exception error)
    {
        var code = (error as AppError)?.Code;
        if (status == "uploading" && code is not ("upload_rejected" or "authorization_required" or "rate_limited" or "unavailable"))
            return "needs_reconciliation";
        if (code == "upload_rejected" || status == "upload_rejected") return "upload_rejected";
        if (code is "needs_reconciliation" or "import_failed" or "needs_file" or "needs_metadata") return code;
        if (status is "verify_activity" or "awaiting_import" or "refreshing_metadata") return status;
        return code == "authorization_required" ? "needs_authorization" : "failed";
    }

    private async Task<JsonObject> SynchronizeOneAsync(RunContext ctx, Accounts scope, Connection source, Endurain target,
        JsonObject input, Candidate item, bool metadataOnly)
    {
        if (item.Previous is { } prior && StopReason(prior, scope, input, ctx.Id) == "skipped")
            return Outcome(item, "skipped", prior.Text("activity_id"));
        var (row, stopped) = await ClaimAsync(ctx, scope, input, item, metadataOnly);
        if (row == null) return stopped ?? throw Conflict("Missing synchronization claim");
        JsonObject result;
        try
        {
            await ApplyAsync(ctx, source, target, input, row);
            result = await FinishAsync(ctx, row, item, scope, input);
        }
        catch (Exception failure)
        {
            var collision = failure is DbConflict { Constraint: "sync_job_claim" or "sync_activity_claim" };
            var error = collision ? Ambiguous("Another synchronization record already claims this Endurain job or activity") : failure;
            var status = !collision && row.Status == "uploading" && row.JobId != null
                ? "awaiting_import" : FailureStatus(row.Status, error);
            if (status == "awaiting_import" && row.Checkpoint != null && error is AppError { RetryAfter: int delay })
                row.Checkpoint["pollAfter"] = app.Now.ToUnixTimeMilliseconds() + delay * 1000L;
            var message = status == "needs_reconciliation" && row.Status == "uploading" && !collision
                ? UncertainUpload : error is AppError ? error.Message : "Synchronization interrupted; inspect the saved checkpoint";
            await SaveRecordAsync(ctx, row, status, message);
            if (error is not AppError known || known.Retryable || known.Code == "authorization_required") throw;
            await ctx.EventAsync("fitness.error", message, J.Object(new { recordId = row.Id, status }));
            return Outcome(item, status, row.ActivityId);
        }
        await ctx.EventAsync("fitness.completed", "Verified imported activity metadata", J.Object(new { recordId = row.Id }));
        return result;
    }

    private async Task<JsonObject> SyncAsync(RunContext ctx, Connection source, JsonObject input,
        bool preview = false, string? selectedId = null, bool metadataOnly = false)
    {
        if (source.OwnerId != ctx.OwnerId) throw Forbidden();
        CheckSource(source);
        var target = await app.Connections.GetAsync(ctx.OwnerId, input.Str("destinationId"), "endurain", ctx.Ct);
        var scope = AccountScope(ctx.OwnerId, source, target);
        var destination = new Endurain(app, target);
        var dryRun = preview || ctx.DryRun;
        var batch = dryRun
            ? new Batch(await PlanAsync(ctx, source, scope, input, selectedId), [])
            : await ExecutionPlanAsync(ctx, source, scope, input, selectedId);
        if (dryRun && metadataOnly && batch.Items.Any(item => item.Previous?["activity_id"] == null))
            throw Conflict("Link an existing Endurain activity first");
        var syncedCount = 0;
        var skippedCount = 0;
        var errorCount = 0;
        var activities = new JsonArray();
        JsonObject Result() => J.Object(new { syncedCount, skippedCount, errorCount, activities });
        foreach (var item in batch.Items)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            if (dryRun)
            {
                var state = Preview(item, scope, input, ctx.Id);
                activities.Add(Outcome(item, state, item.Previous.Text("activity_id")));
                if (state is "in_progress" or "skipped") skippedCount++;
                else if (state is not ("ready" or "download_on_sync" or "pending_metadata" or "awaiting_import")) errorCount++;
                continue;
            }
            if (!batch.Receipts.TryGetValue(item.StravaId, out var activity))
            {
                try { activity = await SynchronizeOneAsync(ctx, scope, source, destination, input, item, metadataOnly); }
                catch (AppError error) when (error.Retryable || error.Code == "authorization_required")
                {
                    errorCount++;
                    activities.Add(Outcome(item, error.Code == "authorization_required" ? "needs_authorization" : "failed"));
                    throw new ToolFailure(error, Result());
                }
                if (activity.Str("status") != "completed") await ctx.SaveAsync(OutcomeKey(ctx, item.StravaId), activity);
            }
            activities.Add(activity);
            switch (activity.Str("status"))
            {
                case "completed": syncedCount++; break;
                case "in_progress" or "skipped": skippedCount++; break;
                default: errorCount++; break;
            }
        }
        return Result();
    }
}
