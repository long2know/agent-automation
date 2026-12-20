namespace AgentAutomation.Tests;

public sealed partial class AgentsTests
{
    [Fact]
    public async Task ApprovalResumesTheExactBatchAndDoesNotReplayTheEarlierCallOrRebillTheProposal()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test, new
        {
            tools = new[] { new { name = "example.echo", mode = "read" }, new { name = "notifications.send", mode = "ask" } }
        });
        var attempts = 0;
        var mock = Mock(test, (request, _) => Task.FromResult(++attempts == 1
            ? Answer(request, "", Call("first", "example.echo", new { text = "Draft" }),
                Call("second", "notifications.send", new { message = "Announce" }))
            : Answer(request, "Complete")));
        Assert.Equal("approval", (await Assert.ThrowsAsync<Suspension>(() => f.RunAsync())).Reason);
        var approval = await RowAsync(f.Db, "SELECT id,key,details FROM approvals WHERE status='pending'");
        Assert.Equal("tool:review:turn:1:call:1", approval.Str("key"));
        Assert.Equal("Announce", approval.Obj("details").Obj("input").Str("message"));
        Assert.Empty(await f.Db.QueryAsync("SELECT id FROM notifications WHERE message='Announce'"));
        var saved = Assert.IsType<JsonObject>(await f.Ctx.LoadAsync("runtime:agent:review"));
        Assert.Equal("first", Assert.Single(saved.Obj("pending").Arr("results")).Str("callId"));
        var mismatched = saved.Copy();
        Assert.IsType<JsonObject>(mismatched.Obj("pending").Arr("results")[0])["callId"] = "second";
        await f.Ctx.SaveAsync("runtime:agent:review", mismatched);
        Assert.Equal("invalid", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        await f.Ctx.SaveAsync("runtime:agent:review", saved);
        var accept = J.Object(new { approve = true });
        var path = $"/approvals/{approval.Str("id")}";
        await SendAsync(test, HttpMethod.Post, path, accept, 404, "bob");
        await SendAsync(test, HttpMethod.Post, path, accept);
        var replacement = Guid.NewGuid().ToString();
        await f.Db.ExecuteAsync("UPDATE executions SET lease_token=$1 WHERE id=$2", [replacement, f.Ctx.Id]);
        f.Ctx.Run["leaseToken"] = replacement;
        Assert.Equal("Complete", (await f.RunAsync())?.ToString());
        Assert.Equal("Complete", (await f.RunAsync())?.ToString());
        Assert.Equal(2, mock.Requests.Count);
        Assert.Equal(["first", "second"], mock.Requests[1].Messages.Where(m => m.Str("role") == "tool").Select(m => m.Str("callId")));
        Assert.Single(await f.Db.QueryAsync("SELECT id FROM notifications WHERE message='Announce'"));
        Assert.Equal(2, (await f.Db.QueryAsync("SELECT id FROM execution_events WHERE type='tool.started'")).Count);
        Assert.Equal(2, (await f.Db.QueryAsync("SELECT id FROM usage_records")).Count);
    }

    [Fact]
    public async Task ApprovedDelegatesMustBeEnabledAndOwnedAndCannotBorrowToolMemoryOrRecursionRights()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test);
        var child = Guid.NewGuid().ToString();
        var disabled = Guid.NewGuid().ToString();
        var foreign = Guid.NewGuid().ToString();
        var other = await RowAsync(f.Db, "INSERT INTO users(uid,name) VALUES('bob','Other') RETURNING id");
        var childConfig = Schema.Parse("agent", J.Object(new
        {
            name = "Child",
            instructions = "Help",
            memory = true,
            delegates = new[] { f.Id },
            tools = new[] { new { name = "example.echo", mode = "allow" } }
        }));
        await f.Db.ExecuteAsync("""
            INSERT INTO agents(id,owner_id,config,version) VALUES($1,$2,$3,3),($4,$2,$5,1),($6,$7,$3,1)
            """, [child, f.Ctx.OwnerId, childConfig, disabled, childConfig.With(new { enabled = false }), foreign, other.Str("id")]);
        await f.Db.ExecuteAsync("INSERT INTO memory(owner_id,agent_id,text) VALUES($1,$2,'child preference')", [f.Ctx.OwnerId, child]);
        await f.ConfigureAsync(new
        {
            delegates = new[] { foreign, disabled, child },
            tools = new[] { new { name = "agent.delegate", mode = "ask", constraints = new { prompt = "Task" } } }
        });
        var stage = 0;
        var mock = Mock(test, async (request, _) =>
        {
            if (++stage == 1) return Answer(request, "", Call("send", "agent.delegate", new { agentId = child, prompt = "Task" }));
            if (stage == 2)
            {
                await request.Delta("Child reply");
                return Answer(request, "Child reply");
            }
            return Answer(request, "Final reply");
        });
        await Assert.ThrowsAsync<Suspension>(() => f.RunAsync());
        var tool = Assert.Single(Assert.Single(mock.Requests).Tools);
        Assert.Equal(child, Assert.Single(tool.Obj("inputSchema").Obj("properties").Obj("agentId").Strings("enum")));
        var pending = await RowAsync(f.Db, "SELECT id,action,details FROM approvals");
        Assert.Equal("agent.delegate", pending.Str("action"));
        var details = pending.Obj("details");
        Assert.True(JsonNode.DeepEquals(f.Model, details["model"]));
        Assert.True(JsonNode.DeepEquals(J.Object(new { id = child, version = 3 }), details["agent"]));
        Assert.Equal("Task", details.Obj("input").Str("prompt"));
        await SendAsync(test, HttpMethod.Post, $"/approvals/{pending.Str("id")}", J.Object(new { approve = true }));
        Assert.Equal("Final reply", (await f.RunAsync())?.ToString());
        Assert.Equal(3, mock.Requests.Count);
        Assert.Empty(mock.Requests[1].Tools);
        Assert.DoesNotContain("child preference", mock.Requests[1].Messages.ToJsonString());
        Assert.Equal("\"Child reply\"", mock.Requests[2].Messages.Last().Str("content"));
        Assert.Equal("Final reply", (await RowAsync(f.Db, "SELECT message FROM execution_events WHERE type='delta'")).Str("message"));
        Assert.Equal(3, (await f.Db.QueryAsync("SELECT key FROM usage_records")).Count);
    }

    [Fact]
    public async Task SkillSelectionUsesOnlyAssignedInstructionsScopedMemoryAndValidatedStructuredReplies()
    {
        await using var test = await TestApp.CreateAsync();
        var chosen = Guid.NewGuid().ToString();
        var ignored = Guid.NewGuid().ToString();
        var f = await LeaseAsync(test, new
        {
            memory = true,
            skillIds = new[] { ignored, chosen },
            tools = new[] { new { name = "example.echo", mode = "read" } }
        });
        var outputSchema = J.Object(new { type = "object", required = new[] { "ok" }, properties = new { ok = new { type = "boolean" } } });
        var skill = J.Object(new
        {
            name = "Weekly",
            instructions = "Review this week.",
            tools = new[] { "example.echo" },
            connectors = new[] { "example" },
            outputSchema
        });
        await f.Db.ExecuteAsync("INSERT INTO skills(id,owner_id,config,version) VALUES ($1,$2,$3,7),($4,$2,$5,2)",
            [chosen, f.Ctx.OwnerId, skill, ignored, J.Object(new { name = "Monthly", instructions = "Review this month." })]);
        var job = await RowAsync(f.Db, "INSERT INTO automations(owner_id,spec) VALUES($1,$2) RETURNING id", f.Ctx.OwnerId, f.Ctx.Spec);
        await f.Db.ExecuteAsync("""
            INSERT INTO memory(owner_id,agent_id,automation_id,text)
            VALUES ($1,$2,NULL,'Short replies'),($1,NULL,$3,'Only this job')
            """, [f.Ctx.OwnerId, f.Id, job.Str("id")]);
        var mock = Mock(test, async (request, _) =>
        {
            await request.Delta("{\"ok\":");
            return Answer(request, """{"ok":true}""");
        });
        f.Step["prompt"] = "Run {{ skill: Weekly }}";
        Assert.True((await f.RunAsync()).Bool("ok"));
        var request = Assert.Single(mock.Requests);
        Assert.True(JsonNode.DeepEquals(outputSchema, request.OutputSchema));
        Assert.Contains("Review this week.", request.Messages[0].Str("content"));
        Assert.DoesNotContain("Review this month.", request.Messages[0].Str("content"));
        Assert.Contains("Short replies", request.Messages[1].Str("content"));
        Assert.DoesNotContain("Only this job", request.Messages.ToJsonString());
        Assert.Equal("Run Use skill \"Weekly\"", request.Messages.Last().Str("content"));
        Assert.Equal("""{"ok":true}""", (await RowAsync(f.Db, "SELECT message FROM execution_events WHERE type='delta'")).Str("message"));
        await f.Db.ExecuteAsync("UPDATE skills SET version=8 WHERE id=$1", [chosen]);
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        await Assert.ThrowsAsync<AppError>(() => f.RunAsync("bad", f.Step.With(new { prompt = "{{skill:Other}}" })));
        await f.ConfigureAsync(new { tools = Array.Empty<object>() });
        Assert.Contains("not granted", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync("missing"))).Message);
        Assert.Single(mock.Requests);
    }

    [Theory]
    [InlineData("ungranted", "forbidden")]
    [InlineData("injected", "invalid")]
    [InlineData("revoked", "conflict")]
    [InlineData("tools", "budget_exhausted")]
    [InlineData("turns", "budget_exhausted")]
    public async Task UnauthorizedOrOverBudgetBatchesFailBeforeTheFirstTool(string scenario, string expected)
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test, new
        {
            tools = new[] { new { name = "example.echo", mode = "read" } },
            maxToolCalls = scenario == "tools" ? 1 : 2,
            maxTurns = scenario == "turns" ? 1 : 2
        });
        Mock(test, async (request, _) =>
        {
            if (scenario == "revoked") await f.ConfigureAsync(new { tools = Array.Empty<object>() });
            var second = scenario switch
            {
                "ungranted" => Call("b", "notifications.send", new { message = "Not authorized" }),
                "injected" => Call("b", "example.echo", new { text = "Hello", connectionId = Guid.NewGuid().ToString() }),
                _ => Call("b", "example.echo", new { text = "Second" })
            };
            var answer = Answer(request, "", Call("a", "example.echo", new { text = "First" }), second);
            answer.Usage["toolCalls"] = 0;
            return answer;
        });
        Assert.Equal(expected, (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        Assert.Empty(await f.Db.QueryAsync("SELECT key FROM tool_invocations"));
        Assert.Equal(2, (await RowAsync(f.Db, "SELECT tool_calls FROM usage_records")).Int("tool_calls"));
    }
}
