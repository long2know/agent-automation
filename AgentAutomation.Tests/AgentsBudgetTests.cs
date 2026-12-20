using System.Text;

namespace AgentAutomation.Tests;

public sealed partial class AgentsTests
{
    [Fact]
    public async Task BillablePrimaryFallbackAndRetryFailuresReduceTheRemainingBudgetIndependently()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test, new { maxTokens = 1000 });
        await f.ConfigureAsync(new { fallback = f.Model.With(new { model = "backup" }) });
        var attempts = 0;
        var mock = Mock(test, (request, _) =>
        {
            var reply = Answer(request, "Complete");
            if (++attempts < 3) throw new ModelFailure(new AppError(503, "unavailable", "Retry"), reply.Usage);
            return Task.FromResult(reply);
        });
        await Assert.ThrowsAsync<ModelFailure>(() => f.RunAsync());
        Assert.Equal("Complete", (await f.RunAsync())?.ToString());
        Assert.Equal("Complete", (await f.RunAsync())?.ToString());
        Assert.Equal(["member", "backup", "backup"], mock.Requests.Select(r => r.Model));
        var initial = mock.Requests[0].MaxTokens;
        Assert.Equal([initial, initial - 90, initial - 180], mock.Requests.Select(r => r.MaxTokens));
        Assert.Equal(3, (await f.Db.QueryAsync("SELECT DISTINCT key FROM usage_records")).Count);
    }

    [Fact]
    public async Task RejectedStructuredOutputIsChargedButNeverSavedOrStreamed()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test, new { outputSchema = new { type = "object" }, maxTurns = 1 });
        var mock = Mock(test, async (request, _) =>
        {
            await request.Delta("rejected-body");
            return Answer(request, "rejected-body");
        });
        Assert.Equal("invalid", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        Assert.Equal("budget_exhausted", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        Assert.Single(mock.Requests);
        Assert.Single(await f.Db.QueryAsync("SELECT key FROM usage_records"));
        Assert.Empty(await f.Db.QueryAsync("SELECT id FROM execution_events WHERE type='delta'"));
        var checkpoints = await f.Db.QueryAsync("SELECT value FROM checkpoints");
        Assert.DoesNotContain("rejected-body", J.Array(checkpoints).ToJsonString());
    }

    [Theory]
    [InlineData(600, 1000)]
    [InlineData(1000, 600)]
    public async Task AllStepsShareTheLowerMemberAndRunLimitsAndRecoverPendingReceipts(int member, int execution)
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test, maxTokens: execution, userLimit: member);
        var provider = Mock(test, (request, _) => Task.FromResult(Answer(request, "Done")));
        await f.RunAsync();
        Task<ModelBudget> Search(string key) => test.App.Agents.DirectSearchBudgetAsync(f.Ctx with { Key = key }, f.Model);
        var first = await Search("first");
        Assert.Equal(510, first.Tokens);
        var usage = f.Model.With(new { inputTokens = 100, outputTokens = 50, durationMs = 5, toolCalls = 1 });
        await first.ChargeAsync(usage);
        await first.ChargeAsync(usage);
        Assert.Equal("budget_exhausted", (await Assert.ThrowsAsync<AppError>(() => Search("first"))).Code);
        // Simulate a worker loss between committing a billed search receipt and inserting its usage.
        var ledger = Assert.IsType<JsonObject>(await f.Ctx.LoadAsync("runtime:usage"));
        ledger["lost:search"] = J.Object(new { search = "charged", tokens = 150, tools = 0, receipt = usage.With(new { toolCalls = 0 }) });
        await f.Ctx.SaveAsync("runtime:usage", ledger);
        Assert.Equal("budget_exhausted", (await Assert.ThrowsAsync<AppError>(() => Search("lost"))).Code);
        var next = await Search("second");
        Assert.Equal(210, next.Tokens);
        await next.ChargeAsync(f.Model.With(new { durationMs = 5, toolCalls = 1 }));
        Assert.Equal("budget_exhausted", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync("later"))).Code);
        Assert.Single(provider.Requests);
        var rows = await f.Db.QueryAsync("SELECT key,tool_calls FROM usage_records");
        Assert.Equal(4, rows.Count);
        Assert.All(rows, r => Assert.Equal(0, r.Int("tool_calls")));
    }

    [Fact]
    public async Task PromptSearchChoiceOnlyNarrowsEligibleGrantsAndRejectsMultipleSearchesBeforeDispatch()
    {
        var options = TestApp.Settings() with { Search = new(true, "synthetic-brave-key", 10, "http://searxng.test") };
        await using var test = await TestApp.CreateAsync(options);
        var f = await LeaseAsync(test);
        await f.ConfigureAsync(new
        {
            tools = new object[]
            {
                new { name = "search.azure", mode = "allow", connectionId = f.Model.Str("providerId") },
                new { name = "search.searxng", mode = "ask" },
                new { name = "search.brave", mode = "allow" }
            }
        });
        var mock = Mock(test, (request, _) => Task.FromResult(Answer(request, "Done")));
        await f.RunAsync();
        await f.RunAsync("chosen", f.Step.With(new { webSearch = "searxng" }));
        await f.RunAsync("azure", f.Step.With(new { webSearch = "azure" }));
        await f.RunAsync("disabled", f.Step.With(new { webSearch = "off" }));
        await f.RunAsync("unsupported", f.Step.With(new { webSearch = "azure", model = f.Model.With(new { model = "backup" }) }));
        Assert.Equal(["search.brave", "search.searxng", "search.azure", null, null],
            mock.Requests.Select(r => r.Tools.SingleOrDefault().Text("name")));
        Mock(test, (request, _) => Task.FromResult(Answer(request, "",
            Call("a", "search.brave", new { query = "Public news" }), Call("b", "search.brave", new { query = "Weather" }))));
        Assert.Equal("budget_exhausted", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync("multiple"))).Code);
        Assert.Empty(await f.Db.QueryAsync("SELECT key FROM tool_invocations"));
    }

    private sealed class SearchHandler : HttpMessageHandler
    {
        public List<JsonObject> Requests { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var content = Assert.IsAssignableFrom<HttpContent>(request.Content);
            Requests.Add(Assert.IsType<JsonObject>(JsonNode.Parse(await content.ReadAsStringAsync(cancellationToken))));
            var value = J.Object(new
            {
                type = "response.completed",
                response = new
                {
                    status = "completed",
                    output = new object[]
                    {
                        new { type = "web_search_call", status = "completed" },
                        new { type = "message", role = "assistant", content = new[] { new { type = "output_text", text = "News" } } }
                    },
                    usage = new { input_tokens = 300, output_tokens = 200 }
                }
            });
            return new() { Content = new StringContent($"data: {value.ToJsonString()}\n\n", Encoding.UTF8, "text/event-stream") };
        }
    }

    [Fact]
    public async Task HostedSearchResumesApprovalWithOneSlotOneChargeAndHistoryOnlySchema()
    {
        var handler = new SearchHandler();
        await using var test = await TestApp.CreateAsync(handler: handler);
        var f = await LeaseAsync(test, new { maxTurns = 2, maxToolCalls = 1, maxTokens = 3000 });
        var providerId = f.Model.Str("providerId");
        await StoreKeyAsync(f, "synthetic-only");
        await f.ConfigureAsync(new { tools = new[] { new { name = "search.azure", mode = "ask", connectionId = providerId } } });
        var mock = Mock(test, (request, _) => Task.FromResult(request.Messages.Last().Str("role") == "tool"
            ? Answer(request, "Summary") : Answer(request, "", Call("lookup", "search.azure", new { query = "Public news" }))));
        await Assert.ThrowsAsync<Suspension>(() => f.RunAsync());
        Assert.Empty(handler.Requests);
        var approval = await RowAsync(f.Db, "SELECT id FROM approvals");
        await SendAsync(test, HttpMethod.Post, $"/approvals/{approval.Str("id")}", J.Object(new { approve = true }));
        Assert.Equal("Summary", (await f.RunAsync())?.ToString());
        Assert.Equal("Summary", (await f.RunAsync())?.ToString());
        var sent = Assert.Single(handler.Requests);
        Assert.Equal("member", sent.Str("model"));
        Assert.Equal("Public news", sent.Str("input"));
        Assert.Equal(2, mock.Requests.Count);
        Assert.Empty(mock.Requests[1].Tools);
        Assert.Equal("search.azure", Assert.Single(Assert.IsType<JsonArray>(mock.Requests[1].HistoryTools)).Str("name"));
        Assert.InRange(mock.Requests[1].MaxTokens, 1, 2409);
        var search = await RowAsync(f.Db, "SELECT * FROM usage_records WHERE key LIKE '%:search'");
        Assert.Equal(0, search.Int("tool_calls"));
        Assert.Equal(500, search.Int("input_tokens") + search.Int("output_tokens"));
    }

    [Fact]
    public async Task DelegatesInheritSearchApprovalAndShareThePromptSlotAfterRetry()
    {
        var handler = new SearchHandler();
        await using var test = await TestApp.CreateAsync(handler: handler);
        var f = await LeaseAsync(test);
        await StoreKeyAsync(f, "synthetic-only");
        var grant = J.Object(new { name = "search.azure", mode = "allow", connectionId = f.Model.Str("providerId") });
        var child = await RowAsync(f.Db, "INSERT INTO agents(owner_id,config) VALUES($1,$2) RETURNING id",
            f.Ctx.OwnerId, f.Agent.With(new { name = "Child", tools = new[] { grant } }));
        var agentId = child.Str("id");
        await f.ConfigureAsync(new { delegates = new[] { agentId }, tools = new[] { grant.With(new { mode = "ask" }) } });
        var stage = 0;
        var mock = Mock(test, (request, _) => Task.FromResult((++stage) switch
        {
            1 => Answer(request, "", Call("child", "agent.delegate", new { agentId, prompt = "Research" })),
            3 => Answer(request, "Child summary"),
            4 => throw new AppError(503, "unavailable", "Retry"),
            _ => Answer(request, "", Call("search", "search.azure", new { query = "Public news" }))
        }));
        await Assert.ThrowsAsync<Suspension>(() => f.RunAsync());
        var approval = await RowAsync(f.Db, "SELECT id,action FROM approvals");
        Assert.Equal("search.azure", approval.Str("action"));
        await SendAsync(test, HttpMethod.Post, $"/approvals/{approval.Str("id")}", J.Object(new { approve = true }));
        Assert.Equal("unavailable", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        Assert.Equal("budget_exhausted", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        Assert.Single(handler.Requests);
        Assert.All(mock.Requests.Skip(2), request => Assert.DoesNotContain(request.Tools, t => t.Str("name") == "search.azure"));
    }

    [Fact]
    public void CompactionKeepsPromptAndLatestToolBatchIntact()
    {
        var input = AgentInput.Compact([
            J.Object(new { role = "system", content = "System" }),
            J.Object(new { role = "user", content = "prior" }),
            J.Object(new { role = "assistant", content = new string('a', 2000) }),
            J.Object(new { role = "user", content = "now" }),
            J.Object(new { role = "assistant", content = "", calls = new[] { Call("new", "example.echo", new { text = "new" }) } }),
            J.Object(new { role = "tool", callId = "new", content = new string('b', 2000) })
        ], [], null, 500);
        Assert.Equal(["system", "user", "assistant", "tool"], input.Messages.Select(m => m.Str("role")));
        Assert.Equal("now", input.Messages[1].Str("content"));
        Assert.Contains("truncated", input.Messages[3].Str("content"));
        Assert.InRange(input.MaxTokens, 1, 499);
    }
}
