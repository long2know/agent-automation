using System.Globalization;
using System.Net;
using System.Net.Http.Headers;

namespace AgentAutomation.Tests;

public sealed partial class WorkflowTests
{
    [Theory]
    [InlineData("22:00", "07:00", "2026-03-08T06:00:00Z", "2026-03-08T14:00:00.000Z")]
    [InlineData("22:00", "07:00", "2026-03-08T14:00:00Z", null)]
    [InlineData("01:00", "02:30", "2026-03-08T09:15:00Z", "2026-03-08T10:00:00.000Z")]
    [InlineData("00:00", "01:30", "2026-11-01T08:15:00Z", "2026-11-01T08:30:00.000Z")]
    [InlineData("00:00", "01:30", "2026-11-01T09:15:00Z", "2026-11-01T09:30:00.000Z")]
    [InlineData("00:00", "00:00", "2026-11-01T09:15:00Z", null)]
    public void QuietWindowsUseWallTimeAcrossMidnightGapsAndRepeatedHours(string start, string end, string now, string? expected)
    {
        var settings = J.Object(new { timezone = "America/Los_Angeles", quietHours = new { start, end } });
        var release = Notifications.QuietUntil(settings, DateTimeOffset.Parse(now, CultureInfo.InvariantCulture));
        Assert.Equal(expected, release?.Iso());
    }

    [Fact]
    public async Task QuietInboxDefersWithoutConsumingAttemptsButApprovalsBypassIt()
    {
        var clock = new Clock(new DateTimeOffset(2026, 3, 1, 19, 45, 0, TimeSpan.Zero));
        await using var test = await TestApp.CreateAsync(clock: clock);
        var ctx = await LeaseAsync(test, [new { id = "review", kind = "approval", message = "Publish?" }]);
        var db = test.App.Db;
        await db.ExecuteAsync("UPDATE users SET settings=$1", [J.Object(new
        {
            timezone = "UTC", quietHours = new { start = "18:00", end = "20:00" }
        })]);
        await Assert.ThrowsAsync<Suspension>(() => test.App.Workflows.ExecuteAsync(ctx));
        await test.App.Notifications.SendAsync(new Delivery(ctx.OwnerId, "Ordinary", "later", ctx.Id));
        var note = await RowAsync(db, "SELECT id,available_at FROM notifications WHERE dedup_key='later'");
        Assert.Equal("2026-03-01T20:00:00.000Z", note.Str("available_at"));
        var read = $"/api/notifications/{note.Str("id")}/read";
        Assert.Equal(HttpStatusCode.NotFound, (await test.SendAsync(HttpMethod.Post, read)).StatusCode);
        var visible = Assert.Single((await RequestAsync(test, HttpMethod.Get, "/api/notifications")).Arr("items"));
        Assert.Equal("Approval required for Example", visible.Str("message"));
        async Task DeliverDue()
        {
            await db.ExecuteAsync("UPDATE notifications SET available_at=now() WHERE dedup_key='later'");
            await test.App.Notifications.DeliverAsync(default);
        }
        await DeliverDue();
        Assert.Equal(0, (await RowAsync(db, "SELECT attempts FROM notifications WHERE dedup_key='later'")).Int("attempts"));
        clock.Now = clock.Now.AddMinutes(15);
        await DeliverDue();
        Assert.Equal(HttpStatusCode.NotFound, (await test.SendAsync(HttpMethod.Post, read, uid: "bob")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await test.SendAsync(HttpMethod.Post, read)).StatusCode);
        var delivered = Assert.Single((await RequestAsync(test, HttpMethod.Get, "/api/notifications?q=ordinary")).Arr("items"));
        Assert.True(delivered.Bool("read"));
        Assert.Equal("sent", delivered.Str("status"));
        Assert.Equal(1, delivered.Int("attempts"));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("https://portal.example.test")]
    public async Task CompletionUsesVerifiedPartialAndFailedCallsNotCopiedResults(string? origin)
    {
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { BasePath = "/jobs", PublicOrigin = origin });
        var ctx = await LeaseAsync(test,
        [
            new { id = "sync", kind = "tool", tool = "fitness.syncActivities" },
            new { id = "review", kind = "agent", agentId = Guid.NewGuid().ToString(), prompt = "Review" },
            new { id = "copy", kind = "transform", value = new { syncedCount = 99 } }
        ]);
        var db = test.App.Db;
        var spec = ctx.Spec.With(new { notification = new { policy = "actionable" } });
        var run = ctx.Run.With(new { status = "failed", error = "Partial sync", result = new { copy = new { syncedCount = 99 } } });
        await db.ExecuteAsync("""
            INSERT INTO tool_invocations(execution_id,key,name,input,status,output) VALUES
            ($1,'sync','fitness.syncActivities','{}','partial',
              '{"syncedCount":1,"activities":[{"title":"Run","stravaId":"9007199254740993","status":"completed"}]}'),
            ($1,'review:turn:1:call:0','endurain.importActivity','{}','failed',
              '{"syncedCount":1,"errorCount":1,"activities":[{"title":"Ride","stravaId":"102","status":"completed"},
               {"title":"Not imported","stravaId":"12","status":"needs_reconciliation"}]}')
            """, [ctx.Id]);
        await test.App.Notifications.FinishedAsync(run.With(new { dryRun = true }), spec, db, default);
        Assert.Empty(await db.QueryAsync("SELECT id FROM notifications"));
        await test.App.Notifications.FinishedAsync(run, spec, db, default);
        await test.App.Notifications.FinishedAsync(run, spec, db, default);
        var note = await RowAsync(db, "SELECT message FROM notifications");
        Assert.Contains("Synchronized 2:", note.Str("message"));
        Assert.Contains("Run (Strava 9007199254740993)", note.Str("message"));
        Assert.Contains("Ride (Strava 102)", note.Str("message"));
        Assert.DoesNotContain("Not imported", note.Str("message"));
        Assert.EndsWith($"1 sync error needs attention. Partial sync {origin}/jobs/history/{ctx.Id}", note.Str("message"));
        Assert.Single(await db.QueryAsync("SELECT id FROM execution_events WHERE type='notification'"));
    }

    [Fact]
    public async Task CompletionRequiresStateBaselineAndSuppressesOnlyRepeatedAuthorizationFailures()
    {
        await using var test = await TestApp.CreateAsync();
        var ctx = await LeaseAsync(test, [new { id = "sync", kind = "tool", tool = "fitness.syncActivities" }]);
        var db = test.App.Db;
        Task<Delivery?> Complete(string policy, string status = "failed") => NotificationPolicy.CompletionAsync(db,
            ctx.Run.With(new { status, error = status == "failed" ? "Denied" : null }),
            ctx.Spec.With(new { notification = new { policy } }), "", default);
        Assert.Null(await Complete("state"));
        var prior = await RowAsync(db, """
            INSERT INTO executions(owner_id,automation_id,source,spec,status,error)
            VALUES($1,$2,'manual',$3,'failed','Denied') RETURNING id
            """, ctx.OwnerId, ctx.AutomationId, ctx.Spec);
        Assert.Null(await Complete("state"));
        Assert.NotNull(await Complete("state", "succeeded"));
        Assert.NotNull(await Complete("actionable"));
        await db.ExecuteAsync("""
            INSERT INTO tool_invocations(execution_id,key,name,input,status,output)
            VALUES ($1,'sync','fitness.syncActivities','{}','partial','{"activities":[null,"other",{"status":"needs_authorization"}]}')
            """, [prior.Str("id")]);
        Assert.Null(await Complete("actionable"));
        await db.ExecuteAsync("""UPDATE tool_invocations SET output='{"activities":["needs_authorization",{"status":"failed"}]}'""");
        Assert.NotNull(await Complete("actionable"));
        await db.ExecuteAsync("""
            INSERT INTO execution_events(execution_id,type,message,data) VALUES($1,'failed','Denied','{"code":"authorization_required"}')
            """, [prior.Str("id")]);
        Assert.Null(await Complete("actionable"));
    }

    [Fact]
    public async Task SuccessfulSyncOnlyCountsLedgerEntriesAndDoesNotRepeatAnExplicitNotification()
    {
        await using var test = await TestApp.CreateAsync();
        var ctx = await LeaseAsync(test, [new { id = "sync", kind = "tool", tool = "fitness.syncActivities" }]);
        var db = test.App.Db;
        var run = ctx.Run.With(new { status = "succeeded", result = new { sync = new { syncedCount = 99 } } });
        var spec = ctx.Spec.With(new { notification = new { policy = "actionable" } });
        Task<Delivery?> Complete() => NotificationPolicy.CompletionAsync(db, run, spec, "", default);
        Assert.Null(await Complete());
        await db.ExecuteAsync("""
            INSERT INTO tool_invocations(execution_id,key,name,input,status,output)
            VALUES ($1,'sync','fitness.syncActivities','{}','succeeded','{"syncedCount":1}')
            """, [ctx.Id]);
        await test.App.Notifications.SendAsync(new Delivery(ctx.OwnerId, "Check", "approval:review", ctx.Id));
        Assert.Equal("Example: Synchronized 1.", (await Complete())?.Message);
        await test.App.Notifications.SendAsync(new Delivery(ctx.OwnerId, "One activity", "workflow:report", ctx.Id));
        Assert.Null(await Complete());
    }

    [Fact]
    public async Task SummaryTemplatesOnlyExposeSelectedFieldsAndCannotChangeDestination()
    {
        await using var test = await TestApp.CreateAsync();
        var ctx = await LeaseAsync(test, [new { id = "review", kind = "agent", agentId = Guid.NewGuid().ToString(), prompt = "Review" }]);
        var channelId = Guid.NewGuid().ToString();
        var spec = ctx.Spec.With(new { notification = new { policy = "summary", channelId, template = "{{name}}: {{ summary }} {{token}} {{url}}" } });
        var run = ctx.Run.With(new
        {
            status = "succeeded",
            result = new { review = new { summary = "Report", channelId = ctx.Id, token = "synthetic" } }
        });
        var db = test.App.Db;
        var delivery = await NotificationPolicy.CompletionAsync(db, run, spec, "/jobs", default);
        Assert.NotNull(delivery);
        Assert.Equal(channelId, delivery.ChannelId);
        Assert.Equal($"Example: Report {{{{token}}}} /jobs/history/{ctx.Id}", delivery.Message);
        Assert.Equal("not_found", (await Assert.ThrowsAsync<AppError>(() => test.App.Notifications.SendAsync(delivery))).Code);
        await test.App.Notifications.FinishedAsync(run, spec, db, default);
        Assert.Equal("failed", (await RowAsync(db, "SELECT status FROM notifications")).Str("status"));
    }

    private const string Endpoint = "https://notifications.example.test/inbox";
    private const string Token = "synthetic-webhook-token";
    private sealed record Sent(string? Target, string? Authorization, string Key, string Body);

    private sealed class Handler : HttpMessageHandler
    {
        public List<Sent> Requests { get; } = [];
        public Func<int, Task<HttpResponseMessage>> Respond { get; set; } =
            _ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add(new Sent(request.RequestUri?.AbsoluteUri, request.Headers.Authorization?.ToString(),
                request.Headers.GetValues("Idempotency-Key").Single(), await request.Content!.ReadAsStringAsync(ct)));
            return await Respond(Requests.Count);
        }
    }

    private static async Task<Delivery> WebhookAsync(TestApp test)
    {
        var ctx = await LeaseAsync(test, [new { id = "report", kind = "notify", message = "Report" }]);
        var channel = await RequestAsync(test, HttpMethod.Post, "/api/connections", J.Object(new
        {
            kind = "webhook",
            name = "Channel",
            config = new { endpoint = Endpoint, auth = "bearer" },
            credentials = new { token = Token }
        }));
        return new Delivery(ctx.OwnerId, $"Report: {Token}; {Endpoint}; Bearer other-private; password=sensitive",
            "report", ctx.Id, channel.Str("id"), 1);
    }

    [Fact]
    public async Task WebhookFencesLateResponsesAndHistoryAndRetriesWithTheSameKey()
    {
        var handler = new Handler();
        await using var test = await TestApp.CreateAsync(handler: handler);
        var db = test.App.Db;
        var notifications = test.App.Notifications;
        var delivery = await WebhookAsync(test);
        handler.Respond = async call =>
        {
            if (call == 1) await db.ExecuteAsync("UPDATE notifications SET available_at=now()");
            if (call != 2) return new HttpResponseMessage(HttpStatusCode.NoContent);
            return new HttpResponseMessage(HttpStatusCode.TooManyRequests)
            {
                Headers = { RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(120)) }
            };
        };
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() =>
            notifications.SendAsync(delivery with { ChannelRevision = 7 }))).Code);
        await Task.WhenAll(notifications.SendAsync(delivery), notifications.SendAsync(delivery));
        await notifications.DeliverAsync(default);
        var pending = await RowAsync(db, "SELECT id,status FROM notifications");
        Assert.Equal("pending", pending.Str("status"));
        Assert.Single(await db.QueryAsync("SELECT id FROM execution_events WHERE type='notification'"));
        var before = DateTimeOffset.UtcNow;
        await notifications.DeliverAsync(default);
        var retry = await RowAsync(db, "SELECT available_at,status FROM notifications");
        Assert.Equal("pending", retry.Str("status"));
        Assert.True(retry.Date("available_at") > before.AddSeconds(119));
        await db.ExecuteAsync("UPDATE notifications SET available_at=now()");
        await Task.WhenAll(notifications.DeliverAsync(default), notifications.DeliverAsync(default));
        Assert.Equal("sent", (await RowAsync(db, "SELECT status FROM notifications")).Str("status"));
        Assert.Equal(3, handler.Requests.Count);
        Assert.All(handler.Requests, request =>
        {
            Assert.Equal(Endpoint, request.Target);
            Assert.Equal($"Bearer {Token}", request.Authorization);
            Assert.Equal(pending.Str("id"), request.Key);
            Assert.DoesNotContain(Token, request.Body);
            Assert.DoesNotContain(Endpoint, request.Body);
            Assert.DoesNotContain("other-private", request.Body);
            Assert.DoesNotContain("sensitive", request.Body);
        });
        var history = await db.QueryAsync("SELECT data FROM execution_events WHERE type='notification' ORDER BY id");
        Assert.Equal([0, 2, 3], history.Select(row => row.Obj("data").Int("attempts")));
    }

    [Theory]
    [InlineData(307, 0, "failed")]
    [InlineData(401, 0, "failed")]
    [InlineData(429, 0, "failed")]
    [InlineData(503, 3, "pending")]
    [InlineData(503, 4, "failed")]
    public async Task OnlyTransientWebhookFailuresRetryWithinTheBudget(int status, int attempts, string expected)
    {
        var handler = new Handler
        {
            Respond = _ => Task.FromResult(new HttpResponseMessage((HttpStatusCode)status)
            {
                Headers =
                {
                    Location = new Uri("https://elsewhere.example.test/"),
                    RetryAfter = status == 429 ? new RetryConditionHeaderValue(TimeSpan.FromDays(8)) : null
                },
                Content = new StringContent("untrusted response")
            })
        };
        await using var test = await TestApp.CreateAsync(handler: handler);
        await test.App.Notifications.SendAsync(await WebhookAsync(test));
        await test.App.Db.ExecuteAsync("UPDATE notifications SET attempts=$1", [attempts]);
        await test.App.Notifications.DeliverAsync(default);
        Assert.Single(handler.Requests);
        var note = await RowAsync(test.App.Db, "SELECT status,error FROM notifications");
        Assert.Equal(expected, note.Str("status"));
        Assert.DoesNotContain("untrusted", note.Str("error"));
        Assert.DoesNotContain("elsewhere", note.Str("error"));
    }

    [Fact]
    public async Task InterruptedDeliveryReschedulesDurablyWithoutSavingTheAbortReason()
    {
        using var stop = new CancellationTokenSource();
        var handler = new Handler
        {
            Respond = _ =>
            {
                stop.Cancel();
                throw new OperationCanceledException("Private shutdown reason", stop.Token);
            }
        };
        await using var test = await TestApp.CreateAsync(handler: handler);
        await test.App.Notifications.SendAsync(await WebhookAsync(test));
        var before = DateTimeOffset.UtcNow;
        await test.App.Notifications.DeliverAsync(stop.Token);
        await test.App.Notifications.DeliverAsync(stop.Token);
        Assert.Single(handler.Requests);
        var note = await RowAsync(test.App.Db, "SELECT status,error,attempts,available_at FROM notifications");
        Assert.Equal("pending", note.Str("status"));
        Assert.Equal(1, note.Int("attempts"));
        Assert.True(note.Date("available_at") > before);
        Assert.DoesNotContain("Private", note.Str("error"));
    }

    [Fact]
    public async Task ChangedWebhookAccessStopsQueuedDeliveryBeforeDispatch()
    {
        var handler = new Handler();
        await using var test = await TestApp.CreateAsync(handler: handler);
        var delivery = await WebhookAsync(test);
        await test.App.Notifications.SendAsync(delivery);
        await test.App.Db.ExecuteAsync("UPDATE connections SET access_revision=access_revision+1 WHERE id=$1", [delivery.ChannelId]);
        await test.App.Notifications.DeliverAsync(default);
        Assert.Empty(handler.Requests);
        Assert.Equal("failed", (await RowAsync(test.App.Db, "SELECT status FROM notifications")).Str("status"));
    }
}
