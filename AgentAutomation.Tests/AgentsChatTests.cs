namespace AgentAutomation.Tests;

public sealed partial class AgentsTests
{
    [Fact]
    public async Task ChatQueuesOneTurnAtATimeKeepsRoutingAndUsesOwnerSpecificManagedDefaults()
    {
        var azure = new AzureOptions(J.Object(new
        {
            endpoint = "https://models.example.test",
            auth = "key",
            defaultModel = "managed",
            deployments = new[] { new { id = "managed" }, new { id = "selected" } }
        }), "synthetic-azure-key", ["authentik:alice"]);
        var local = new OllamaOptions("http://ollama.test:11434", "local:8b", 512, ["authentik:alice"]);
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { Azure = azure, Ollama = local });
        var agent = await SendAsync(test, HttpMethod.Post, "/agents",
            J.Object(new { name = "Chat", instructions = "Respond briefly.", reasoning = "low" }), 201);
        var agentId = agent.Str("id");
        var providers = (await SendAsync(test, HttpMethod.Get, "/connections")).Arr("items");
        var selected = new { providerId = providers.Single(c => c.Str("kind") == "azure").Str("id"), model = "selected" };
        var ollama = new { providerId = providers.Single(c => c.Str("kind") == "ollama").Str("id"), model = local.Model };
        var turns = 0;
        var mock = Mock(test, (request, _) => Task.FromResult(Answer(request, $"Reply {++turns}")));
        var input = J.Object(new { agentId, prompt = "Plan   the week", model = selected, reasoning = "high", webSearch = "off" });
        var first = await SendAsync(test, HttpMethod.Post, "/chat", input, 202);
        var conversationId = first.Str("conversationId");
        var path = $"/conversations/{conversationId}";
        var next = J.Object(new { agentId, conversationId, prompt = "More" });
        await SendAsync(test, HttpMethod.Post, "/chat", next, 409);
        await SendAsync(test, HttpMethod.Delete, path, status: 409);
        await SendAsync(test, HttpMethod.Get, path + "/messages", status: 404, uid: "bob");
        await SendAsync(test, HttpMethod.Post, "/chat", next, 404, "bob");
        var queued = await RowAsync(test.App.Db, "SELECT source,conversation_id,spec FROM executions WHERE id=$1", first.Str("executionId"));
        Assert.Equal("chat", queued.Str("source"));
        Assert.Equal(conversationId, queued.Str("conversation_id"));
        Assert.Equal("off", queued.Obj("spec").Arr("steps")[0].Str("webSearch"));
        var prompt = Assert.Single((await SendAsync(test, HttpMethod.Get, path + "/messages")).Arr("items"));
        Assert.Equal(first.Str("executionId"), prompt.Str("executionId"));
        Assert.True(await test.App.Scheduler.RunNextAsync("worker", default));

        foreach (var followUp in new[] { next, next.With(new { model = ollama }), next.With(new { model = (string?)null }) })
        {
            var sent = await SendAsync(test, HttpMethod.Post, "/chat", followUp, 202);
            Assert.Equal(conversationId, sent.Str("conversationId"));
            var run = await RowAsync(test.App.Db, "SELECT spec FROM executions WHERE id=$1", sent.Str("executionId"));
            Assert.Null(run.Obj("spec").Arr("steps")[0]?["webSearch"]);
            Assert.True(await test.App.Scheduler.RunNextAsync("worker", default));
        }
        Assert.Equal(["selected", "selected", local.Model, "managed"], mock.Requests.Select(r => r.Model));
        Assert.Equal(["high", "high", null, "low"], mock.Requests.Select(r => r.Reasoning));
        Assert.InRange(mock.Requests[2].MaxTokens, 1, local.ContextLength - 1);
        Assert.Equal(["Plan   the week", "Reply 1", "More"], mock.Requests[1].Messages.Skip(1).Select(m => m.Str("content")));
        var listed = Assert.Single((await SendAsync(test, HttpMethod.Get, "/conversations?q=WEEK")).Arr("items"));
        Assert.Equal("Plan the week", listed.Str("title"));
        Assert.Null(listed?["model"]);
        Assert.Null(listed?["reasoning"]);
        var history = await SendAsync(test, HttpMethod.Get, path + "/messages?q=reply&limit=1");
        Assert.Equal(4, history.Int("total"));
        Assert.Equal("Reply 4", Assert.Single(history.Arr("items")).Str("content"));
        await SendAsync(test, HttpMethod.Delete, path, status: 204);
        await SendAsync(test, HttpMethod.Get, path + "/messages", status: 404);
        Assert.Empty(await test.App.Db.QueryAsync("SELECT id FROM messages"));
        Assert.Single(await test.App.Db.QueryAsync("SELECT id FROM audit_events WHERE action='conversation.deleted'"));
    }

    [Fact]
    public async Task ChatValidatesInputOwnershipAndStoredProviderAccessBeforeEnqueue()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test);
        var message = J.Object(new { agentId = f.Id, prompt = "Question" });
        await SendAsync(test, HttpMethod.Post, "/chat", message.With(new { ownerId = f.Ctx.OwnerId }), 400);
        await SendAsync(test, HttpMethod.Post, "/chat", message.With(new { webSearch = "unknown" }), 400);
        await SendAsync(test, HttpMethod.Post, "/chat", message.With(new { prompt = "password=synthetic" }), 400);
        await SendAsync(test, HttpMethod.Post, "/chat", message.With(new { conversationId = Guid.NewGuid().ToString() }), 404);
        var stored = await RowAsync(f.Db, """
            INSERT INTO conversations(owner_id,agent_id,title,model,reasoning) VALUES($1,$2,'Plan',$3,'high') RETURNING id
            """, f.Ctx.OwnerId, f.Id, f.Model);
        var followUp = message.With(new { conversationId = stored.Str("id") });
        await f.Db.ExecuteAsync("UPDATE connections SET status='disconnected'");
        await SendAsync(test, HttpMethod.Post, "/chat", followUp, 403);
        Assert.Empty(await f.Db.QueryAsync("SELECT id FROM messages"));
        Assert.Empty(await f.Db.QueryAsync("SELECT id FROM executions WHERE source='chat'"));
        await SendAsync(test, HttpMethod.Post, "/chat", followUp.With(new { model = (string?)null }), 202);
        var step = (await RowAsync(f.Db, "SELECT spec FROM executions WHERE source='chat'")).Obj("spec").Arr("steps")[0];
        Assert.Null(step?["model"]);
        Assert.Null(step?["reasoning"]);
    }

    [Fact]
    public async Task AgentAndJobSessionsKeepPriorStepsSeparateAndRejectChangedPromptsUnderLease()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test);
        var mock = Mock(test, (request, _) => Task.FromResult(Answer(request, "Draft")));
        var agent = f.Step.With(new { session = "agent" });
        await f.RunAsync(step: agent);
        var second = agent.With(new { prompt = "Polish it" });
        await f.RunAsync("polish", second);
        Assert.Equal(["Hello", "Draft", "Polish it"], mock.Requests[1].Messages.Skip(1).Select(m => m.Str("content")));
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() => AgentChat.OpenAsync(f.Ctx, second, "Agent"))).Code);
        var conversation = await RowAsync(f.Db, "SELECT id,session_key FROM conversations");
        Assert.Equal("agent", conversation.Str("session_key"));
        await SendAsync(test, HttpMethod.Delete, $"/conversations/{conversation.Str("id")}", status: 409);
        var jobStep = f.Step.With(new { session = "job" });
        await Assert.ThrowsAsync<AppError>(() => f.RunAsync("job", jobStep));
        var job = await RowAsync(f.Db, "INSERT INTO automations(owner_id,spec) VALUES($1,$2) RETURNING id", f.Ctx.OwnerId, f.Ctx.Spec);
        f.Ctx.Run["automationId"] = job.Str("id");
        await f.RunAsync("job", jobStep);
        await f.RunAsync("fresh");
        Assert.All(mock.Requests.Skip(2), r => Assert.Equal(["system", "user"], r.Messages.Select(m => m.Str("role"))));
        Assert.Equal(2, (await f.Db.QueryAsync("SELECT id FROM conversations")).Count);
        Assert.Equal(6, (await f.Db.QueryAsync("SELECT id FROM messages")).Count);
    }
}
