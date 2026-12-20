using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace AgentAutomation.Tests;

public sealed partial class FitnessTests
{
    private static async Task<JsonObject> SingleRecordAsync(TestApp test) =>
        Assert.IsType<JsonObject>(Assert.Single((await ApiAsync(test, HttpMethod.Get, "/fitness/records")).Arr("items")));

    [Fact]
    public void NodeAdvisoryLockIdentityRetainsUnicodeAndEscapesOnlyRequiredCodeUnits()
    {
        const string raw = "\u007f\u0085\u2028\u2029\ue000";
        var destination = Fitness.Identity(Origin, "Trainer🚵");
        var key = Fitness.Identity("owner", "\0\b\t\n\v\f\r\u001f\"\\/🚵\ud800x\udfff" + raw, destination);
        var expected = $$"""["owner","\u0000\b\t\n\u000b\f\r\u001f\"\\/🚵\ud800x\udfff{{raw}}","[\"https://fitness.example.test\",\"Trainer🚵\"]"]""";
        Assert.Equal(Encoding.UTF8.GetBytes(expected), Encoding.UTF8.GetBytes(key));
    }

    [Fact]
    public async Task CompletedNodeRecordWithSupplementaryUnicodeCannotBeUploadedAgain()
    {
        var calls = 0;
        await using var test = await TestApp.CreateAsync(handler: new Handler((_, _) =>
        {
            calls++;
            return Task.FromResult(Reply(new { }, 415));
        }));
        var (source, target) = await AccountsAsync(test, "Trainer🚵");
        const string nodeAccount = """["https://fitness.example.test","Trainer🚵"]""";
        var key = $"strava-{LargeId}-{Guid.NewGuid()}";
        await test.App.Db.ExecuteAsync("""
            INSERT INTO sync_records(owner_id,source_id,destination_id,source_account,destination_account,
              strava_id,title,idempotency_key,status,activity_id,attempts,completed_at)
            VALUES($1,$2,$3,'athlete',$4,$5,'Morning walk',$6,'completed',$7,1,now())
            """, [source.OwnerId, source.Id, target.Id, nodeAccount, LargeId, key, Guid.NewGuid().ToString()]);
        await StageAsync(test, source, Activity);
        var sync = await RunAsync(test, source, "fitness.syncActivities", new { destinationId = target.Id });
        var single = await RunAsync(test, target, "endurain.importActivity", new { sourceId = source.Id, stravaId = LargeId });
        Assert.Equal(0, calls);
        Assert.Equal("succeeded", sync.Str("status"));
        Assert.Equal("succeeded", single.Str("status"));
        var record = Assert.Single(await test.App.Db.QueryAsync("SELECT idempotency_key,attempts FROM sync_records"));
        Assert.Equal(key, record.Str("idempotency_key"));
        Assert.Equal(1, record.Int("attempts"));
    }

    [Fact]
    public async Task IncrementalDiscoveryResumesNodeCursorWithNestedUnicodeAndControlCharacters()
    {
        await using var test = await TestApp.CreateAsync();
        var (source, target) = await AccountsAsync(test, "Trainer🚵", "Athlete\u001f🏃");
        // Node JSON.stringify output, with only the two per-test connection IDs interpolated.
        var legacy = $$"""["Athlete\u001f🏃","[\"https://fitness.example.test\",\"Trainer🚵\"]","{{source.Id}}","{{target.Id}}",31,1767225600000,1769904000000,["ride🚵","walk"],["ski\u001btest","xy"]]""";
        var scope = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(legacy)));
        await test.App.Db.ExecuteAsync("INSERT INTO sync_cursors(owner_id,scope,watermark) VALUES($1,$2,$3)",
            [source.OwnerId, scope, new DateTimeOffset(2026, 1, 11, 0, 0, 0, TimeSpan.Zero)]);
        await StageAsync(test, source, Activity);
        await StageAsync(test, source, Activity.With(new { stravaId = "12", start = "2026-01-12T00:00:00Z" }));
        var preview = await ReadAsync(test, source, "fitness.previewSync", new
        {
            destinationId = target.Id,
            incremental = true,
            overlapHours = 0,
            days = 31,
            after = "2026-01-01T00:00:00Z",
            before = "2026-02-01T00:00:00Z",
            include = new[] { "RIDE🚵", "Walk", "WALK" },
            exclude = new[] { "Ski\u001bTEST", "X\uFEFFY" }
        });
        Assert.Equal("12", Assert.Single(preview.Arr("activities")).Str("stravaId"));
    }

    [Fact]
    public async Task ScheduledImportAndManualRepairShareTheClaimAndOnlyFinishAfterVerifiedMetadata()
    {
        var job = Guid.NewGuid().ToString();
        var id = Guid.NewGuid().ToString();
        var remote = J.Object(new
        {
            id,
            name = "Original",
            private_notes = "Keep this",
            description = "Existing",
            activity_type = "other",
            visibility = "private"
        });
        var refuse = true;
        var uploads = 0;
        var polls = 0;
        var patches = 0;
        string? persistedKey = null;
        string? sentKey = null;
        byte[]? sentFile = null;
        Db? db = null;
        var handler = new Handler(async (request, ct) =>
        {
            Assert.Equal(Origin, request.RequestUri?.GetLeftPart(UriPartial.Authority));
            Assert.Equal("Bearer synthetic-fitness-token", request.Headers.Authorization?.ToString());
            var path = request.RequestUri?.AbsolutePath;
            if (request.Method == HttpMethod.Post && path == "/api/v1/activities/upload")
            {
                uploads++;
                var row = await Assert.IsType<Db>(db).OneAsync("SELECT idempotency_key,status FROM sync_records", ct: ct);
                if (row.Str("status") == "uploading") persistedKey = row.Str("idempotency_key");
                sentKey = Assert.Single(request.Headers.GetValues("Idempotency-Key"));
                var part = Assert.Single(Assert.IsType<MultipartFormDataContent>(request.Content));
                Assert.Equal("file", part.Headers.ContentDisposition?.Name?.Trim('"'));
                sentFile = await part.ReadAsByteArrayAsync(ct);
                return Accepted(job);
            }
            if (request.Method == HttpMethod.Get && path == $"/api/v1/jobs/{job}")
            {
                polls++;
                return Success(job, id);
            }
            Assert.Equal($"/api/v1/activities/{id}", path);
            if (request.Method == HttpMethod.Patch)
            {
                patches++;
                Assert.Equal("\"version-1\"", Assert.Single(request.Headers.IfMatch).ToString());
                if (refuse)
                {
                    remote["private_notes"] = "Keep this and a concurrent edit";
                    return new HttpResponseMessage(HttpStatusCode.PreconditionFailed);
                }
                var patch = Assert.IsType<JsonObject>(JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct)));
                Assert.DoesNotContain("visibility", patch.Select(p => p.Key));
                remote = remote.With(patch);
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            }
            return Reply(remote, etag: "\"version-1\"");
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        db = test.App.Db;
        var (source, target) = await AccountsAsync(test);
        await StageAsync(test, source, Activity);
        var input = new { destinationId = target.Id, mappings = new JsonObject { ["Walk"] = "hike" } };
        var preview = await RunAsync(test, source, "fitness.previewSync", input);
        Assert.Equal("succeeded", preview.Str("status"));
        Assert.Equal(0, uploads);
        Assert.Empty(await db.QueryAsync("SELECT * FROM sync_records"));
        var automation = await ApiAsync(test, HttpMethod.Post, "/automations", J.Object(new
        {
            name = "Nightly",
            type = "sync",
            retryLimit = 0,
            trigger = new { type = "once", at = test.App.Now.AddMinutes(-1).Iso() },
            steps = new[] { new { id = "sync", kind = "tool", tool = "fitness.syncActivities", connectionId = source.Id, input } }
        }), 201);
        await test.App.Scheduler.TickAsync(default);
        var scheduled = await ApiAsync(test, HttpMethod.Get, $"/executions?automationId={automation.Str("id")}");
        var queued = Assert.Single(scheduled.Arr("items"));
        Assert.Equal("schedule", queued.Str("source"));
        Assert.True(await test.App.Scheduler.RunNextAsync("fitness-worker", default));
        var partial = await ApiAsync(test, HttpMethod.Get, $"/executions/{queued.Str("id")}");
        Assert.Equal("failed", partial.Str("status"));
        Assert.Contains(partial.Arr("steps"), step => step.Str("key") == "sync" && step.Str("status") == "partial");
        Assert.Equal(2, patches);
        Assert.Equal(1, polls);
        Assert.StartsWith($"strava-{LargeId}-", persistedKey);
        Assert.Equal($"\"{persistedKey}\"", sentKey);
        Assert.Equal(Encoding.UTF8.GetBytes(Gpx), sentFile);
        var saved = await SingleRecordAsync(test);
        Assert.Equal(id, saved.Str("activityId"));
        Assert.Equal("failed", saved.Str("status"));
        var status = await ReadAsync(test, target, "endurain.getImportStatus", new { jobId = job });
        Assert.Equal(saved.Str("id"), status.Str("id"));
        await ApiAsync(test, HttpMethod.Delete, $"/connections/{source.Id}", status: 409);
        await ApiAsync(test, HttpMethod.Delete, $"/connections/{target.Id}", status: 409);

        refuse = false;
        var resumed = await RunAsync(test, source, "fitness.syncActivities", new { destinationId = target.Id });
        Assert.Equal("succeeded", resumed.Str("status"));
        Assert.Equal("completed", (await SingleRecordAsync(test)).Str("status"));
        Assert.Equal(3, patches);
        Assert.Equal(1, polls);
        Assert.Equal("hike", remote.Str("activity_type"));
        Assert.Equal(Activity.Str("title"), remote.Str("name"));
        Assert.StartsWith("Keep this and a concurrent edit", remote.Str("private_notes"));
        Assert.Contains($"https://www.strava.com/activities/{LargeId}", remote.Str("private_notes"));
        Assert.Contains("https://race.example.test/results?id=1&year=2026", remote.Str("description"));
        Assert.DoesNotContain("Private details", remote.Str("description"));
        Assert.Empty(await db.QueryAsync("SELECT * FROM activity_files"));
        Assert.Contains((await ApiAsync(test, HttpMethod.Get, "/notifications")).Arr("items"), note =>
            note.Text("executionId") == resumed.Str("id") && note.Str("message").Contains(LargeId));
        Assert.Equal("succeeded", (await RunAsync(test, source, "fitness.syncActivities", input)).Str("status"));
        Assert.Equal(1, uploads);
    }

    [Fact]
    public async Task UnknownAcceptanceCannotBeReplayedOrReconciledByTitleOrAnotherOwner()
    {
        var id = Guid.NewGuid().ToString();
        var linked = false;
        var uploads = 0;
        var handler = new Handler((request, _) =>
        {
            if (request.Method == HttpMethod.Post)
            {
                uploads++;
                throw new HttpRequestException("Private transport details");
            }
            Assert.Equal($"/api/v1/activities/{id}", request.RequestUri?.AbsolutePath);
            return Task.FromResult(Reply(new
            {
                id,
                name = Activity.Str("title"),
                start = Start,
                strava_activity_id = linked ? LargeId : null
            }));
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var (source, target) = await AccountsAsync(test);
        await StageAsync(test, source, Activity);
        var input = new { destinationId = target.Id };
        Assert.Equal("failed", (await RunAsync(test, source, "fitness.syncActivities", input)).Str("status"));
        var record = await SingleRecordAsync(test);
        Assert.Equal("needs_reconciliation", record.Str("status"));
        Assert.DoesNotContain("Private transport details", record.ToJsonString());
        await StageAsync(test, source, Activity, Gpx.Replace("fixture", "new-recording"));
        Assert.Equal("failed", (await RunAsync(test, target, "endurain.importActivity",
            new { sourceId = source.Id, stravaId = LargeId })).Str("status"));
        Assert.Equal(1, uploads);
        var route = $"/fitness/records/{record.Str("id")}/reconcile";
        var body = J.Object(new { activityId = id });
        await ApiAsync(test, HttpMethod.Post, route, body, 404, "bob");
        await ApiAsync(test, HttpMethod.Post, route, body, 409);
        linked = true;
        var result = await ApiAsync(test, HttpMethod.Post, route, body);
        Assert.Equal(id, result.Str("activityId"));
        Assert.Equal("imported", result.Str("status"));
    }

    private static async Task<RunContext> LeasedContextAsync(TestApp test, string ownerId)
    {
        var id = Guid.NewGuid().ToString();
        var leaseToken = Guid.NewGuid().ToString();
        var spec = J.Object(new { name = "Synthetic", steps = Array.Empty<object>() });
        await test.App.Db.ExecuteAsync("""
            INSERT INTO executions(owner_id,id,spec,source,status,lease_token,lease_until)
            VALUES($1,$2,$3,'tool','running',$4,$5)
            """, [ownerId, id, spec, leaseToken, test.App.Now.AddMinutes(5)]);
        return new(test.App, J.Object(new { id, ownerId, spec, leaseToken }), "batch", default);
    }

    [Fact]
    public async Task RetryFreezesBatchPreservesVerifiedReceiptsAndReusesOriginalKeyAcrossRateLimiting()
    {
        var keys = new List<string>();
        var job = "";
        var id = "";
        var stravaId = "";
        var handler = new Handler((request, _) =>
        {
            if (request.Method == HttpMethod.Post)
            {
                var key = Assert.Single(request.Headers.GetValues("Idempotency-Key"));
                keys.Add(key);
                if (keys.Count == 2) return Task.FromResult(Reply(new { }, 429, 7));
                job = Guid.NewGuid().ToString();
                id = Guid.NewGuid().ToString();
                stravaId = key.Split('-')[1];
                return Task.FromResult(Accepted(job));
            }
            if (request.RequestUri?.AbsolutePath == $"/api/v1/jobs/{job}") return Task.FromResult(Success(job, id));
            Assert.Equal($"/api/v1/activities/{id}", request.RequestUri?.AbsolutePath);
            return Task.FromResult(Reply(new
            {
                id,
                name = "Walk " + stravaId,
                private_notes = $"https://strava.com/activities/{stravaId}",
                description = "",
                activity_type = "walk"
            }));
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var (source, target) = await AccountsAsync(test);
        Task StageDay(int day) => StageAsync(test, source, Activity.With(new
        {
            stravaId = day.ToString(),
            title = "Walk " + day,
            start = $"2026-01-{day:D2}T12:00:00Z",
            description = "Not for the checkpoint"
        }));
        await StageDay(1);
        await StageDay(2);
        var ctx = await LeasedContextAsync(test, source.OwnerId);
        var options = new { destinationId = target.Id, count = 2, incremental = true, include = new[] { "Walk" } };
        var call = J.Object(new { name = "fitness.syncActivities", input = options });
        var error = await Assert.ThrowsAsync<ToolFailure>(() => test.App.Fitness.ExecuteAsync(ctx, call, source));
        Assert.Equal(7, error.RetryAfter);
        Assert.Equal(1, error.Output.Int("syncedCount"));
        Assert.Equal(1, error.Output.Int("errorCount"));
        var checkpoints = J.Array(await test.App.Db.QueryAsync("SELECT value FROM checkpoints"));
        Assert.DoesNotContain("Not for the checkpoint", checkpoints.ToJsonString());
        Assert.Equal(2, checkpoints.Count);
        await StageDay(3);
        await StageDay(4);
        await StageDay(5);
        var resumed = await test.App.Fitness.ExecuteAsync(ctx, call, source);
        Assert.Equal(2, resumed.Int("syncedCount"));
        Assert.Equal(["2", "1"], resumed.Arr("activities").Select(item => item.Str("stravaId")));
        Assert.Equal(3, keys.Count);
        Assert.Equal(keys[1], keys[2]);
        var preview = await ReadAsync(test, source, "fitness.previewSync",
            new { destinationId = target.Id, count = 2, incremental = true, include = new[] { "walk" }, updateExisting = true });
        Assert.Equal(["3", "4"], preview.Arr("activities").Select(item => item.Str("stravaId")));
        var unrelated = await ReadAsync(test, source, "fitness.previewSync",
            new { destinationId = target.Id, count = 2, incremental = true, exclude = new[] { "Ride" } });
        Assert.Equal(["5", "4"], unrelated.Arr("activities").Select(item => item.Str("stravaId")));
    }

    [Fact]
    public async Task RejectedReplacementNeedsDifferentBytesAndConflictingJobIsNeverPolled()
    {
        var job = Guid.NewGuid().ToString();
        var keys = new List<string>();
        var polls = 0;
        var handler = new Handler((request, _) =>
        {
            if (request.Method != HttpMethod.Post)
            {
                polls++;
                return Task.FromResult(Reply(new { }, 404));
            }
            keys.Add(Assert.Single(request.Headers.GetValues("Idempotency-Key")));
            return Task.FromResult(keys.Count == 1 ? Reply(new { }, 415) : Accepted(job));
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var (source, target) = await AccountsAsync(test);
        await FormAsync(test, "migrate", "state.json", J.Object(new
        {
            processedStravaIds = new[] { "99" },
            history = new[] { new { stravaId = "99", jobId = job } }
        }).ToJsonString(), [("sourceId", source.Id), ("destinationId", target.Id), ("dryRun", "false")]);
        async Task<string> Import(string gpx)
        {
            await StageAsync(test, source, Activity, gpx);
            await RunAsync(test, target, "endurain.importActivity", new { sourceId = source.Id, stravaId = LargeId });
            return (await test.App.Db.OneAsync("SELECT status FROM sync_records WHERE strava_id=$1", [LargeId])).Str("status");
        }
        Assert.Equal("upload_rejected", await Import(Gpx));
        Assert.Equal("upload_rejected", await Import(Gpx));
        Assert.Single(keys);
        Assert.Equal("needs_reconciliation", await Import(Gpx.Replace("fixture", "second")));
        Assert.Equal(2, keys.Count);
        Assert.NotEqual(keys[0], keys[1]);
        Assert.Equal(0, polls);
    }

    [Fact]
    public async Task DesktopStateResumesMetadataWithoutARecordingOrAnInventedActivityDate()
    {
        var job = Guid.NewGuid().ToString();
        var id = Guid.NewGuid().ToString();
        var uploadKey = $"strava-{LargeId}-{Guid.NewGuid()}";
        var calls = new List<string>();
        var remote = J.Object(new { id, name = "Imported", activity_type = "run", private_notes = "Keep me", description = "Prior" });
        var handler = new Handler(async (request, ct) =>
        {
            var path = request.RequestUri?.AbsolutePath;
            calls.Add($"{request.Method} {path}");
            if (path == $"/api/v1/jobs/{job}") return Success(job, id);
            Assert.Equal($"/api/v1/activities/{id}", path);
            if (request.Method == HttpMethod.Patch)
            {
                Assert.Equal("\"prior\"", Assert.Single(request.Headers.IfMatch).ToString());
                remote = remote.With(JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!.AsObject());
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            }
            return Reply(remote, etag: "\"prior\"");
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var (source, target) = await AccountsAsync(test);
        var state = J.Object(new
        {
            processedStravaIds = Array.Empty<string>(),
            pendingImports = new Dictionary<string, object>
            {
                [LargeId] = new
                {
                    title = "Sample 5k",
                    sport = "Run",
                    trainer = true,
                    description = "Private prose https://results.example/race/42?id=42&event=5",
                    uploadKey,
                    jobId = job,
                    jobRoute = $"/jobs/{job}",
                    endurainId = id
                }
            },
            history = new[] { new { at = Start, synced = 0, skipped = 0, errors = 1 } },
            lastRun = Start
        });
        var result = await FormAsync(test, "migrate", "state.json", state.ToJsonString(),
            [("sourceId", source.Id), ("destinationId", target.Id), ("dryRun", "false")]);
        Assert.Equal(1, result.Int("pending"));
        Assert.Empty(Assert.IsType<JsonArray>(await ReadAsync(test, source, "strava.listActivities", new { })));
        var input = new { destinationId = target.Id };
        var preview = await ReadAsync(test, source, "fitness.previewSync", input);
        Assert.Equal("pending_metadata", Assert.Single(preview.Arr("activities")).Str("status"));
        Assert.Empty(calls);
        var run = await RunAsync(test, source, "fitness.syncActivities", input);
        Assert.Equal("succeeded", run.Str("status"));
        Assert.Equal("completed", (await SingleRecordAsync(test)).Str("status"));
        var stored = await test.App.Db.OneAsync("SELECT idempotency_key,activity FROM sync_records");
        Assert.Equal(uploadKey, stored.Str("idempotency_key"));
        Assert.Null(stored.Obj("activity")["start"]);
        Assert.Equal("Sample 5k", remote.Str("name"));
        Assert.Equal("treadmill_run", remote.Str("activity_type"));
        Assert.Equal($"Keep me\n\nSource: [Strava activity {LargeId}](https://www.strava.com/activities/{LargeId})",
            remote.Str("private_notes"));
        Assert.Contains("https://results.example/race/42?id=42&event=5", remote.Str("description"));
        Assert.DoesNotContain("Private prose", remote.Str("description"));
        await RunAsync(test, source, "fitness.syncActivities", input);
        Assert.DoesNotContain(calls, call => call.StartsWith("POST", StringComparison.Ordinal));
        Assert.Single(calls, call => call.StartsWith("PATCH", StringComparison.Ordinal));
    }

    [Fact]
    public async Task MigratedJobsResumeWithoutUploadingAndConflictingActivityNeverReachesMetadata()
    {
        var job = Guid.NewGuid().ToString();
        var duplicate = Guid.NewGuid().ToString();
        var id = Guid.NewGuid().ToString();
        var claimed = Guid.NewGuid().ToString();
        var calls = new List<string>();
        var remote = J.Object(new
        {
            id,
            name = "Morning walk",
            private_notes = $"https://strava.com/activities/{LargeId}",
            description = "",
            activity_type = "walk"
        });
        var handler = new Handler(async (request, ct) =>
        {
            var path = request.RequestUri?.AbsolutePath;
            calls.Add($"{request.Method} {path}");
            if (path == $"/api/v1/jobs/{job}") return Success(job, id);
            if (path == $"/api/v1/jobs/{duplicate}") return Success(duplicate, claimed);
            Assert.Equal($"/api/v1/activities/{id}", path);
            if (request.Method == HttpMethod.Patch)
            {
                var patch = Assert.IsType<JsonObject>(JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct)));
                remote = remote.With(patch);
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            }
            return Reply(remote, etag: "\"tag\"");
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var (source, target) = await AccountsAsync(test);
        var state = J.Object(new
        {
            processedStravaIds = new[] { "99" },
            history = new[] { new { stravaId = "99", activityId = claimed } },
            pendingImports = new Dictionary<string, object>
            {
                [LargeId] = new { jobId = job, activity = Activity.With(new { description = "" }) },
                ["123"] = new { ingestionJobId = duplicate }
            }
        });
        await FormAsync(test, "migrate", "state.json", state.ToJsonString(),
            [("sourceId", source.Id), ("destinationId", target.Id), ("dryRun", "false")]);
        var resumed = await RunAsync(test, source, "fitness.syncActivities", new { destinationId = target.Id });
        Assert.Equal("failed", resumed.Str("status"));
        var records = await ReadAsync(test, source, "fitness.getSyncHistory", new { destinationId = target.Id });
        Assert.Contains(records.Arr("items"), row => row.Str("stravaId") == "123" && row.Str("status") == "needs_reconciliation");
        Assert.Contains(records.Arr("items"), row => row.Str("stravaId") == LargeId && row.Str("status") == "completed");
        Assert.DoesNotContain(calls, call => call.Contains($"/activities/{claimed}"));
        await StageAsync(test, source, Activity.With(new { title = "Corrected", description = "" }));
        var repaired = await RunAsync(test, target, "endurain.updateActivity", new
        {
            sourceId = source.Id,
            stravaId = LargeId,
            mappings = new JsonObject { ["Walk"] = "hike" }
        });
        Assert.Equal("succeeded", repaired.Str("status"));
        Assert.Equal("Corrected", remote.Str("name"));
        Assert.Equal("hike", remote.Str("activity_type"));
        Assert.DoesNotContain(calls, call => call.StartsWith("POST", StringComparison.Ordinal));
        Assert.Single(calls, call => call == $"PATCH /api/v1/activities/{id}");
    }
}
