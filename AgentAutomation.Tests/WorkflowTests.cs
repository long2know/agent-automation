using System.Net;

namespace AgentAutomation.Tests;

public sealed partial class WorkflowTests
{
    private sealed class Clock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private static async Task<JsonObject> RowAsync(Db db, string sql, params object?[] args) =>
        Assert.Single(await db.QueryAsync(sql, args));

    private static async Task<JsonObject> RequestAsync(TestApp test, HttpMethod method, string path,
        JsonObject? body = null, string uid = "alice")
    {
        using var response = await test.SendAsync(method, path, body, uid);
        response.EnsureSuccessStatusCode();
        return Assert.IsType<JsonObject>(JsonNode.Parse(await response.Content.ReadAsStringAsync()));
    }

    private static async Task<RunContext> LeaseAsync(TestApp test, object[] steps, bool dryRun = false)
    {
        var db = test.App.Db;
        var owner = await RowAsync(db, "INSERT INTO users(uid,name) VALUES('alice','Test alice') RETURNING id");
        var ownerId = owner.Str("id");
        var spec = J.Object(new { name = "Example", type = "workflow", enabled = true, approvalSeconds = 90, steps });
        var job = await RowAsync(db, "INSERT INTO automations(owner_id,spec) VALUES($1,$2) RETURNING id", ownerId, spec);
        var leaseToken = Guid.NewGuid().ToString();
        var run = await RowAsync(db, """
            INSERT INTO executions(owner_id,automation_id,spec,source,status,dry_run,lease_token,lease_until)
            VALUES($1,$2,$3,'manual','running',$4,$5,$6)
            RETURNING id,name,owner_id AS "ownerId",automation_id AS "automationId",source,status
            """, ownerId, job.Str("id"), spec, dryRun, leaseToken, DateTimeOffset.UtcNow.AddMinutes(5));
        return new RunContext(test.App, run.With(new { spec, leaseToken, dryRun, ancestry = Array.Empty<string>() }),
            "workflow", default);
    }

    [Fact]
    public void ReferencesPreserveJsonTypesAndCannotReinterpretDataOrSelectSkills()
    {
        var outputs = J.Object(new
        {
            load = new { count = 4, old = (string?)null, items = new[] { new { active = false } }, text = "{{other}}" }
        });
        var step = J.Object(new
        {
            id = "x",
            kind = "transform",
            value = new { nested = new[] { "{{load.items.0}}", "{{load.count}}", "{{load.old}}" }, text = "{{load.text}}" }
        });
        var projected = WorkflowExpressions.Resolve(step, outputs);
        Assert.True(JsonNode.DeepEquals(projected["value"],
            JsonNode.Parse("""{"nested":[{"active":false},4,null],"text":"{{other}}"}""")));
        var agent = J.Object(new { id = "a", kind = "agent", agentId = Guid.NewGuid().ToString(), prompt = "{{skill:Review}} {{load.items}}" });
        Assert.Equal("""{{skill:Review}} [{"active":false}]""", WorkflowExpressions.Resolve(agent, outputs).Str("prompt"));
        var injected = agent.With(new { prompt = "{{source}}" });
        Assert.Throws<AppError>(() => WorkflowExpressions.Resolve(injected, J.Object(new { source = "{{skill:Other}}" })));
        foreach (var path in new[] { "load.constructor", "load.__proto__", "load.toString", "load[0]", "load..count", "future" })
        {
            var invalid = step.With(new { value = new { field = "{{" + path + "}}" } });
            Assert.ThrowsAny<AppError>(() => WorkflowExpressions.Resolve(invalid, outputs));
        }
        bool Match(string path, string op, object? value = null, JsonNode? previous = null) =>
            WorkflowExpressions.Matches(J.Object(new { path, @operator = op, value }), outputs, previous);
        Assert.True(Match("load.old", "exists"));
        Assert.True(Match("load.old", "eq"));
        Assert.False(Match("load.missing", "ne", 1));
        Assert.False(Match("load.count", "gte", "2"));
        Assert.True(Match("load.count", "eq", "{{load.count}}"));
        Assert.False(Match("load.count", "changed"));
        Assert.True(Match("load.count", "changed", previous: J.Object(new { load = new { count = 3 } })));
    }

    [Fact]
    public async Task ResumePreservesPartialResultsWaitDeadlineAndFalseConditions()
    {
        var clock = new Clock(DateTimeOffset.UtcNow);
        await using var test = await TestApp.CreateAsync(clock: clock);
        var ctx = await LeaseAsync(test,
        [
            new { id = "load", kind = "tool", tool = "example.echo", input = new { text = "requested" } },
            new { id = "delay", kind = "wait", seconds = 15 },
            new { id = "state", kind = "transform", value = new { count = 1, text = "{{load.text}}" } },
            new { id = "skip", kind = "notify", message = "unused", when = new { path = "state.count", @operator = "lt", value = 1 } },
            new { id = "check", kind = "condition", condition = new { path = "state.count", @operator = "changed" } },
            new { id = "never", kind = "notify", message = "unused" }
        ]);
        var db = test.App.Db;
        await db.ExecuteAsync("""
            INSERT INTO tool_invocations(execution_id,key,name,input,status,output)
            VALUES ($1,'load','example.echo','{"text":"requested"}','partial','{"text":"saved"}')
            """, [ctx.Id]);
        await db.ExecuteAsync("""
            INSERT INTO executions(owner_id,automation_id,source,spec,status,dry_run,result,finished_at)
            VALUES ($1,$2,'manual',$3,'succeeded',false,'{"state":{"count":1}}',$4),
                   ($1,$2,'manual',$3,'succeeded',true,'{"state":{"count":5}}',now())
            """, [ctx.OwnerId, ctx.AutomationId, ctx.Spec, DateTimeOffset.UtcNow.AddDays(-1)]);
        Task<JsonNode?> Execute() => test.App.Workflows.ExecuteAsync(ctx);
        var pause = await Assert.ThrowsAsync<Suspension>(Execute);
        Assert.Equal("waiting", pause.Reason);
        var saved = await RowAsync(db, "SELECT status FROM execution_steps WHERE execution_id=$1 AND key='load'", ctx.Id);
        Assert.Equal("partial", saved.Str("status"));
        var delay = Assert.IsType<JsonObject>(ctx.Spec.Arr("steps")[1]);
        delay["seconds"] = 20;
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(Execute)).Code);
        delay["seconds"] = 15;
        clock.Now = pause.Until.AddMilliseconds(-1);
        Assert.Equal(pause.Until, (await Assert.ThrowsAsync<Suspension>(Execute)).Until);
        clock.Now = pause.Until;
        var expected = JsonNode.Parse("""
            {"load":{"text":"saved"},"delay":{"seconds":15},"state":{"count":1,"text":"saved"},"check":false}
            """);
        Assert.True(JsonNode.DeepEquals(expected, await Execute()));
        Assert.True(JsonNode.DeepEquals(expected, await Execute()));
        Assert.Empty(await db.QueryAsync("SELECT id FROM notifications"));
        Assert.Single(await db.QueryAsync("SELECT id FROM execution_events WHERE type='step.partial'"));
        Assert.Single(await db.QueryAsync("SELECT key FROM execution_steps WHERE status='skipped'"));
    }

    [Fact]
    public async Task DryRunsValidateToolsButSkipSideEffectsAndUnavailablePreviewOutputs()
    {
        await using var test = await TestApp.CreateAsync();
        var id = Guid.NewGuid().ToString();
        var ctx = await LeaseAsync(test,
        [
            new { id = "inspect", kind = "tool", tool = "notifications.send", approval = true, input = new { message = "Hi" } },
            new { id = "join", kind = "transform", value = new { field = "{{inspect.queued}}" } },
            new { id = "agent", kind = "agent", agentId = id, prompt = "Review" },
            new { id = "followUp", kind = "tool", tool = "example.echo", input = new { text = "{{agent.result}}" } },
            new { id = "message", kind = "notify", message = "{{agent}}" },
            new { id = "review", kind = "approval", message = "Continue?" },
            new { id = "health", kind = "health", connectionId = id },
            new { id = "delay", kind = "wait", seconds = 10 }
        ], dryRun: true);
        var result = Assert.IsType<JsonObject>(await test.App.Workflows.ExecuteAsync(ctx));
        Assert.Single(result);
        Assert.True(result.Obj("inspect").Bool("dryRun"));
        Assert.Empty(await test.App.Db.QueryAsync("SELECT id FROM notifications UNION ALL SELECT id FROM approvals"));
        Assert.Equal(7, (await RowAsync(test.App.Db, "SELECT count(*) AS n FROM execution_steps WHERE status='skipped'")).Int("n"));
    }

    [Fact]
    public async Task ConcurrentProposalsBindActionAndTypedInputsToOneLeaseAndOneUrgentAlert()
    {
        await using var test = await TestApp.CreateAsync();
        var ctx = await LeaseAsync(test, [new { id = "review", kind = "approval", message = "Check" }]);
        var details = J.Object(new { input = new { count = 3, active = false }, connectionId = Guid.NewGuid().ToString() });
        Task Propose() => ctx.ApproveAsync("review", "records.update", details);
        var attempts = await Task.WhenAll(Assert.ThrowsAsync<Suspension>(Propose), Assert.ThrowsAsync<Suspension>(Propose));
        Assert.Equal(attempts[0].Until, attempts[1].Until);
        var db = test.App.Db;
        var pending = await RowAsync(db, "SELECT id FROM approvals");
        var alert = await RowAsync(db, "SELECT dedup_key,status FROM notifications");
        Assert.Equal($"approval:{pending.Str("id")}", alert.Str("dedup_key"));
        Assert.Equal("sent", alert.Str("status"));
        await db.ExecuteAsync("UPDATE approvals SET status='approved'");
        await ctx.ApproveAsync("review", "records.update", details.With(new { input = new { active = false, count = 3 } }));
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() =>
            ctx.ApproveAsync("review", "records.delete", details))).Code);
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() =>
            ctx.ApproveAsync("review", "records.update", details.With(new { input = new { active = false, count = "3" } })))).Code);
        Assert.Equal("invalid", (await Assert.ThrowsAsync<AppError>(() =>
            ctx.ApproveAsync("another", "records.update", J.Object(new { access_token = "synthetic" })))).Code);
        await db.ExecuteAsync("UPDATE executions SET cancel_requested=true WHERE id=$1", [ctx.Id]);
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() => test.App.Workflows.ExecuteAsync(ctx))).Code);
        await db.ExecuteAsync("UPDATE executions SET cancel_requested=false WHERE id=$1", [ctx.Id]);
        await db.ExecuteAsync("UPDATE executions SET lease_token=gen_random_uuid() WHERE id=$1", [ctx.Id]);
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(Propose)).Code);
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() => test.App.Workflows.ExecuteAsync(ctx))).Code);
        Assert.Empty(await db.QueryAsync("SELECT key FROM execution_steps"));
    }

    [Fact]
    public async Task ApprovalRollsBackWithItsAlertButCommitsExpiryBeforeRefusing()
    {
        await using var test = await TestApp.CreateAsync();
        var ctx = await LeaseAsync(test, [new { id = "review", kind = "approval", message = "Check" }]);
        var db = test.App.Db;
        Task Propose() => ctx.ApproveAsync("review", "Publish", new JsonObject());
        await db.ExecuteAsync("UPDATE users SET enabled=false WHERE id=$1", [ctx.OwnerId]);
        Assert.Equal("not_found", (await Assert.ThrowsAsync<AppError>(Propose)).Code);
        Assert.Empty(await db.QueryAsync("SELECT id FROM approvals"));
        await db.ExecuteAsync("UPDATE users SET enabled=true WHERE id=$1", [ctx.OwnerId]);
        await Assert.ThrowsAsync<Suspension>(Propose);
        await db.ExecuteAsync("UPDATE approvals SET expires_at=$1", [DateTimeOffset.UtcNow.AddMinutes(-1)]);
        Assert.Equal("approval_expired", (await Assert.ThrowsAsync<AppError>(Propose)).Code);
        Assert.Equal("expired", (await RowAsync(db, "SELECT status FROM approvals")).Str("status"));
        Assert.Single(await db.QueryAsync("SELECT id FROM audit_events WHERE action='approval.expired'"));
    }

    [Theory]
    [InlineData("approved")]
    [InlineData("rejected")]
    [InlineData("expired")]
    public async Task ApprovalRoutesEnforceOwnershipStrictDecisionsAndSingleResume(string decision)
    {
        await using var test = await TestApp.CreateAsync();
        var job = await RequestAsync(test, HttpMethod.Post, "/api/automations", J.Object(new
        {
            name = "Report",
            type = "workflow",
            notification = new { policy = "never" },
            steps = new object[]
            {
                new { id = "batch", kind = "transform", value = new { count = 3 } },
                new { id = "send", kind = "tool", tool = "notifications.send", input = new { message = "Activities: {{batch.count}}" }, approval = true }
            }
        }));
        var run = await RequestAsync(test, HttpMethod.Post, $"/api/automations/{job.Str("id")}/run", new JsonObject());
        var executionId = run.Str("id");
        Assert.True(await test.App.Scheduler.RunNextAsync("worker-a", default));
        var query = $"/api/approvals?q=notifications&status=pending&executionId={executionId}";
        var proposal = Assert.Single((await RequestAsync(test, HttpMethod.Get, query)).Arr("items"));
        Assert.Equal("Activities: 3", proposal.Obj("details").Obj("input").Str("message"));
        Assert.Empty((await RequestAsync(test, HttpMethod.Get, query, uid: "bob")).Arr("items"));
        var path = $"/api/approvals/{proposal.Str("id")}";
        var body = J.Object(new { approve = decision != "rejected" });
        Assert.Equal(HttpStatusCode.NotFound, (await test.SendAsync(HttpMethod.Post, path, body, "bob")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await test.SendAsync(HttpMethod.Post, path, body.With(new { input = "other" }))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await test.SendAsync(HttpMethod.Post, path, J.Object(new { approve = "false" }))).StatusCode);
        if (decision == "expired")
            await test.App.Db.ExecuteAsync("UPDATE approvals SET expires_at=$1", [DateTimeOffset.UtcNow.AddMinutes(-1)]);
        var response = await test.SendAsync(HttpMethod.Post, path, body);
        Assert.Equal(decision == "expired" ? HttpStatusCode.Conflict : HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, (await test.SendAsync(HttpMethod.Post, path, body)).StatusCode);
        Assert.True(await test.App.Scheduler.RunNextAsync("worker-b", default));
        Assert.Equal(decision, (await RowAsync(test.App.Db, "SELECT status FROM approvals")).Str("status"));
        var result = await RowAsync(test.App.Db, "SELECT status FROM executions WHERE id=$1", executionId);
        Assert.Equal(decision == "approved" ? "succeeded" : "failed", result.Str("status"));
        var sent = await test.App.Db.QueryAsync("SELECT message FROM notifications WHERE message='Activities: 3'");
        if (decision == "approved") Assert.Single(sent);
        else Assert.Empty(sent);
    }
}
