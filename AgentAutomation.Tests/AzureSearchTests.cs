using System.Net;

namespace AgentAutomation.Tests;

public sealed partial class AzureTests
{
    private const string BraveKey = "synthetic-brave-key";
    private const string PublicQuery = "public & current";
    private static readonly SearchOptions SearchSettings = new(true, BraveKey, 2, "http://searxng:8080/");

    private static RunContext Context(App app) => new(app, J.Object(new
    {
        id = Guid.NewGuid(),
        ownerId = Guid.NewGuid(),
        leaseToken = Guid.NewGuid(),
        spec = new { name = "Public search", maxTokens = 256 }
    }), "search-step", default);

    private static JsonObject SearchCall(string provider, string query = PublicQuery)
    {
        var call = J.Object(new { name = "search." + provider, input = new { query } });
        if (provider == "azure") call["connectionId"] = ProviderId;
        return call;
    }

    [Fact]
    public async Task BraveCountsFailedAttemptsAcrossOwnersAndFiltersUnsafeOrDuplicateLinks()
    {
        var clock = new Clock();
        var limit = Json(new { message = BraveKey }, HttpStatusCode.TooManyRequests);
        limit.Headers.Add("Retry-After", "20");
        var handler = new Handler(limit, Json(new
        {
            web = new
            {
                results = new object[]
                {
                    new { url = "https://EXAMPLE.test/a", title = "<b>Title</b>", description = "A\n<i>result</i> &amp; data" },
                    new { url = "https://example.test/a" },
                    new { url = "javascript:alert(1)" },
                    new { url = "https://user:private@example.test" },
                    new { url = "https://example.test/?%74oken=private" },
                    new { url = "https://example.test/echo", description = new string('x', 1198) + BraveKey },
                    new { url = "https://example.test/long", description = new string('x', 1199) + "🎈" }
                }
            }
        }), Json(new { web = new { results = Array.Empty<object>() } }));
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { Search = SearchSettings }, handler, clock);
        var search = test.App.Search;
        foreach (var query in new[] { "x\ny", "x\u2028y", BraveKey, "token=private", new string('x', 301) })
            await Assert.ThrowsAsync<AppError>(() => search.ExecuteAsync(Context(test.App), SearchCall("brave", query), null));
        Assert.Empty(handler.Requests);
        Task<JsonNode?> Run() => search.ExecuteAsync(Context(test.App), SearchCall("brave", $" {PublicQuery} "), null);
        var rejected = await Assert.ThrowsAsync<AppError>(Run);
        Assert.False(rejected.Retryable);
        Assert.Equal(20, rejected.RetryAfter);
        var output = await Run();
        var links = output.Arr("results");
        Assert.Equal(2, links.Count);
        Assert.True(JsonNode.DeepEquals(links[0], J.Object(new { title = "Title", url = "https://example.test/a", snippet = "A result & data" })));
        Assert.EndsWith("\uFFFD", links[1].Str("snippet"));
        Assert.Equal("quota", (await Assert.ThrowsAsync<AppError>(Run)).Code);
        Assert.Equal(2, handler.Requests.Count);
        clock.Now = clock.Now.AddSeconds(1);
        Assert.Empty((await Run()).Arr("results"));
        Assert.All(handler.Requests, request =>
        {
            Assert.Equal(BraveKey, request.Subscription);
            Assert.Equal("https://api.search.brave.com/res/v1/web/search?count=5&result_filter=web&text_decorations=false&q=public+%26+current",
                request.Target.AbsoluteUri);
        });
    }

    [Fact]
    public async Task SearxngOnlyUsesTheOperatorOriginWithoutCredentialsRedirectsOrRetries()
    {
        var redirect = new HttpResponseMessage(HttpStatusCode.Redirect);
        redirect.Headers.Location = new Uri("https://other.example.test/");
        var handler = new Handler(Json(new { results = new[] { new { url = "https://example.test", content = "Useful <i>result</i>" } } }),
            redirect, Json(new { results = Array.Empty<object>(), padding = new string('x', 1024 * 1024) }));
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { Search = SearchSettings }, handler);
        var search = test.App.Search;
        var call = SearchCall("searxng");
        await Assert.ThrowsAsync<AppError>(() => search.ExecuteAsync(Context(test.App),
            call.With(new { input = new { query = PublicQuery, endpoint = Origin } }), null));
        Task<JsonNode?> Run() => search.ExecuteAsync(Context(test.App), call, null);
        Assert.Equal("Useful result", Assert.Single((await Run()).Arr("results")).Str("snippet"));
        var request = Assert.Single(handler.Requests);
        Assert.Null(request.Subscription);
        Assert.Null(request.Bearer);
        Assert.Equal("http://searxng:8080/search?format=json&q=public+%26+current", request.Target.AbsoluteUri);
        Assert.Equal("forbidden", (await Assert.ThrowsAsync<AppError>(Run)).Code);
        var failure = await Assert.ThrowsAsync<AppError>(Run);
        Assert.Equal("provider_response", failure.Code);
        Assert.False(failure.Retryable);
        Assert.Equal(3, handler.Requests.Count);
    }

    private static HttpResponseMessage Hosted(int inputTokens = 10) => Stream(new
    {
        type = "response.completed",
        response = new
        {
            status = "completed",
            output = new object[]
            {
                new { type = "web_search_call", status = "completed", action = new
                {
                    type = "search", query = "private", sources = new[] { new { url = "https://site.test/a" }, new { url = "http://source.test" } }
                } },
                Message("private", "commentary", new { type = "url_citation", url = "https://private.test" }),
                Message("Summary", "final_answer", new { type = "url_citation", title = "<b>Title</b>", url = "https://SITE.test/a" },
                    new { type = "url_citation", url = "https://bad.test/?token=private" })
            },
            usage = new { input_tokens = inputTokens, output_tokens = 5 },
            tool_usage = new { web_search = new { num_requests = 3 } }
        }
    });

    [Fact]
    public async Task HostedSearchUsesOnlyTheBoundQueryAndChargesSuccessAndRejectedBillableResults()
    {
        var handler = new Handler(Hosted(), Stream(Completed(Message("no search"))),
            Stream(Completed(new { type = "web_search_call", status = "completed" }, Message(new string('x', 7998) + ModelKey))));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var connection = Request("responses").Connection;
        var usage = new List<JsonObject>();
        var ctx = Context(test.App) with
        {
            ModelBudget = new ModelBudget(512, value => { usage.Add(value); return Task.CompletedTask; }),
            ActiveModel = J.Object(new { providerId = ProviderId, model = Deployment })
        };
        Task<JsonNode?> Run(RunContext context) => test.App.Search.ExecuteAsync(context, SearchCall("azure"), connection);
        await Assert.ThrowsAsync<AppError>(() => Run(ctx with { ActiveModel = J.Object(new { providerId = Guid.NewGuid() }) }));
        await Assert.ThrowsAsync<AppError>(() => Run(ctx with { ModelBudget = new ModelBudget(1, _ => Task.CompletedTask) }));
        var result = await Run(ctx);
        Assert.Equal("Summary", result.Str("summary"));
        Assert.Equal(3, result.Int("requests"));
        Assert.Equal(["Title", "source.test"], result.Arr("results").Select(link => link.Str("title")));
        Assert.DoesNotContain("private", result!.ToJsonString());
        var sent = Assert.Single(handler.Requests).Json;
        Assert.Equal(PublicQuery, sent.Str("input"));
        Assert.Equal(1, sent.Int("max_tool_calls"));
        Assert.Equal("required", sent.Str("tool_choice"));
        Assert.Equal("web_search", Assert.Single(sent.Arr("tools")).Str("type"));
        Assert.InRange(sent.Int("max_output_tokens"), 16, 511);
        Assert.False(sent.ContainsKey("messages"));
        Assert.Equal("unsupported", (await Assert.ThrowsAnyAsync<AppError>(() => Run(ctx))).Code);
        Assert.Equal("invalid", (await Assert.ThrowsAnyAsync<AppError>(() => Run(ctx))).Code);
        Assert.Equal(3, usage.Count);
        Assert.All(usage, receipt =>
        {
            Assert.Equal(0, receipt.Int("toolCalls"));
            Assert.Equal(10, receipt.Int("inputTokens"));
            Assert.Equal(5, receipt.Int("outputTokens"));
        });
    }

    [Fact]
    public async Task AGrantedChatSearchSendsNoConversationAndMetersTheThreeRequestsSeparately()
    {
        var handler = new Handler(Stream(Completed(new
        {
            type = "function_call",
            call_id = "lookup",
            name = ProviderHttp.WireName("search.azure"),
            arguments = J.Object(new { query = PublicQuery }).ToJsonString()
        })), Hosted(), Stream(Completed(Message("Public answer."))));
        var config = Request("responses").Connection.Config.With(new { defaultModel = Deployment, auth = "key" });
        var settings = TestApp.Settings() with { Azure = new AzureOptions(config, ModelKey, ["authentik:alice"]) };
        await using var test = await TestApp.CreateAsync(settings, handler);
        async Task<JsonObject> Send(string path, JsonObject? body = null)
        {
            using var response = await test.SendAsync(body == null ? HttpMethod.Get : HttpMethod.Post, "/api" + path, body);
            var text = await response.Content.ReadAsStringAsync();
            Assert.True(response.IsSuccessStatusCode, text);
            return JsonNode.Parse(text)!.AsObject();
        }
        var connectionId = (await Send("/session")).Obj("azureDefault").Str("providerId");
        var agent = await Send("/agents", J.Object(new
        {
            name = "Research",
            instructions = "Check public sources.",
            tools = new[] { new { name = "search.azure", mode = "allow", connectionId } }
        }));
        var chat = await Send("/chat", J.Object(new { agentId = agent.Str("id"), prompt = "Private context", webSearch = "azure" }));
        Assert.True(await test.App.Scheduler.RunNextAsync("azure-test", default));
        var run = await Send("/executions/" + chat.Str("executionId"));
        Assert.True(run.Str("status") == "succeeded", run.Text("error"));
        Assert.Equal(3, run.Arr("usage").Count);
        Assert.Equal(1, run.Arr("usage").Sum(item => item.Int("toolCalls")));
        Assert.Equal(3, handler.Requests.Count);
        Assert.Equal(PublicQuery, handler.Requests[1].Json.Str("input"));
        Assert.DoesNotContain("Private context", handler.Requests[1].Body);
        Assert.Contains("site.test/a", handler.Requests[2].Body);
        Assert.False(handler.Requests[2].Json.ContainsKey("tools"));
    }

    [Fact]
    public async Task DirectHostedSearchSpendsTheExecutionBudgetAcrossSteps()
    {
        var handler = new Handler(Hosted(180));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var ctx = Context(test.App);
        var connection = Request("responses").Connection;
        await test.App.Db.ExecuteAsync("INSERT INTO users(id,uid,name) VALUES($1,'test-user','Test user')", [ctx.OwnerId]);
        await test.App.Db.ExecuteAsync("""
            INSERT INTO executions(id,owner_id,lease_token,lease_until,spec,source,status)
            VALUES($1,$2,$3,$4,$5,'tool','running')
            """, [ctx.Id, ctx.OwnerId, ctx.LeaseToken, test.App.Now.AddMinutes(5), ctx.Spec]);
        await test.App.Search.ExecuteAsync(ctx, SearchCall("azure"), connection);
        var second = await Assert.ThrowsAsync<AppError>(() =>
            test.App.Search.ExecuteAsync(ctx with { Key = "next" }, SearchCall("azure"), connection));
        Assert.Equal("budget_exhausted", second.Code);
        Assert.Single(handler.Requests);
        var row = await test.App.Db.OneAsync("SELECT model,input_tokens FROM usage_records WHERE owner_id=$1 AND provider_id=$2",
            [ctx.OwnerId, ProviderId]);
        Assert.Equal(Deployment, row.Str("model"));
        Assert.Equal(180, row.Int("input_tokens"));
    }
}
