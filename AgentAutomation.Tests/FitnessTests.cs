using System.Net;
using System.Text;

namespace AgentAutomation.Tests;

public sealed partial class FitnessTests
{
    private const string Origin = "https://fitness.example.test";
    private const string LargeId = "900719925474099312";
    private const string Start = "2026-01-10T08:00:00Z";
    private const string Gpx = $"""
        <gpx version="1.1" creator="fixture"><trk><trkseg>
          <trkpt lat="1" lon="2"><time>{Start}</time></trkpt>
        </trkseg></trk></gpx>
        """;
    private static readonly JsonObject Activity = J.Object(new
    {
        stravaId = LargeId,
        title = "Morning walk",
        type = "Walk",
        start = Start,
        description = "Private details. Official results: https://race.example.test/results?id=1&year=2026"
    });
    private sealed class Handler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) => send(request, ct);
    }

    private static HttpResponseMessage Reply(object data, int status = 200, int? retry = null,
        string? location = null, string? etag = null)
    {
        var result = new HttpResponseMessage((HttpStatusCode)status)
        {
            Content = new StringContent(data is string text ? text : J.Object(data).ToJsonString(), Encoding.UTF8, "application/json")
        };
        if (retry.HasValue) result.Headers.RetryAfter = new(TimeSpan.FromSeconds(retry.Value));
        if (location != null) result.Content.Headers.ContentLocation = new Uri(location, UriKind.RelativeOrAbsolute);
        if (etag != null) result.Headers.TryAddWithoutValidation("ETag", etag);
        return result;
    }

    private static HttpResponseMessage Accepted(string id, int delay = 0) =>
        Reply(new { id, kind = "activity_upload", status = "queued", activity_ids = Array.Empty<string>() },
            202, delay, $"/api/v1/jobs/{id}");

    private static HttpResponseMessage Success(string id, string activityId) =>
        Reply(new { id, kind = "activity_upload", status = "succeeded", activity_ids = new[] { activityId } });

    private static async Task<JsonObject> JsonAsync(HttpResponseMessage response, int status)
    {
        using (response)
        {
            Assert.Equal(status, (int)response.StatusCode);
            return Assert.IsType<JsonObject>(JsonNode.Parse(await response.Content.ReadAsStringAsync()));
        }
    }

    private static async Task<JsonObject> ApiAsync(TestApp test, HttpMethod method, string route,
        JsonObject? data = null, int status = 200, string uid = "alice") =>
        await JsonAsync(await test.SendAsync(method, test.App.Config.BasePath + "/api" + route, data, uid), status);

    private static async Task<JsonObject> FormAsync(TestApp test, string route, string name, string data,
        IEnumerable<(string Key, string Value)> fields, int status = 200, bool fileFirst = false)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/fitness/" + route);
        request.Headers.Add("X-Authentik-Uid", "alice");
        request.Headers.Add("Origin", test.App.Config.PublicOrigin);
        request.Headers.Add("X-Agent-Automation", "1");
        var body = new MultipartFormDataContent();
        request.Content = body;
        void AddFile() => body.Add(new ByteArrayContent(Encoding.UTF8.GetBytes(data)), "file", name);
        if (fileFirst) AddFile();
        foreach (var (key, value) in fields) body.Add(new StringContent(value), key);
        if (!fileFirst) AddFile();
        return await JsonAsync(await test.Client.SendAsync(request), status);
    }

    private static Task<JsonObject> StageAsync(TestApp test, Connection source, JsonObject activity, string data = Gpx) =>
        FormAsync(test, "files", "test.gpx", data, [("sourceId", source.Id), ("activity", activity.ToJsonString())]);

    private static async Task<(Connection Source, Connection Target)> AccountsAsync(TestApp test,
        string destinationAccount = "member", string sourceAccount = "athlete")
    {
        var source = await ApiAsync(test, HttpMethod.Post, "/connections", J.Object(new
        {
            kind = "strava",
            name = "Exports",
            config = new { auth = "export", accountId = sourceAccount }
        }), 201);
        var target = await ApiAsync(test, HttpMethod.Post, "/connections", J.Object(new
        {
            kind = "endurain",
            name = "Target",
            config = new { auth = "bearer", accountId = destinationAccount, endpoint = Origin },
            credentials = new { token = "synthetic-fitness-token" }
        }), 201);
        var store = test.App.Connections;
        return (await store.GetAsync(source.Str("ownerId"), source.Str("id")),
            await store.GetAsync(target.Str("ownerId"), target.Str("id")));
    }

    private static async Task<JsonObject> RunAsync(TestApp test, Connection connection, string name, object input)
    {
        var queued = await ApiAsync(test, HttpMethod.Post, "/tools/run",
            J.Object(new { name, connectionId = connection.Id, input }), 202);
        Assert.True(await test.App.Scheduler.RunNextAsync("fitness-test", default));
        return await ApiAsync(test, HttpMethod.Get, $"/executions/{queued.Str("id")}");
    }

    private static Task<JsonNode?> ReadAsync(TestApp test, Connection connection, string name, object input,
        params object[] steps)
    {
        var run = J.Object(new { connection.OwnerId, spec = new { steps } });
        return test.App.Fitness.ExecuteAsync(new(test.App, run, "read", default), J.Object(new { name, input }), connection);
    }

    [Fact]
    public void MigrationPreservesWideIdsAndQuarantinesUnsafeOrConflictingEvidence()
    {
        var job = Guid.NewGuid().ToString();
        var activity = Guid.NewGuid().ToString();
        var key = $"strava-12-{Guid.NewGuid()}";
        var state = $$"""
            {
              "processedStravaIds":[{{LargeId}},"{{LargeId}}"],
              "history":[{"stravaId":{{LargeId}},"title":"Saved","activityId":"{{activity}}","token":"never-store"}],
              "pendingImports":{
                "{{LargeId}}":{"jobId":"{{Guid.NewGuid()}}"},
                "12":{"jobId":"{{job}}","idempotencyKey":"\"{{key}}\""},
                "13":{"jobId":"{{Guid.NewGuid()}}","jobRoute":"https://different.example.test/job"},
                "14":{"activityId":"{{Guid.NewGuid()}}"},
                "15":{"stravaId":"16","jobId":"{{Guid.NewGuid()}}"},
                "16":{"jobId":"{{Guid.NewGuid()}}","idempotencyKey":"wrong-key"}
              },
              "credentials":{"password":"never-store"}
            }
            """;
        var (records, duplicates) = Fitness.ParseState(Encoding.UTF8.GetBytes(state));
        Assert.Equal(2, duplicates);
        Assert.Equal("migrated", records[LargeId].Str("status"));
        Assert.Equal(activity, records[LargeId].Str("activity_id"));
        Assert.Equal("awaiting_import", records["12"].Str("status"));
        Assert.Equal($"/api/v1/jobs/{job}", records["12"].Str("job_route"));
        Assert.Equal(key, records["12"].Str("idempotency_key"));
        Assert.Null(records["13"]["job_route"]);
        Assert.Equal("verify_activity", records["14"].Str("status"));
        foreach (var id in new[] { "13", "15", "16" }) Assert.Equal("needs_reconciliation", records[id].Str("status"));
        Assert.DoesNotContain("never-store", J.Array(records.Values).ToJsonString());
        var conflict = J.Object(new
        {
            pendingImports = new Dictionary<string, object>
            {
                ["1"] = new { jobId = job },
                ["2"] = new { jobId = job.ToUpperInvariant() },
                ["3"] = new { activityId = activity },
                ["4"] = new { activityId = activity }
            }
        });
        var parsed = Fitness.ParseState(Encoding.UTF8.GetBytes(conflict.ToJsonString()));
        Assert.All(parsed.Records.Values, row => Assert.Equal("needs_reconciliation", row.Str("status")));
        foreach (var bytes in new byte[][] { [0xc3, 0x28], "{}"u8.ToArray(),
                     """{"processedStravaIds":[-1]}"""u8.ToArray(), """{"pendingImports":{"1/2":{}}}"""u8.ToArray() })
            Assert.Equal("invalid", Assert.Throws<AppError>(() => Fitness.ParseState(bytes)).Code);
    }

    [Fact]
    public void DesktopImportKeysAndDestinationIdsAreRetainedWithoutTrustingAmbiguousRoutes()
    {
        var job = Guid.NewGuid().ToString();
        var activity = Guid.NewGuid().ToString();
        var key = $"strava-101-{Guid.NewGuid()}";
        var state = J.Object(new
        {
            processedStravaIds = new[] { "100" },
            history = new[] { new { at = Start, synced = 1, skipped = 0, errors = 0 } },
            pendingImports = new Dictionary<string, object>
            {
                ["101"] = new { title = "Waiting", uploadKey = key },
                ["102"] = new { endurainId = activity, uploadKey = $"strava-102-{Guid.NewGuid()}" },
                ["103"] = new { jobId = job, jobRoute = $"/jobs/{Guid.NewGuid()}" },
                ["104"] = new { endurainId = Guid.NewGuid(), activityId = Guid.NewGuid() },
                ["105"] = new { jobId = Guid.NewGuid(), uploadKey = "strava-106-foreign" },
                ["106"] = new { endurainId = 42, jobRoute = "/activities/ingestion-jobs/7", jobId = 7 },
                ["107"] = new { jobId = Guid.NewGuid(), uploadKey = "strava-107-old", idempotencyKey = "strava-107-new" }
            }
        });
        var (records, _) = Fitness.ParseState(Encoding.UTF8.GetBytes(state.ToJsonString()));
        Assert.Equal("migrated", records["100"].Str("status"));
        Assert.Equal(key, records["101"].Str("idempotency_key"));
        Assert.Equal(activity, records["102"].Str("activity_id"));
        Assert.Equal("verify_activity", records["102"].Str("status"));
        Assert.Null(records["103"]["job_route"]);
        Assert.Equal("42", records["106"].Str("activity_id"));
        Assert.Equal("/api/v1/activities/ingestion-jobs/7", records["106"].Str("job_route"));
        foreach (var id in new[] { "101", "103", "104", "105", "106", "107" })
            Assert.Equal("needs_reconciliation", records[id].Str("status"));
    }

    [Fact]
    public async Task MigrationPreviewsWithoutWritesAndQuarantinesCrossFileJobClaimsForThisOwner()
    {
        await using var test = await TestApp.CreateAsync();
        var (source, target) = await AccountsAsync(test);
        await test.App.Db.ExecuteAsync("""
            INSERT INTO sync_records(owner_id,source_id,destination_id,source_account,destination_account,
              strava_id,title,idempotency_key,status) VALUES($1,$2,$3,'athlete',$4,'123','Not staged',$5,'needs_file')
            """, [source.OwnerId, source.Id, target.Id, $"[\"{Origin}\",\"member\"]", Guid.NewGuid().ToString()]);
        var job = Guid.NewGuid().ToString();
        Task<JsonObject> Migrate(string id, bool dryRun) => FormAsync(test, "migrate", "state.json",
            J.Object(new
            {
                processedStravaIds = new[] { "123", "123" },
                history = new[] { new { stravaId = "123", credentials = "never-import" } },
                pendingImports = new Dictionary<string, object> { [id] = new { jobId = job }, ["789"] = new { title = "Unknown" } }
            }).ToJsonString(), [("sourceId", source.Id), ("destinationId", target.Id), ("dryRun", dryRun ? "true" : "false")]);

        var preview = await Migrate("456", true);
        Assert.True(JsonNode.DeepEquals(J.Object(new { dryRun = true, processed = 1, pending = 1, ambiguous = 1, duplicates = 1 }), preview));
        var before = await ApiAsync(test, HttpMethod.Get, "/fitness/records");
        Assert.Equal("needs_file", Assert.Single(before.Arr("items")).Str("status"));
        Assert.Equal(1, (await Migrate("456", false)).Int("processed"));
        Assert.Equal(4, (await Migrate("456", false)).Int("duplicates"));
        Assert.Equal(2, (await Migrate("457", true)).Int("ambiguous"));
        Assert.Equal(2, (await Migrate("457", false)).Int("ambiguous"));
        var conflicts = await ApiAsync(test, HttpMethod.Get, "/fitness/records?status=needs_reconciliation&q=" + job);
        Assert.Equal(2, conflicts.Int("total"));
        var all = await ApiAsync(test, HttpMethod.Get, $"/fitness/records?sourceId={source.Id}&destinationId={target.Id}");
        Assert.Equal(4, all.Int("total"));
        Assert.Contains(all.Arr("items"), item => item.Str("stravaId") == "123" && item.Str("status") == "migrated");
        Assert.Equal(0, (await ApiAsync(test, HttpMethod.Get, "/fitness/records", uid: "bob")).Int("total"));
        Assert.DoesNotContain("never-import", J.Array(await test.App.Db.QueryAsync("SELECT * FROM sync_records")).ToJsonString());
    }

    [Fact]
    public async Task ExportDiscoveryUsesInstantsFiltersBeforePagingAndNeverInventsMissingMeasurements()
    {
        await using var test = await TestApp.CreateAsync();
        var (source, _) = await AccountsAsync(test);
        var raw = Activity.ToJsonString().Replace($"\"{LargeId}\"", LargeId);
        var fields = new[] { ("sourceId", source.Id), ("activity", raw) };
        await FormAsync(test, "files", "test.gpx", Gpx, fields, 400, fileFirst: true);
        await FormAsync(test, "files", "test.gpx", Gpx, [.. fields, ("activity", raw)], 400);
        var staged = await FormAsync(test, "files", "test.gpx", Gpx, fields);
        Assert.Equal(LargeId, staged.Str("stravaId"));
        await StageAsync(test, source, Activity.With(new
        {
            stravaId = "2",
            type = "Swim",
            start = "2026-01-08T03:00:00+03:00",
            distance = 1000
        }));
        await StageAsync(test, source, Activity.With(new
        {
            stravaId = "3",
            type = "Swim",
            start = "2026-01-07T23:59:59Z",
            distance = 2000,
            duration = 600
        }));
        var items = Assert.IsType<JsonArray>(await ReadAsync(test, source, "strava.listActivities",
            new { page = 2, limit = 1, include = new[] { "Swimming", "Walk" }, exclude = new[] { "walk" } }));
        Assert.Equal("3", Assert.Single(items).Str("stravaId"));
        var result = await ReadAsync(test, source, "fitness.getTrainingSummary",
            new { before = "2026-01-15T00:00:00Z", include = new[] { "Swimming" } });
        Assert.Equal(1, result.Obj("current").Int("count"));
        Assert.Equal(1000, Assert.Single(result.Obj("current").Arr("byType")).Int("distanceMeters"));
        Assert.Null(result.Obj("current")["durationSeconds"]);
        Assert.Equal(600, result.Obj("previous").Int("durationSeconds"));
        Assert.Equal(2000, result.Obj("previous").Int("distanceMeters"));
    }
}
