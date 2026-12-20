using System.Net;
using System.Net.Http.Headers;

namespace AgentAutomation.Tests;

public sealed class SchedulingTests
{
    private static readonly DateTimeOffset Spring = new(2026, 3, 7, 7, 0, 0, TimeSpan.Zero);
    private static JsonObject Job(string name = "Activity count") => J.Object(new
    {
        name,
        type = "workflow",
        steps = new[] { new { id = "count", kind = "transform", value = new { total = 3 } } },
        notification = new { policy = "never" }
    });

    private static async Task<JsonObject> Request(TestApp test, HttpMethod method, string path, object? input = null,
        int status = 200, string uid = "alice")
    {
        using var response = await test.SendAsync(method, "/api" + path, input == null ? null : J.Object(input), uid);
        Assert.Equal(status, (int)response.StatusCode);
        return status == 204 ? new() : Assert.IsType<JsonObject>(JsonNode.Parse(await response.Content.ReadAsStringAsync()));
    }

    private static Task<JsonObject> Create(TestApp test, JsonObject spec, string uid = "alice") =>
        Request(test, HttpMethod.Post, "/automations", spec, 201, uid);

    private static Task<JsonObject> Run(TestApp test, JsonObject job, string uid = "alice") =>
        Request(test, HttpMethod.Post, $"/automations/{job.Str("id")}/run", status: 202, uid: uid);

    private static Task<JsonObject> Execution(TestApp test, JsonObject run, string uid = "alice") =>
        Request(test, HttpMethod.Get, $"/executions/{run.Str("id")}", uid: uid);

    [Fact]
    public void PacificPreviewsPreserveWallTimeAndDoNotRepeatAFoldedHour()
    {
        static JsonObject Trigger(string cron) => Schema.Parse("trigger", J.Object(new { type = "cron", cron }));
        var nightly = Schedule.Preview(Trigger("0 23 * * *"), Spring);
        Assert.Contains("11:00 PM (America/Los_Angeles)", nightly.Str("description"));
        Assert.Equal(5, nightly.Arr("times").Count);
        Assert.Equal(["2026-03-08T07:00:00.000Z", "2026-03-09T06:00:00.000Z"], nightly.Strings("times").Take(2));
        var gap = Schedule.Preview(Trigger("30 2 * * *"), Spring);
        Assert.Equal("2026-03-08T10:30:00.000Z", gap.Strings("times")[1]);
        var autumn = new DateTimeOffset(2026, 11, 1, 7, 0, 0, TimeSpan.Zero);
        var fold = Schedule.Preview(Trigger("30 1 * * *"), autumn);
        Assert.Equal(["2026-11-01T08:30:00.000Z", "2026-11-02T09:30:00.000Z"], fold.Strings("times").Take(2));
        var intervals = Schedule.Preview(Trigger("*/30 1 * * *"), autumn);
        Assert.Equal("2026-11-02T09:00:00.000Z", intervals.Strings("times")[2]);
        var hourly = Schedule.Preview(Trigger("0 * * * *"), autumn);
        Assert.Equal("2026-11-01T09:00:00.000Z", hourly.Strings("times")[1]);
        var calendar = Schedule.Preview(Trigger("0 0 1 * FRI"), autumn);
        Assert.Equal("2026-11-06T08:00:00.000Z", calendar.Strings("times")[0]);
    }

    [Fact]
    public void LegacyLastDayListsMatchEitherDayFieldWithoutDuplicatingOverlaps()
    {
        var start = new DateTimeOffset(2024, 2, 20, 0, 0, 0, TimeSpan.Zero);
        string[] Preview(string cron) => Schedule.Preview(Schema.Parse("trigger",
            J.Object(new { type = "cron", cron, timezone = "UTC" })), start).Strings("times");

        Assert.Equal([
            "2024-02-29T07:00:00.000Z", "2024-03-01T07:00:00.000Z", "2024-03-31T07:00:00.000Z",
            "2024-04-01T07:00:00.000Z", "2024-04-30T07:00:00.000Z"
        ], Preview("0 7 1,L * *"));
        // March 1 is also a Friday. A shared match is a single occurrence.
        Assert.Equal([
            "2024-02-23T07:00:00.000Z", "2024-02-29T07:00:00.000Z", "2024-03-01T07:00:00.000Z",
            "2024-03-08T07:00:00.000Z", "2024-03-15T07:00:00.000Z"
        ], Preview("0 7 L,1 * FRI"));
        Assert.Equal([
            "2024-02-23T07:00:00.000Z", "2024-02-26T07:00:00.000Z", "2024-02-29T07:00:00.000Z",
            "2024-03-01T07:00:00.000Z", "2024-03-04T07:00:00.000Z"
        ], Preview("0 7 1,L * 1,5L"));
    }

    [Fact]
    public void MissedPoliciesAccountForNormalPollingLatencyAndSerialCatchup()
    {
        var trigger = Schema.Parse("trigger", J.Object(new { type = "condition", cron = "*/5 * * * *" }));
        var due = Spring.AddMinutes(-30);
        var skip = trigger.With(new { missed = "skip" });
        Assert.False(Schedule.Advance(skip, due, Spring).Enqueue);
        Assert.True(Schedule.Advance(skip, Spring, Spring.AddSeconds(3)).Enqueue);
        Assert.Equal(Spring.AddMinutes(5), Schedule.Advance(trigger, due, Spring).Next);
        Assert.Equal(due.AddMinutes(5), Schedule.Advance(trigger.With(new { missed = "catchup" }), due, Spring).Next);
    }

    [Fact]
    public void OnlyTransientErrorsRetryAndPausesPreserveTheirWakeTime()
    {
        var failed = Scheduler.Failure(new AppError(503, "unavailable", "Unavailable"), 3, 3, Spring);
        Assert.Equal("queued", failed.Status);
        Assert.InRange(failed.Until.GetValueOrDefault(), Spring.AddSeconds(4), Spring.AddSeconds(8));
        Assert.Equal("failed", Scheduler.Failure(Errors.Authorization("Sign in"), 1, 3, Spring).Status);
        Assert.Equal("approval", Scheduler.Failure(new Suspension(Spring, "approval"), 1, 0, Spring).Status);
        Assert.Equal(Spring, Scheduler.Failure(new Suspension(Spring, "waiting"), 1, 0, Spring).Until);
        var unexpected = Scheduler.Failure(new Exception("private response"), 1, 3, Spring);
        Assert.Equal("failed", unexpected.Status);
        Assert.DoesNotContain("private", unexpected.Message);
    }

    [Fact]
    public async Task InvalidTriggersAndUnsafeOrForeignReferencesCannotBecomeJobs()
    {
        await using var test = await TestApp.CreateAsync();
        foreach (var trigger in new object[]
        {
            new { type = "cron", cron = "61 * * * *" }, new { type = "cron", cron = "*/2 *" },
            new { type = "cron", cron = "0 7 1,32,L * *" },
            new { type = "heartbeat", cron = "H * * * *" }, new { type = "heartbeat" }, new { type = "once" },
            new { type = "completion" }, new { type = "cron", cron = "0 1 * * *", timezone = "Not/A_Zone" }
        })
            await Request(test, HttpMethod.Post, "/schedules/preview", trigger, 400);
        await Request(test, HttpMethod.Post, "/automations",
            Job().With(new { trigger = new { type = "condition", cron = "* * * * *" } }), 400);
        await Request(test, HttpMethod.Post, "/automations", Job().With(new
        {
            steps = new[] { new { id = "x", kind = "tool", tool = "send", input = new { headers = new { authorization = "synthetic" } } } }
        }), 400);
        var parent = await Create(test, Job());
        var dependent = Job("Dependent").With(new { trigger = new { type = "completion", afterId = parent.Str("id") } });
        await Request(test, HttpMethod.Post, "/automations", dependent, 404, "bob");
        var child = await Create(test, dependent);
        var path = $"/automations/{parent.Str("id")}";
        await Request(test, HttpMethod.Put, path, Job().With(new { trigger = new { type = "completion", afterId = child.Str("id") } }), 400);
        await Request(test, HttpMethod.Delete, path, status: 409);
        await Request(test, HttpMethod.Post, path + "/webhook", status: 404);
        await Request(test, HttpMethod.Post, path + "/run", new { dryRun = "true" }, 400);
        Assert.Equal(2, (await Request(test, HttpMethod.Get, "/automations?scope=workflows&limit=1")).Int("total"));
        Assert.Equal(0, (await Request(test, HttpMethod.Get, "/automations", uid: "bob")).Int("total"));
    }

    [Fact]
    public async Task WebhooksRequireOwnershipAndEnabledJobsAndManualRunsUseTheSubmittedSnapshot()
    {
        await using var test = await TestApp.CreateAsync();
        var job = await Create(test, Job().With(new { trigger = new { type = "webhook" } }));
        var path = $"/automations/{job.Str("id")}";
        await Request(test, HttpMethod.Post, path + "/webhook", status: 404, uid: "bob");
        var hook = await Request(test, HttpMethod.Post, path + "/webhook", status: 202);
        Assert.Equal("webhook", hook.Str("source"));
        await Request(test, HttpMethod.Post, $"/executions/{hook.Str("id")}/cancel", status: 404, uid: "bob");
        await Request(test, HttpMethod.Post, $"/executions/{hook.Str("id")}/cancel", status: 204);
        await Request(test, HttpMethod.Post, path + "/pause", status: 404, uid: "bob");
        Assert.False((await Request(test, HttpMethod.Post, path + "/pause")).Bool("enabled"));
        await Request(test, HttpMethod.Post, path + "/webhook", status: 409);
        var run = await Run(test, job);
        Assert.Equal(job.Str("ownerId"), run.Str("ownerId"));
        Assert.False(run.ContainsKey("spec"));
        await Request(test, HttpMethod.Post, path + "/run", status: 409);
        await Request(test, HttpMethod.Delete, path, status: 409);
        await Request(test, HttpMethod.Put, path, Job("Edited").With(new { steps = new[] { new { id = "end", kind = "stop" } } }));
        Assert.True(await test.App.Scheduler.RunNextAsync("worker", default));
        var done = await Execution(test, run);
        Assert.Equal("succeeded", done.Str("status"));
        Assert.Equal(job.Str("name"), done.Str("name"));
        Assert.Equal(3, done.Obj("result").Obj("count").Int("total"));
        await Request(test, HttpMethod.Delete, path, status: 204);
        Assert.Null((await Execution(test, run))["automationId"]);
    }

    [Fact]
    public async Task CompetingTicksAndWorkersConsumeOneOccurrenceAndFinalizeOneNotification()
    {
        await using var test = await TestApp.CreateAsync();
        var scheduler = test.App.Scheduler;
        var trigger = new { type = "cron", cron = "0 23 * * *" };
        var preview = await Request(test, HttpMethod.Post, "/schedules/preview", trigger);
        Assert.Equal(5, preview.Arr("times").Count);
        var job = await Create(test, Job().With(new { trigger, notification = new { policy = "success" } }));
        await Create(test, Job("Skip").With(new { trigger = new { trigger.type, trigger.cron, missed = "skip" } }));
        await test.App.Db.ExecuteAsync("UPDATE automations SET next_run=$1 WHERE owner_id=$2",
            [test.App.Now.AddHours(-1), job.Str("ownerId")]);
        await Task.WhenAll(scheduler.TickAsync(default), scheduler.TickAsync(default));
        var run = Assert.Single((await Request(test, HttpMethod.Get, "/executions")).Arr("items"));
        Assert.Equal(job.Str("id"), run.Str("automationId"));
        Assert.Equal("schedule", run.Str("source"));
        var claims = await Task.WhenAll(scheduler.RunNextAsync("one", default), scheduler.RunNextAsync("two", default));
        Assert.Single(claims, claimed => claimed);
        var latest = await Request(test, HttpMethod.Get, $"/automations/{job.Str("id")}");
        Assert.Equal("succeeded", latest.Str("lastStatus"));
        Assert.True(latest.Date("nextRun") > run.Date("createdAt"));
        var notification = Assert.Single((await Request(test, HttpMethod.Get, "/notifications")).Arr("items"));
        Assert.Equal(run.Str("id"), notification.Str("executionId"));
    }

    [Theory]
    [InlineData("99 * * * *")]
    [InlineData(null)]
    public async Task InvalidStoredScheduleIsIsolatedFromOtherOwnersAndPendingCompletions(string? expression)
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        var broken = await Create(test, Job("Broken"));
        var parent = await Create(test, Job("Parent").With(new { priority = 5 }), "bob");
        var child = await Create(test, Job("After").With(new { trigger = new { type = "completion", afterId = parent.Str("id") } }), "bob");
        var busy = await Run(test, child, "bob");
        await Run(test, parent, "bob");
        Assert.True(await app.Scheduler.RunNextAsync("worker", default));
        await app.Scheduler.CancelAsync(child.Str("ownerId"), busy.Str("id"), default);

        var legacy = await Create(test, Job("Legacy").With(new
        {
            trigger = new { type = "cron", cron = "0 7 1,L * *", timezone = "UTC", missed = "catchup" }
        }), "bob");
        var due = new DateTimeOffset(2024, 2, 29, 7, 0, 0, TimeSpan.Zero);
        var invalid = Schema.Parse("automation", Job("Broken"));
        invalid["trigger"] = expression == null ? "malformed" : J.Object(new { type = "cron", cron = expression });
        await app.Db.ExecuteAsync("UPDATE automations SET spec=$2,next_run=$3 WHERE id=$1",
            [broken.Str("id"), invalid, due.AddDays(-1)]);
        await app.Db.ExecuteAsync("UPDATE automations SET next_run=$2 WHERE id=$1", [legacy.Str("id"), due]);

        await app.Scheduler.TickAsync(default);
        var queued = await app.Db.QueryAsync("SELECT owner_id,automation_id,source FROM executions WHERE status='queued' ORDER BY source");
        Assert.Equal(["completion", "schedule"], queued.Select(row => row.Str("source")));
        Assert.Equal([child.Str("id"), legacy.Str("id")], queued.Select(row => row.Str("automation_id")));
        Assert.All(queued, row => Assert.Equal(parent.Str("ownerId"), row.Str("owner_id")));
        var advanced = await Request(test, HttpMethod.Get, $"/automations/{legacy.Str("id")}", uid: "bob");
        Assert.Equal("2024-03-01T07:00:00.000Z", advanced.Str("nextRun"));

        await app.Scheduler.TickAsync(default);
        var saved = await app.Db.OneAsync("SELECT spec,next_run FROM automations WHERE id=$1", [broken.Str("id")]);
        Assert.False(saved.Obj("spec").Bool("enabled"));
        Assert.True(JsonNode.DeepEquals(invalid["trigger"], saved.Obj("spec")["trigger"]));
        Assert.Equal(due.AddDays(-1), saved.Date("next_run"));
        Assert.Single(await app.Db.QueryAsync("""
            SELECT id FROM audit_events WHERE owner_id=$1 AND resource_id=$2 AND action='automation.schedule_invalid'
            """, [broken.Str("ownerId"), broken.Str("id")]));
        var beforeRepair = app.Now;
        var repaired = await Request(test, HttpMethod.Put, $"/automations/{broken.Str("id")}",
            Job("Fixed").With(new { trigger = new { type = "cron", cron = "0 7 * * *" } }));
        Assert.True(repaired.Date("nextRun") > beforeRepair);
    }

    [Fact]
    public async Task AConsumedOneTimeScheduleIsNotRearmedByPauseOrEdit()
    {
        await using var test = await TestApp.CreateAsync();
        var spec = Job().With(new { trigger = new { type = "once", at = "2020-01-01T08:00:00-08:00" } });
        var job = await Create(test, spec);
        var path = $"/automations/{job.Str("id")}";
        await Request(test, HttpMethod.Post, path + "/pause");
        var resumed = await Request(test, HttpMethod.Put, path, spec);
        Assert.Equal("2020-01-01T16:00:00.000Z", resumed.Str("nextRun"));
        await test.App.Scheduler.TickAsync(default);
        Assert.True(await test.App.Scheduler.RunNextAsync("one", default));
        await Request(test, HttpMethod.Post, path + "/pause");
        var edited = await Request(test, HttpMethod.Put, path, Job("Edited").With(new
        {
            trigger = new { type = "once", at = "2020-01-01T16:00:00.000Z" }
        }));
        Assert.Null(edited["nextRun"]);
        await test.App.Scheduler.TickAsync(default);
        Assert.False(await test.App.Scheduler.RunNextAsync("two", default));
    }

    [Theory]
    [InlineData("skip", 0)]
    [InlineData("once", 1)]
    [InlineData("catchup", 2)]
    public async Task OverlappingCompletionsDrainOnlyTheRequestedOccurrences(string missed, int deferred)
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        var parent = await Create(test, Job("Parent").With(new { priority = 5 }));
        var child = await Create(test, Job("Child").With(new { trigger = new { type = "completion", afterId = parent.Str("id"), missed } }));
        await Request(test, HttpMethod.Post, $"/automations/{parent.Str("id")}/run", new { dryRun = true }, 202);
        Assert.True(await app.Scheduler.RunNextAsync("preview", default));
        Assert.False(await app.Scheduler.RunNextAsync("empty", default));
        for (var i = 0; i < 3; i++)
        {
            var run = await Run(test, parent);
            Assert.True(await app.Scheduler.RunNextAsync("worker", default));
            Assert.Equal("succeeded", (await Execution(test, run)).Str("status"));
        }
        for (var i = 0; i <= deferred; i++)
        {
            var active = Assert.Single(await app.Db.QueryAsync("""
                SELECT id,source,ancestry AS "json:ancestry" FROM executions WHERE automation_id=$1 AND finished_at IS NULL
                """, [child.Str("id")]));
            Assert.Equal("completion", active.Str("source"));
            Assert.Equal(parent.Str("id"), Assert.Single(active.Strings("ancestry")));
            await app.Scheduler.CancelAsync(child.Str("ownerId"), active.Str("id"), default);
            await Task.WhenAll(app.Scheduler.TickAsync(default), app.Scheduler.TickAsync(default));
        }
        Assert.False(await app.Scheduler.RunNextAsync("empty", default));
    }

    [Fact]
    public async Task PartialOutcomesKeepVerifiedResultsButCannotStartSuccessDependents()
    {
        await using var test = await TestApp.CreateAsync();
        var parent = await Create(test, Job().With(new { notification = new { policy = "failure" } }));
        await Create(test, Job("Child").With(new { trigger = new { type = "completion", afterId = parent.Str("id") } }));
        var run = await Run(test, parent);
        await test.App.Db.ExecuteAsync("""
            INSERT INTO tool_invocations(execution_id,key,name,input,status) VALUES($1,'count','fixture.batch','{}','partial')
            """, [run.Str("id")]);
        Assert.True(await test.App.Scheduler.RunNextAsync("worker", default));
        var done = await Execution(test, run);
        Assert.Equal("failed", done.Str("status"));
        Assert.Equal(3, done.Obj("result").Obj("count").Int("total"));
        Assert.Single((await Request(test, HttpMethod.Get, "/notifications")).Arr("items"));
        Assert.False(await test.App.Scheduler.RunNextAsync("empty", default));
    }

    [Fact]
    public async Task LiveLeasesLimitOnlyTheirOwnerAndExpiredLeasesResumeWithoutAnotherAttempt()
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        await Request(test, HttpMethod.Put, "/admin/settings", new { concurrency = 1 }, uid: "admin");
        var stalled = await Run(test, await Create(test, Job("First")));
        var blocked = await Run(test, await Create(test, Job("Priority").With(new { priority = 5 })));
        var other = await Run(test, await Create(test, Job(), "bob"), "bob");
        await app.Db.ExecuteAsync("""
            UPDATE executions SET status='running',started_at=now(),attempt=1,worker_id='interrupted',
              lease_token=gen_random_uuid(),lease_until=$2 WHERE id=$1
            """, [stalled.Str("id"), app.Now.AddMinutes(1)]);
        Assert.True(await app.Scheduler.RunNextAsync("worker", default));
        Assert.Equal("succeeded", (await Execution(test, other, "bob")).Str("status"));
        Assert.Equal("queued", (await Execution(test, blocked)).Str("status"));
        Assert.False(await app.Scheduler.RunNextAsync("worker", default));
        await app.Scheduler.CancelAsync(blocked.Str("ownerId"), blocked.Str("id"), default);
        await app.Db.ExecuteAsync("UPDATE executions SET lease_until=$2 WHERE id=$1", [stalled.Str("id"), app.Now.AddMinutes(-1)]);
        Assert.True(await app.Scheduler.RunNextAsync("replacement", default));
        var done = await Execution(test, stalled);
        Assert.Equal("succeeded", done.Str("status"));
        Assert.Equal(1, done.Int("attempt"));
        Assert.Equal("cancelled", (await Execution(test, blocked)).Str("status"));
    }

    [Fact]
    public async Task WaitingReusesCompletedStepsAndOnlyActiveTimeCountsTowardTheDeadline()
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        var job = await Create(test, Job().With(new
        {
            timeoutSeconds = 5,
            steps = new object[]
            {
                new { id = "first", kind = "transform", value = new { total = 8 } },
                new { id = "park", kind = "wait", seconds = 60 },
                new { id = "last", kind = "transform", value = new { saved = "{{first.total}}" } }
            }
        }));
        var run = await Run(test, job);
        Assert.True(await app.Scheduler.RunNextAsync("first", default));
        Assert.Equal("waiting", (await Execution(test, run)).Str("status"));
        Assert.False(await app.Scheduler.RunNextAsync("too-early", default));
        await app.Db.ExecuteAsync("UPDATE execution_steps SET started_at=$2 WHERE execution_id=$1 AND key='park'",
            [run.Str("id"), app.Now.AddMinutes(-2)]);
        await app.Db.ExecuteAsync("UPDATE executions SET available_at=now() WHERE id=$1", [run.Str("id")]);
        Assert.True(await app.Scheduler.RunNextAsync("second", default));
        var done = await Execution(test, run);
        Assert.Equal(1, done.Int("attempt"));
        Assert.Equal(8, done.Obj("result").Obj("last").Int("saved"));
        var timeout = await Run(test, job);
        await app.Db.ExecuteAsync("UPDATE executions SET elapsed_ms=5000 WHERE id=$1", [timeout.Str("id")]);
        Assert.True(await app.Scheduler.RunNextAsync("over-budget", default));
        var expired = await Execution(test, timeout);
        Assert.Equal("failed", expired.Str("status"));
        Assert.Equal("Execution timed out", expired.Str("error"));
        Assert.Empty(expired.Arr("steps"));
    }

    [Fact]
    public async Task OwnerDisableClosesPendingApprovalsAndQueuedWork()
    {
        await using var test = await TestApp.CreateAsync();
        var approval = await Create(test, Job().With(new { steps = new[] { new { id = "hold", kind = "approval", message = "Review" } } }));
        var parked = await Run(test, approval);
        Assert.True(await test.App.Scheduler.RunNextAsync("worker", default));
        Assert.Equal("approval", (await Execution(test, parked)).Str("status"));
        var queued = await Run(test, await Create(test, Job("Queued")));
        var interrupted = await Run(test, await Create(test, Job("Interrupted")));
        await test.App.Db.ExecuteAsync("""
            UPDATE executions SET status='running',attempt=1,worker_id='old',lease_token=gen_random_uuid(),lease_until=$2
            WHERE id=$1
            """, [interrupted.Str("id"), test.App.Now.AddMinutes(1)]);
        var path = $"/admin/users/{approval.Str("ownerId")}";
        await Request(test, HttpMethod.Put, path, new { enabled = false }, uid: "admin");
        Assert.False(await test.App.Scheduler.RunNextAsync("worker", default));
        await test.App.Db.ExecuteAsync("UPDATE executions SET lease_until=$2 WHERE id=$1", [interrupted.Str("id"), test.App.Now.AddMinutes(-1)]);
        Assert.True(await test.App.Scheduler.RunNextAsync("worker", default));
        await Request(test, HttpMethod.Put, path, new { enabled = true }, uid: "admin");
        Assert.Equal("cancelled", (await Execution(test, parked)).Str("status"));
        Assert.Equal("cancelled", (await Execution(test, queued)).Str("status"));
        var stopped = await Execution(test, interrupted);
        Assert.Equal("cancelled", stopped.Str("status"));
        Assert.Empty(stopped.Arr("steps"));
        var decision = Assert.Single((await Request(test, HttpMethod.Get, "/approvals")).Arr("items"));
        Assert.Equal("expired", decision.Str("status"));
    }

    private sealed class Probe(Func<CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) => respond(ct);
    }

    private static async Task<JsonObject> HealthJob(TestApp test)
    {
        var connection = await Request(test, HttpMethod.Post, "/connections", new
        {
            name = "Fixture",
            kind = "webhook",
            config = new { auth = "none", endpoint = "https://notifications.example.test/check" }
        }, 201);
        return await Create(test, Job("Health").With(new
        {
            type = "health",
            retryLimit = 1,
            steps = new[] { new { id = "test", kind = "health", connectionId = connection.Str("id") } }
        }));
    }

    [Fact]
    public async Task RateLimitDelaysTheSameExecutionAndStopsAtTheRetryLimit()
    {
        var handler = new Probe(_ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.TooManyRequests)
        {
            Headers = { RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromMinutes(2)) }
        }));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var app = test.App;
        var job = await HealthJob(test);
        var run = await Run(test, job);
        var before = app.Now;
        Assert.True(await app.Scheduler.RunNextAsync("one", default));
        var retry = await app.Db.OneAsync("SELECT status,available_at FROM executions WHERE id=$1", [run.Str("id")]);
        Assert.Equal("queued", retry.Str("status"));
        Assert.True(retry.Date("available_at") >= before.AddSeconds(119));
        Assert.False(await app.Scheduler.RunNextAsync("too-early", default));
        await app.Db.ExecuteAsync("UPDATE executions SET available_at=now() WHERE id=$1", [run.Str("id")]);
        Assert.True(await app.Scheduler.RunNextAsync("two", default));
        var failed = await Execution(test, run);
        Assert.Equal(2, failed.Int("attempt"));
        Assert.Equal("failed", failed.Str("status"));
        var path = $"/automations/{job.Str("id")}";
        await Request(test, HttpMethod.Post, path + "/run", new { dryRun = true }, 202);
        Assert.True(await app.Scheduler.RunNextAsync("preview", default));
        Assert.Equal("failed", (await Request(test, HttpMethod.Get, path)).Str("lastStatus"));
    }

    [Fact]
    public async Task HeartbeatObservesCancellationAndFlagsUnconfirmedWrites()
    {
        var dispatched = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new Probe(async ct =>
        {
            dispatched.SetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return new HttpResponseMessage();
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var run = await Run(test, await HealthJob(test));
        var id = run.Str("id");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var worker = test.App.Scheduler.RunNextAsync("worker", timeout.Token);
        await dispatched.Task.WaitAsync(timeout.Token);
        await test.App.Db.ExecuteAsync("""
            INSERT INTO tool_invocations(execution_id,key,name,input,status,effect)
            VALUES($1,'post','fixture.publish','{}','running','create')
            """, [id]);
        await Request(test, HttpMethod.Post, $"/executions/{id}/cancel", status: 204);
        Assert.True(await worker.WaitAsync(timeout.Token));
        var done = await Execution(test, run);
        Assert.Equal("cancelled", done.Str("status"));
        Assert.DoesNotContain(done.Arr("steps"), step => step.Str("status") == "running");
        Assert.Contains(done.Arr("steps"), step => step.Str("status") == "needs_reconciliation");
    }

    [Fact]
    public async Task ReplacementLeaseFencesStaleWorkerCompletion()
    {
        var dispatched = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new Probe(async ct =>
        {
            dispatched.TrySetResult();
            await release.Task.WaitAsync(ct);
            return new HttpResponseMessage();
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var run = await Run(test, await HealthJob(test));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var worker = test.App.Scheduler.RunNextAsync("first", timeout.Token);
        await dispatched.Task.WaitAsync(timeout.Token);
        await test.App.Db.ExecuteAsync("UPDATE executions SET lease_token=gen_random_uuid(),worker_id='other' WHERE id=$1",
            [run.Str("id")]);
        release.SetResult();
        Assert.True(await worker.WaitAsync(timeout.Token));
        Assert.Equal("running", (await Execution(test, run)).Str("status"));
        await test.App.Db.ExecuteAsync("UPDATE executions SET lease_until=$2 WHERE id=$1", [run.Str("id"), test.App.Now.AddSeconds(-1)]);
        Assert.True(await test.App.Scheduler.RunNextAsync("recovery", default));
        Assert.Equal("succeeded", (await Execution(test, run)).Str("status"));
    }
}
