using System.Net;

namespace AgentAutomation.Tests;

public sealed partial class ToolsTests
{
    private static async Task<JsonNode> RequestAsync(TestApp test, string path, JsonObject? body = null,
        HttpStatusCode status = HttpStatusCode.OK, string uid = "alice")
    {
        using var response = await test.SendAsync(body == null ? HttpMethod.Get : HttpMethod.Post, "/api" + path, body, uid);
        Assert.Equal(status, response.StatusCode);
        return Assert.IsAssignableFrom<JsonNode>(JsonNode.Parse(await response.Content.ReadAsStringAsync()));
    }

    private static async Task<string> OwnerAsync(TestApp test, string uid = "alice") =>
        (await RequestAsync(test, "/session", uid: uid)).Obj("user").Str("id");

    private static async Task<string> InsertConnectionAsync(Db db, string ownerId, string kind, object config,
        string status = "connected") => (await db.OneAsync("""
            INSERT INTO connections(owner_id,name,kind,config,status,access_revision)
            VALUES($1,$2,$2,$3,$4,3) RETURNING id
            """, [ownerId, kind, J.Object(config), status])).Str("id");

    private static async Task<RunContext> LeaseAsync(App app, string ownerId, JsonObject call, bool dryRun = false)
    {
        var step = J.Object(new { id = "step", kind = "tool", tool = call.Str("name"), input = call.Obj("input") });
        if (call.Text("connectionId") is { } id) step["connectionId"] = id;
        var spec = Schema.Parse("automation", J.Object(new { type = "tool", name = "Tool example", steps = new[] { step } }));
        var leaseToken = Guid.NewGuid().ToString();
        var run = Assert.Single(await app.Db.QueryAsync("""
            INSERT INTO executions(owner_id,spec,source,status,dry_run,lease_token,lease_until,created_at)
            VALUES($1,$2,'tool','running',$3,$4,$5,$6)
            RETURNING id,name,owner_id AS "ownerId",source,status
            """, [ownerId, spec, dryRun, leaseToken, DateTimeOffset.UtcNow.AddMinutes(2),
                new DateTimeOffset(2026, 1, 15, 12, 0, 0, TimeSpan.Zero)]));
        return new(app, run.With(new { spec, leaseToken, dryRun, ancestry = Array.Empty<string>() }), "step", default);
    }

    private static async Task<JsonObject> ApproveAsync(TestApp test, RunContext ctx)
    {
        var pending = Assert.Single(await test.App.Db.QueryAsync("""
            SELECT id,details AS "json:details" FROM approvals WHERE execution_id=$1 AND key='tool:step' AND status='pending'
            """, [ctx.Id]));
        await RequestAsync(test, $"/approvals/{pending.Str("id")}", J.Object(new { approve = true }));
        return pending.Obj("details");
    }

    private static async Task ErrorAsync(string code, Func<Task> operation) =>
        Assert.Equal(code, (await Assert.ThrowsAnyAsync<AppError>(operation)).Code);

    [Fact]
    public async Task RunRouteChecksArgumentsAndQueuesOnlyOneOwnedStep()
    {
        await using var test = await TestApp.CreateAsync();
        var catalog = (await RequestAsync(test, "/connectors")).AsArray();
        Assert.Contains(catalog, item => item.Str("id") == "example");
        Assert.DoesNotContain(catalog, item => item.Str("id") is "search.brave" or "search.searxng" or "ollama");
        var native = (await RequestAsync(test, "/tools?scope=native")).AsArray();
        Assert.Contains(native, item => item.Str("name") == "example.echo");
        await RequestAsync(test, "/tools?scope=unknown", status: HttpStatusCode.BadRequest);
        var call = J.Object(new { name = "example.echo", input = new { text = "Hello" }, dryRun = true });
        foreach (var invalid in new[]
        {
            call.With(new { input = new { text = 1 } }), call.With(new { approval = false }),
            call.With(new { input = new { text = "Bearer synthetic-value" } }), call.With(new { dryRun = "yes" })
        })
            await RequestAsync(test, "/tools/run", invalid, HttpStatusCode.BadRequest);

        var result = await RequestAsync(test, "/tools/run", call, HttpStatusCode.Accepted);
        Assert.True(result.Bool("dryRun"));
        Assert.Equal("queued", result.Str("status"));
        var saved = Assert.Single(await test.App.Db.QueryAsync("SELECT id,owner_id,spec AS \"json:spec\",source FROM executions"));
        Assert.Equal(result.Str("id"), saved.Str("id"));
        Assert.Equal(await OwnerAsync(test), saved.Str("owner_id"));
        Assert.Equal("tool", saved.Str("source"));
        var spec = saved.Obj("spec");
        Assert.Equal("never", spec.Obj("notification").Str("policy"));
        var step = Assert.Single(spec.Arr("steps"));
        Assert.Equal("tool", step.Str("id"));
        Assert.Equal("example.echo", step.Str("tool"));
        Assert.True(JsonNode.DeepEquals(call["input"], step?["input"]));
        Assert.Empty(await test.App.Db.QueryAsync("SELECT * FROM tool_invocations"));
    }

    [Fact]
    public async Task DiscoveryBindsOnlyEligibleModelsAndAgentAccounts()
    {
        var config = TestApp.Settings() with
        {
            Ollama = new("http://local.test", "small", 8192, ["authentik:alice"]),
            Search = new(true, "synthetic-operator-key", 20, "http://search.test")
        };
        await using var test = await TestApp.CreateAsync(config);
        var db = test.App.Db;
        var owner = await OwnerAsync(test);
        Assert.Contains((await RequestAsync(test, "/connectors")).AsArray(), c => c.Str("id") == "ollama");
        Assert.DoesNotContain((await RequestAsync(test, "/connectors", uid: "bob")).AsArray(), c => c.Str("id") == "ollama");
        var deployments = new[] { new { id = "available", tools = true }, new { id = "other", tools = false } };
        var azure = await InsertConnectionAsync(db, owner, "azure", new { apiMode = "responses", deployments });
        await InsertConnectionAsync(db, owner, "azure", new { apiMode = "chat-only", deployments });
        await InsertConnectionAsync(db, owner, "azure", new { apiMode = "responses", deployments }, "disconnecting");
        var oauth = await InsertConnectionAsync(db, owner, "strava", new { auth = "oauth" });
        var export = await InsertConnectionAsync(db, owner, "strava", new { auth = "export" });
        var target = await InsertConnectionAsync(db, owner, "endurain", new { auth = "bearer" });
        var tools = await test.App.Tools.DiscoverAsync(owner);
        Assert.Contains(tools, t => t.Str("name") == "search.brave");
        Assert.Contains(tools, t => t.Str("name") == "search.searxng");
        var search = Assert.Single(tools, t => t.Str("name") == "search.azure");
        Assert.Equal(azure, search.Str("connectionId"));
        Assert.Equal("available", Assert.Single(search.Strings("supportedModels")));
        Assert.DoesNotContain("synthetic-operator-key", tools.ToJsonString());
        var grant = J.Object(new { name = "fitness.syncActivities", connectionId = export, mode = "allow" });
        Assert.Empty(await test.App.Tools.DiscoverAsync(owner, [grant]));
        Assert.Empty(await test.App.Tools.DiscoverAsync(owner,
            [grant.With(new { constraints = new { destinationId = "00000000-0000-0000-0000-000000000001" } })]));
        var pinned = grant.With(new { constraints = new { destinationId = target } });
        var offered = await test.App.Tools.DiscoverAsync(owner, [
            pinned, pinned.With(new { connectionId = oauth }),
            J.Object(new { name = "endurain.listActivities", connectionId = target, mode = "allow" })
        ]);
        Assert.Contains(target, Assert.Single(offered).Str("description"));

        await using var disabled = await TestApp.CreateAsync(config with { Search = config.Search with { Enabled = false } });
        Assert.DoesNotContain((await RequestAsync(disabled, "/connectors")).AsArray(),
            t => t.Str("id").StartsWith("search.", StringComparison.Ordinal));
        await RequestAsync(disabled, "/tools/run", J.Object(new { name = "search.brave", input = new { query = "public" } }),
            HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task GrantsAndApprovalBindExactMessageAndChannelWhileReplaysReuseTheReceipt()
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        var owner = await OwnerAsync(test);
        var connectionId = await InsertConnectionAsync(app.Db, owner, "webhook", new { endpoint = "https://notifications.example.test" });
        var call = J.Object(new { name = "notifications.sendWebhook", connectionId, input = new { message = "Report" } });
        var ctx = await LeaseAsync(app, owner, call);
        var grant = J.Object(new { name = call.Str("name"), connectionId, mode = "ask", constraints = call.Obj("input") });
        foreach (var grants in new JsonArray[]
        {
            [], [grant.Copy(), grant.Copy()], [grant.With(new { mode = "read" })], [grant.With(new { mode = "deny" })],
            [grant.With(new { connectionId = Guid.NewGuid().ToString() })], [grant.With(new { constraints = new { message = "Other" } })]
        })
            await ErrorAsync("forbidden", () => app.Tools.InvokeAsync(ctx, call, grants));
        await ErrorAsync("forbidden", () => app.Tools.InvokeAsync(ctx with { Key = "other" }, call));
        var other = ctx with { Run = ctx.Run.With(new { ownerId = await OwnerAsync(test, "bob") }) };
        await ErrorAsync("not_found", () => app.Tools.InvokeAsync(other, call));
        Assert.Empty(await app.Db.QueryAsync("SELECT key FROM tool_invocations"));

        Task<JsonNode?> Run() => app.Tools.InvokeAsync(ctx, call, [grant.Copy()]);
        await Assert.ThrowsAsync<Suspension>(Run);
        Assert.Empty(await app.Db.QueryAsync("SELECT id FROM notifications WHERE channel_id IS NOT NULL"));
        var details = await ApproveAsync(test, ctx);
        Assert.Equal(3, details.Int("revision"));
        Assert.True(JsonNode.DeepEquals(call["input"], details["input"]));
        await app.Db.ExecuteAsync("UPDATE connections SET revision=revision+1 WHERE id=$1", [connectionId]);
        Assert.True((await Run()).Bool("queued"));
        Assert.True((await Run()).Bool("queued"));
        var delivery = Assert.Single(await app.Db.QueryAsync(
            "SELECT dedup_key,channel_revision FROM notifications WHERE channel_id=$1", [connectionId]));
        Assert.Equal($"tool:{ctx.Id}:step", delivery.Str("dedup_key"));
        Assert.Equal(3, delivery.Int("channel_revision"));
        Assert.Single(await app.Db.QueryAsync("SELECT id FROM execution_events WHERE type='tool.started'"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ApprovalBindsBothAccountsEvenWhenTheSecondaryAccountChanges(bool fromStrava)
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        var owner = await OwnerAsync(test);
        var sourceId = await InsertConnectionAsync(app.Db, owner, "strava", new { auth = "export" });
        var destinationId = await InsertConnectionAsync(app.Db, owner, "endurain", new { auth = "bearer" });
        var call = fromStrava
            ? J.Object(new { name = "fitness.syncActivities", connectionId = sourceId, input = new { destinationId }, approval = true })
            : J.Object(new { name = "endurain.importActivity", connectionId = destinationId, input = new { sourceId, stravaId = "42" }, approval = true });
        var ctx = await LeaseAsync(app, owner, call);
        await Assert.ThrowsAsync<Suspension>(() => app.Tools.InvokeAsync(ctx, call));
        var details = await ApproveAsync(test, ctx);
        Assert.Equal(3, details.Int(fromStrava ? "destinationRevision" : "sourceRevision"));
        await app.Db.ExecuteAsync("UPDATE connections SET access_revision=access_revision+1 WHERE id=$1",
            [fromStrava ? destinationId : sourceId]);
        await ErrorAsync("conflict", () => app.Tools.InvokeAsync(ctx, call));
        Assert.Empty(await app.Db.QueryAsync("SELECT id FROM execution_events WHERE type='tool.started'"));
    }

    private sealed class ThrottledService : HttpMessageHandler
    {
        public int Calls { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            var response = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
            response.Headers.RetryAfter = new(TimeSpan.FromSeconds(17));
            return Task.FromResult(response);
        }
    }

    [Fact]
    public async Task SearchPreviewDoesNotSpendAndAnAttemptCannotBeAutomaticallyReplayed()
    {
        var service = new ThrottledService();
        var settings = TestApp.Settings() with { Search = new(true, "synthetic-operator-key", 20, null) };
        await using var test = await TestApp.CreateAsync(settings, service);
        var owner = await OwnerAsync(test);
        var call = J.Object(new { name = "search.brave", input = new { query = "public question" } });
        var dry = await LeaseAsync(test.App, owner, call, dryRun: true);
        Assert.True((await test.App.Tools.InvokeAsync(dry, call)).Bool("dryRun"));
        Assert.Equal(0, service.Calls);
        var ctx = await LeaseAsync(test.App, owner, call);
        var failure = await Assert.ThrowsAsync<AppError>(() => test.App.Tools.InvokeAsync(ctx, call));
        Assert.Equal("rate_limited", failure.Code);
        Assert.False(failure.Retryable);
        await ErrorAsync("needs_reconciliation", () => test.App.Tools.InvokeAsync(ctx, call));
        Assert.Equal(1, service.Calls);
    }

    [Theory]
    [InlineData(true, false, false, "succeeded")]
    [InlineData(false, false, false, "partial")]
    [InlineData(false, true, false, "failed")]
    [InlineData(false, true, true, "failed")]
    public async Task BatchReplaysKeepVerifiedOutcomesButNotSensitiveFailureData(bool dryRun, bool throttled,
        bool reflected, string expected)
    {
        await using var test = await TestApp.CreateAsync(handler: new ThrottledService());
        var app = test.App;
        var owner = await OwnerAsync(test);
        var connectionId = await InsertConnectionAsync(app.Db, owner, "strava", new { auth = "export", accountId = "athlete" });
        const string endpoint = "https://fitness.example.test";
        var destination = await RequestAsync(test, "/connections", J.Object(new
        {
            kind = "endurain",
            name = "Destination",
            config = new { endpoint, accountId = "member" },
            credentials = new { token = Bearer }
        }), HttpStatusCode.Created);
        var destinationId = destination.Str("id");
        var job = throttled ? Guid.NewGuid().ToString() : null;
        var title = reflected ? Bearer : "Morning run";
        await app.Db.ExecuteAsync("""
            INSERT INTO sync_records(owner_id,source_id,destination_id,source_account,destination_account,
                strava_id,title,idempotency_key,status,job_id,job_route,activity)
            VALUES($1,$2,$3,'athlete',$4,'123',$5,'synthetic-key',$6,$7,$8,$9)
            """, [owner, connectionId, destinationId, new JsonArray(endpoint, "member").ToJsonString(), title,
                throttled ? "awaiting_import" : "needs_reconciliation", job, job == null ? null : $"/api/v1/jobs/{job}",
                J.Object(new { title, stravaId = "123", type = "Run", start = "2026-01-15T12:00:00Z" })]);
        var call = J.Object(new { name = "fitness.syncActivities", connectionId, input = new { destinationId } });
        var ctx = await LeaseAsync(app, owner, call, dryRun);
        Task<JsonNode?> Run() => app.Tools.InvokeAsync(ctx, call);
        if (throttled)
        {
            var failure = await Assert.ThrowsAnyAsync<AppError>(Run);
            Assert.Equal(reflected ? "unsupported" : "rate_limited", failure.Code);
            if (!reflected) Assert.Equal(17, failure.RetryAfter);
        }
        else
        {
            var result = await Run();
            Assert.True(JsonNode.DeepEquals(result, await Run()));
            Assert.Single(await app.Db.QueryAsync("SELECT id FROM execution_events WHERE type='tool.started'"));
        }
        var saved = Assert.Single(await app.Db.QueryAsync("SELECT status,output AS \"json:output\",error FROM tool_invocations"));
        Assert.Equal(expected, saved.Str("status"));
        Assert.DoesNotContain(Bearer, saved.ToJsonString());
        if (reflected) Assert.Null(saved["output"]);
        else Assert.Equal(1, saved.Obj("output").Int("errorCount"));
    }

    [Fact]
    public async Task HistoryUsesUtcAndReplaysOnlyTheSameArgumentsUnderALiveLease()
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        const string since = "2026-01-15T13:00:00+01:00";
        var call = J.Object(new { name = "history.list", input = new { q = "example", since } });
        var ctx = await LeaseAsync(app, await OwnerAsync(test), call);
        await LeaseAsync(app, await OwnerAsync(test, "bob"), call);
        var result = await app.Tools.InvokeAsync(ctx, call);
        Assert.Equal(1, result.Int("total"));
        var row = Assert.IsType<JsonObject>(Assert.Single(result.Arr("items")));
        Assert.Equal(ctx.Id, row.Str("id"));
        Assert.Equal("2026-01-15T12:00:00.000Z", row.Str("createdAt"));
        Assert.DoesNotContain("spec", row);
        await app.Db.ExecuteAsync("UPDATE executions SET created_at=$2 WHERE id=$1",
            [ctx.Id, new DateTimeOffset(2026, 1, 15, 11, 59, 59, TimeSpan.Zero)]);
        var reordered = call.With(new { input = new { since, q = "example" } });
        Assert.True(JsonNode.DeepEquals(result, await app.Tools.InvokeAsync(ctx, reordered)));
        await ErrorAsync("conflict", () => app.Tools.InvokeAsync(ctx, call.With(new { input = new { since } })));
        await app.Db.ExecuteAsync("UPDATE executions SET lease_token=gen_random_uuid() WHERE id=$1", [ctx.Id]);
        await ErrorAsync("conflict", () => app.Tools.InvokeAsync(ctx, call));
    }

    [Fact]
    public async Task ChildAutomationUsesApprovedSnapshotAndRejectsAncestors()
    {
        await using var test = await TestApp.CreateAsync();
        var app = test.App;
        var owner = await OwnerAsync(test);
        var childSpec = Schema.Parse("automation", J.Object(new
        {
            type = "workflow",
            name = "Child",
            steps = new[] { new { id = "done", kind = "stop" } }
        }));
        var automationId = (await app.Db.OneAsync("INSERT INTO automations(owner_id,spec) VALUES($1,$2) RETURNING id",
            [owner, childSpec])).Str("id");
        var call = J.Object(new { name = "automations.run", input = new { automationId } });
        var ctx = await LeaseAsync(app, owner, call);
        ctx.Run["ancestry"] = new JsonArray(automationId);
        await Assert.ThrowsAsync<Suspension>(() => app.Tools.InvokeAsync(ctx, call));
        await ApproveAsync(test, ctx);
        await ErrorAsync("invalid", () => app.Tools.InvokeAsync(ctx, call));

        var next = await LeaseAsync(app, owner, call);
        var parent = Guid.NewGuid().ToString();
        next.Run["automationId"] = parent;
        await Assert.ThrowsAsync<Suspension>(() => app.Tools.InvokeAsync(next, call));
        Assert.Equal("Child", (await ApproveAsync(test, next)).Obj("automation").Str("name"));
        var result = await app.Tools.InvokeAsync(next, call);
        var child = Assert.Single(await app.Db.QueryAsync("SELECT id,ancestry AS \"json:ancestry\" FROM executions WHERE automation_id=$1",
            [automationId]));
        Assert.Equal(result.Str("executionId"), child.Str("id"));
        Assert.Equal(parent, Assert.Single(child.Strings("ancestry")));
    }
}
