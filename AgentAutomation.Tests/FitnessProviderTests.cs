using System.Net;
using Microsoft.AspNetCore.WebUtilities;

namespace AgentAutomation.Tests;

public sealed partial class FitnessTests
{
    private static AppSettings OAuthSettings() => TestApp.Settings() with
    {
        AllowStravaApi = true,
        StravaClientId = "42",
        StravaClientSecret = "synthetic-client"
    };

    [Fact]
    public async Task OAuthStateIsOwnerBoundSingleUseAndRequiresReadAllBeforeDispatching()
    {
        var exchanges = 0;
        var handler = new Handler(async (request, ct) =>
        {
            Assert.Equal("https://www.strava.com/oauth/token", request.RequestUri?.AbsoluteUri);
            var fields = QueryHelpers.ParseQuery(await request.Content!.ReadAsStringAsync(ct));
            Assert.Equal("synthetic-client", fields["client_secret"]);
            Assert.Equal("test-code", fields["code"]);
            exchanges++;
            return Reply($$$"""
                {"access_token":"synthetic-access","refresh_token":"synthetic-refresh",
                 "expires_at":{{{DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeSeconds()}}},"athlete":{"id":{{{LargeId}}}}}
                """);
        });
        await using var test = await TestApp.CreateAsync(OAuthSettings() with { BasePath = "/jobs" }, handler);
        var source = await ApiAsync(test, HttpMethod.Post, "/connections", J.Object(new
        {
            kind = "strava",
            name = "OAuth",
            config = new { auth = "oauth" }
        }), 201);
        var connection = "/connections/" + source.Str("id");
        async Task<string> StartAuthorization()
        {
            var auth = await ApiAsync(test, HttpMethod.Post, connection + "/authorize");
            var url = new Uri(auth.Str("url"));
            var query = QueryHelpers.ParseQuery(url.Query);
            Assert.Equal("https://portal.example.test/jobs/api/fitness/strava/callback", query["redirect_uri"]);
            Assert.False(query.ContainsKey("client_secret"));
            return $"/fitness/strava/callback?state={query["state"]}&code=test-code&scope=read";
        }
        var insufficient = await StartAuthorization();
        var rejected = await ApiAsync(test, HttpMethod.Get, insufficient, status: 403);
        Assert.Equal("authorization_required", rejected.Obj("error").Str("code"));
        await ApiAsync(test, HttpMethod.Get, insufficient + ",activity:read_all", status: 403);
        var callback = await StartAuthorization() + ",activity:read_all";
        await ApiAsync(test, HttpMethod.Get, callback, status: 404, uid: "bob");
        Assert.Equal(0, exchanges);
        using var response = await test.SendAsync(HttpMethod.Get, "/jobs/api" + callback);
        Assert.Equal(HttpStatusCode.SeeOther, response.StatusCode);
        Assert.Equal("/jobs/connections", response.Headers.Location?.OriginalString);
        Assert.Equal("no-referrer", Assert.Single(response.Headers.GetValues("Referrer-Policy")));
        await ApiAsync(test, HttpMethod.Get, callback, status: 403);
        Assert.Equal(1, exchanges);
        var saved = await test.App.Connections.GetAsync(source.Str("ownerId"), source.Str("id"));
        Assert.Equal(LargeId, saved.Config.Str("accountId"));
        Assert.Equal("connected", saved.Status);
        Assert.Equal("synthetic-refresh", saved.Credentials.Str("refreshToken"));
        Assert.False(saved.Credentials.ContainsKey("oauthState"));
        Assert.DoesNotContain("synthetic-access", saved.Public.ToJsonString());
    }

    [Fact]
    public async Task ScheduledStravaReadRenewsAnEarlyRejectedTokenAndSharesTheRotatedGrant()
    {
        var exchanges = 0;
        var reads = 0;
        var handler = new Handler(async (request, ct) =>
        {
            if (request.Method == HttpMethod.Post)
            {
                Assert.Equal("https://www.strava.com/oauth/token", request.RequestUri?.AbsoluteUri);
                var fields = QueryHelpers.ParseQuery(await request.Content!.ReadAsStringAsync(ct));
                Assert.Equal("refresh_token", fields["grant_type"]);
                Assert.Equal("original-refresh", fields["refresh_token"]);
                Assert.False(fields.ContainsKey("password"));
                exchanges++;
                return Reply(new
                {
                    access_token = "next-access",
                    refresh_token = "next-refresh",
                    expires_at = DateTimeOffset.UtcNow.AddHours(6).ToUnixTimeSeconds()
                });
            }
            Assert.Equal("/api/v3/athlete/activities", request.RequestUri?.AbsolutePath);
            reads++;
            if (request.Headers.Authorization?.Parameter == "old-access") return Reply("expired", 401);
            Assert.Equal("Bearer next-access", request.Headers.Authorization?.ToString());
            return Reply("[]");
        });
        await using var test = await TestApp.CreateAsync(OAuthSettings(), handler);
        var input = J.Object(new { kind = "strava", name = "My Strava", config = new { auth = "oauth" } });
        await ApiAsync(test, HttpMethod.Post, "/connections",
            input.With(new { credentials = new { username = "example", password = "synthetic" } }), 400);
        var saved = await ApiAsync(test, HttpMethod.Post, "/connections", input, 201);
        var store = test.App.Connections;
        var source = await store.GetAsync(saved.Str("ownerId"), saved.Str("id"));
        await store.UpdateAsync(source, J.Object(new
        {
            accessToken = "old-access",
            refreshToken = "original-refresh",
            expiresAt = test.App.Now.AddHours(2).ToUnixTimeSeconds().ToString()
        }), source.Config.With(new { accountId = LargeId }));
        await store.StatusAsync(source, "connected");
        var job = await ApiAsync(test, HttpMethod.Post, "/automations", J.Object(new
        {
            name = "Nightly discovery",
            type = "tool",
            trigger = new { type = "once", at = test.App.Now.AddMinutes(-1).Iso() },
            steps = new[] { new { id = "list", kind = "tool", tool = "strava.listActivities", connectionId = source.Id } }
        }), 201);

        await test.App.Scheduler.TickAsync(default);
        Assert.True(await test.App.Scheduler.RunNextAsync("nightly-worker", default));
        var run = await test.App.Db.OneAsync("SELECT id,status,source FROM executions WHERE automation_id=$1", [job.Str("id")]);
        Assert.Equal("schedule", run.Str("source"));
        Assert.Equal("succeeded", run.Str("status"));
        Assert.Equal(2, reads);
        var rotated = await store.GetAsync(source.OwnerId, source.Id);
        Assert.Equal("next-refresh", rotated.Credentials.Str("refreshToken"));
        Assert.Equal(source.AccessRevision, rotated.AccessRevision);
        Assert.Equal("connected", rotated.Status);

        // Another caller that loaded the old revision must not exchange the invalidated refresh token.
        await ReadAsync(test, source, "strava.listActivities", new { });
        Assert.Equal(1, exchanges);
        var history = await ApiAsync(test, HttpMethod.Get, $"/executions/{run.Str("id")}");
        Assert.DoesNotContain("next-refresh", history.ToJsonString());
        Assert.DoesNotContain("next-access", history.ToJsonString());
    }

    [Fact]
    public async Task RotatedGrantAndShortOverlappingStravaPagesPreserveExactIdsAndRejectForeignDetails()
    {
        var calls = 0;
        string Summary(string id, string type, string athlete = LargeId) => $$$"""
            {"id":{{{id}}},"name":"Synthetic","sport_type":"{{{type}}}","start_date":"{{{Start}}}","athlete":{"id":{{{athlete}}}}}
            """;
        var handler = new Handler((request, _) =>
        {
            calls++;
            if (request.Method == HttpMethod.Post)
            {
                Assert.Equal("/oauth/token", request.RequestUri?.AbsolutePath);
                if (calls != 1) return Task.FromResult(Reply("revoked", 400));
                return Task.FromResult(Reply(new
                {
                    access_token = "rotated-access",
                    refresh_token = "rotated-refresh",
                    expires_at = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeSeconds()
                }));
            }
            Assert.Equal("Bearer rotated-access", request.Headers.Authorization?.ToString());
            Assert.DoesNotContain("rotated", request.RequestUri?.OriginalString);
            var query = QueryHelpers.ParseQuery(request.RequestUri?.Query);
            if (calls is 3 or 4)
            {
                Assert.Equal((calls - 2).ToString(), query["page"]);
                Assert.True(query.ContainsKey("after") && query.ContainsKey("before"));
            }
            return Task.FromResult(calls switch
            {
                2 => Reply("private", 429, 45),
                3 => Reply($"[{Summary("1", "Run")},{Summary("2", "Swim")}]"),
                4 => Reply($"[{Summary("2", "Swim")},{Summary(LargeId, "Swim")}]"),
                5 => Reply(Summary("9", "Run", "123")),
                _ => Reply("private", 401)
            });
        });
        await using var test = await TestApp.CreateAsync(OAuthSettings(), handler);
        var saved = await ApiAsync(test, HttpMethod.Post, "/connections", J.Object(new
        {
            kind = "strava",
            name = "OAuth",
            config = new { auth = "oauth" }
        }), 201);
        var store = test.App.Connections;
        var source = await store.GetAsync(saved.Str("ownerId"), saved.Str("id"));
        await store.UpdateAsync(source, J.Object(new { expiresAt = "1", refreshToken = "old-refresh" }),
            source.Config.With(new { accountId = LargeId }));
        await store.StatusAsync(source, "connected");
        var limited = await Assert.ThrowsAsync<AppError>(() => ReadAsync(test, source, "strava.listActivities", new { }));
        Assert.Equal(45, limited.RetryAfter);
        Assert.Equal("rotated-refresh", (await store.GetAsync(source.OwnerId, source.Id)).Credentials.Str("refreshToken"));
        var page = await ReadAsync(test, source, "strava.listActivities", new
        {
            page = 2,
            limit = 1,
            include = new[] { "Swimming", "Run" },
            exclude = new[] { "run" },
            after = "2026-01-01T00:00:00Z",
            before = "2026-02-01T00:00:00Z"
        });
        Assert.Equal(LargeId, Assert.Single(Assert.IsType<JsonArray>(page)).Str("stravaId"));
        Task Detail() => ReadAsync(test, source, "strava.getActivity", new { stravaId = "9" });
        Assert.Equal("strava_response", (await Assert.ThrowsAsync<AppError>(Detail)).Code);
        Assert.Equal("authorization_required", (await Assert.ThrowsAsync<AppError>(Detail)).Code);
        Assert.Equal("authorization", source.Status);
        Assert.Equal("authorization_required", (await Assert.ThrowsAsync<AppError>(Detail)).Code);
        Assert.Equal(7, calls);
    }

    [Theory]
    [InlineData("strava")]
    [InlineData("endurain")]
    public async Task PrivateDataDoesNotReachAgentOrDirectAzureSearchWorkflows(string kind)
    {
        var calls = 0;
        var handler = new Handler((_, _) =>
        {
            calls++;
            return Task.FromResult(Reply(kind == "strava" ? "[]" : """{"items":[]}"""));
        });
        await using var test = await TestApp.CreateAsync(OAuthSettings(), handler);
        var (source, target) = await AccountsAsync(test);
        var oauth = new Connection(source.Public.With(new { config = new { auth = "oauth", accountId = LargeId } }),
            J.Object(new
            {
                accessToken = "synthetic-access",
                refreshToken = "synthetic-refresh",
                expiresAt = test.App.Now.AddHours(1).ToUnixTimeSeconds().ToString()
            }), 1, 1);
        var connection = kind == "strava" ? oauth : target;
        var name = kind + ".listActivities";
        var step = new { kind = "tool", tool = name };
        foreach (var model in new object[] { new { kind = "agent" }, new { kind = "tool", tool = "search.azure" } })
        {
            var error = await Assert.ThrowsAsync<AppError>(() => ReadAsync(test, connection, name, new { }, step, model));
            Assert.Equal("unsupported", error.Code);
        }
        Assert.Equal(0, calls);
        Assert.Empty(Assert.IsType<JsonArray>(await ReadAsync(test, connection, name, new { }, step)));
        Assert.Equal(1, calls);
    }

    [Fact]
    public void MetadataMergesOnlyOfficialResultsAndRequiresUnambiguousPrivateSourceEvidence()
    {
        const string first = "https://race.test/Race/Results/42?resultSetId=7&bib=3";
        const string second = first + "0";
        const string timing = "https://timing.test/view?name=One%20Two&x=A+B#lap-2";
        var before = J.Object(new
        {
            name = "Old",
            private_notes = "Keep existing notes.  ",
            activity_type = "trail_run",
            description = $"Keep [prior]({first.Replace("&", "&amp;")})",
            visibility = "private"
        });
        var source = Activity.With(new
        {
            title = "  Race & recovery 🏃  ",
            type = "Run",
            trainer = true,
            description = $"""
                Search: https://private.test/results?q=shoes
                Official results: {first}
                [Official race results]({timing})
                Official results: https://www.strava.com/activities/123
                ({second}). {second}
                Race results: https://private:example@timing.test/page
                https://athlinks.com.clinic.example/results/7
                """
        });
        var plan = Fitness.MetadataPlan(before, source, new JsonObject());
        Assert.Equal("treadmill_run", plan.Patch.Str("activity_type"));
        Assert.Equal(source.Str("title"), plan.Patch.Str("name"));
        Assert.Equal($"{before.Str("description")}\n\nOfficial results:\n- {timing}\n- {second}", plan.Patch.Str("description"));
        Assert.StartsWith(before.Str("private_notes") + "\n\nSource: ", plan.Patch.Str("private_notes"));
        Assert.DoesNotContain("visibility", plan.Patch.Select(pair => pair.Key));
        var saved = before.With(plan.Patch);
        saved["description"] = saved.Str("description").Replace("&amp;", "&").Replace("&", "&amp;");
        Assert.True(plan.VerifiedBy(saved));
        Assert.False(plan.VerifiedBy(saved.With(new { name = "Not persisted" })));
        Assert.Empty(Fitness.MetadataPlan(saved, source, new JsonObject()).Patch);
        Assert.Equal("virtual_run", Fitness.MetadataPlan(saved, source, new JsonObject { ["Run"] = "virtual_run" }).Patch.Str("activity_type"));
        Assert.True(Fitness.MatchesSource(before.With(new { sources = new[] { new { kind = "strava", external_id = LargeId } } }), LargeId));
        foreach (var notes in new[]
                 {
                     $"https://www.strava.com/activities/{LargeId}/segments",
                     $"https://www.strava.com.example.test/activities/{LargeId}",
                     $"https://private.test/?url=https://www.strava.com/activities/{LargeId}",
                     $"https://strava.com/activities/{LargeId}\nhttps://strava.com/activities/123"
                 })
            Assert.False(Fitness.MatchesSource(before.With(new { private_notes = notes }), LargeId));
        Assert.Equal("needs_reconciliation", Assert.Throws<AppError>(() =>
            Fitness.MetadataPlan(saved.With(new { strava_activity_id = "999" }), source, new JsonObject())).Code);
        Assert.Equal("metadata_too_long", Assert.Throws<AppError>(() =>
            Fitness.MetadataPlan(before.With(new { private_notes = new string('x', 2500) }), source, new JsonObject())).Code);
    }

    [Fact]
    public void DesktopResultsLinksKeepTheirQueriesAndAreNotDuplicatedOnResume()
    {
        const string existing = "https://results.example/race?id=42&event=5";
        const string additional = "www.results.example/other?id=42&event=6";
        var before = J.Object(new
        {
            name = "Sample 5k",
            private_notes = "Personal note",
            activity_type = "run",
            description = $"Official results: [Sample 5k results]({existing})"
        });
        var source = Activity.With(new
        {
            title = "Sample 5k",
            type = "Run",
            description = $"Private prose {existing}. {additional} https://{additional} " +
                "https://www.strava.com/activities/42 https://user:private@results.example/secret"
        });
        var saved = before.With(Fitness.MetadataPlan(before, source, new JsonObject()).Patch);
        Assert.Equal($"{before.Str("description")}\n\nOfficial results:\n- https://{additional}", saved.Str("description"));
        Assert.StartsWith("Personal note\n\nSource:", saved.Str("private_notes"));
        Assert.Empty(Fitness.MetadataPlan(saved, source, new JsonObject()).Patch);
    }

    [Fact]
    public async Task EndurainRejectsMismatchedJobsAndNeverShortensAnExcessiveRetryDelay()
    {
        var job = Guid.NewGuid().ToString();
        var id = Guid.NewGuid().ToString();
        var queued = new { id = job, kind = "activity_upload", status = "queued", activity_ids = Array.Empty<string>() };
        var responses = new Queue<HttpResponseMessage>([
            Reply(queued, 202, location: $"https://other.example.test/api/v1/jobs/{job}"),
            Reply(new { type = "urn:endurain:error:idempotency-key-reused" }, 422),
            Reply("unreadable", 202), Reply(queued, 200), Reply("unavailable", 503, 10),
            Success(id, id), Reply(new { id = job, kind = "activity_upload", status = "succeeded", activity_ids = new[] { id, job } }),
            Reply(new { id = job, kind = "activity_upload", status = "failed", error_code = "invalid_file", activity_ids = Array.Empty<string>() })
        ]);
        await using var test = await TestApp.CreateAsync(handler: new Handler((_, _) => Task.FromResult(responses.Dequeue())));
        var (_, target) = await AccountsAsync(test);
        var api = new Fitness.Endurain(test.App, target);
        var key = $"strava-{LargeId}-{Guid.NewGuid()}";
        Task Upload() => api.UploadAsync(new("test.fit", [1, 2], "original"), key, default);
        for (var i = 0; i < 4; i++)
            Assert.Equal("needs_reconciliation", (await Assert.ThrowsAsync<AppError>(Upload)).Code);
        var refused = await Assert.ThrowsAsync<AppError>(Upload);
        Assert.Equal("unavailable", refused.Code);
        Assert.Equal(10, refused.RetryAfter);
        var saved = new Fitness.ImportJob(job, $"/api/v1/jobs/{job}", 0);
        Task Poll() => api.WaitAsync(saved, default);
        Assert.Equal("needs_reconciliation", (await Assert.ThrowsAsync<AppError>(Poll)).Code);
        Assert.Equal("needs_reconciliation", (await Assert.ThrowsAsync<AppError>(Poll)).Code);
        Assert.Equal("import_failed", (await Assert.ThrowsAsync<AppError>(Poll)).Code);
        var pending = await Assert.ThrowsAsync<AppError>(() => api.WaitAsync(saved with { RetryAfter = 7200 }, default));
        Assert.Equal("import_pending", pending.Code);
        Assert.Equal(7200, pending.RetryAfter);
        Assert.Empty(responses);
    }

    [Fact]
    public async Task EndurainProjectsSummariesAndRejectsWeakTagsOrUnverifiedPatches()
    {
        var id = Guid.NewGuid().ToString();
        var native = $$$"""
            {"id":"{{{id}}}","strava_activity_id":{{{LargeId}}},"name":"Prior",
             "private_notes":"private","description":"existing","activity_type":"walk"}
            """;
        var responses = new Queue<HttpResponseMessage>([
            Reply($"{{\"items\":[{native}]}}"), Reply(native, etag: "W/\"weak\""), Reply(native, etag: "\"strong\""),
            new HttpResponseMessage(HttpStatusCode.NoContent), Reply(native)
        ]);
        await using var test = await TestApp.CreateAsync(handler: new Handler((request, _) =>
        {
            Assert.Equal("synthetic-fitness-token", Assert.Single(request.Headers.GetValues("X-API-Key")));
            Assert.Null(request.Headers.Authorization);
            return Task.FromResult(responses.Dequeue());
        }));
        var (_, target) = await AccountsAsync(test);
        target.Config["auth"] = "key";
        var list = await ReadAsync(test, target, "endurain.listActivities", new { page = 2, limit = 20 });
        var entry = Assert.Single(Assert.IsType<JsonArray>(list));
        Assert.Equal(LargeId, entry.Str("strava_activity_id"));
        Assert.Null(entry?["private_notes"]);
        Assert.Null(entry?["description"]);
        var api = new Fitness.Endurain(test.App, target);
        Task Save() => api.MetadataAsync(id, Activity, new JsonObject(), default);
        Assert.Equal("metadata_conflict", (await Assert.ThrowsAsync<AppError>(Save)).Code);
        Assert.Equal("metadata_unverified", (await Assert.ThrowsAsync<AppError>(Save)).Code);
        Assert.Empty(responses);
    }
}
