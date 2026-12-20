using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace AgentAutomation.Tests;

public sealed class OllamaTests
{
    private const string Endpoint = "http://ollama.test:11434";
    private const string Model = "local:8b";
    private static readonly OllamaOptions Local = new(Endpoint, Model, 8192, []);
    private static readonly string Alias = ProviderHttp.WireName("fitness.lookup");

    private sealed record Sent(string Method, string Url, JsonObject? Body, string Accept, bool Credentials);

    private sealed class Handler(params HttpResponseMessage[] responses) : HttpMessageHandler
    {
        private readonly Queue<HttpResponseMessage> queue = new(responses);
        public List<Sent> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content == null ? null : JsonNode.Parse(await request.Content.ReadAsStringAsync(cancellationToken))?.AsObject();
            Requests.Add(new(request.Method.Method, request.RequestUri?.AbsoluteUri ?? "", body, request.Headers.Accept.ToString(),
                request.Headers.Contains("Authorization") || request.Headers.Contains("api-key")));
            return queue.Dequeue();
        }
    }

    private sealed class Fragments(byte[] bytes) : MemoryStream(bytes)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            base.ReadAsync(buffer[..Math.Min(buffer.Length, 3)], cancellationToken);
    }

    private static Task<TestApp> Open(Handler handler) => TestApp.CreateAsync(TestApp.Settings() with { Ollama = Local }, handler);

    private static Connection Managed(OllamaOptions? options = null) => new(J.Object(new
    {
        id = "1822f00f-cd5f-46ec-ad0e-1db29efacb28",
        kind = "ollama",
        visibility = "private",
        managed = true,
        status = "connected",
        config = (options ?? Local).Config.With(new { endpoint = "https://untrusted.invalid" })
    }), J.Object(new { apiKey = "synthetic" }), 1, 1);

    private static ModelRequest Request(Func<string, Task>? delta = null) =>
        new(Managed(), Model, [J.Object(new { role = "user", content = "hello" })], [], 100, delta ?? (_ => Task.CompletedTask));

    private static JsonObject Lookup() => J.Object(new
    {
        name = "fitness.lookup",
        description = "Find an activity",
        connectionId = "server-only",
        inputSchema = new { type = "object", properties = new { index = new { type = "integer" } }, required = new[] { "index" } }
    });

    private static HttpResponseMessage Json(object body) => new() { Content = new StringContent(J.Object(body).ToJsonString()) };
    private static HttpResponseMessage Tags() => Json(new { models = new object[] { new { name = "other" }, new { name = Model, model = Model } } });
    private static HttpResponseMessage Show() => Json(new { capabilities = new[] { "completion", "tools", "thinking" } });

    private static JsonObject Proposal(object arguments) => J.Object(new { function = new { name = Alias, arguments } });
    private static JsonObject Frame(string content, bool done = false, params JsonObject[] calls)
    {
        var frame = J.Object(new { model = Model, message = new { role = "assistant", content, thinking = "hidden" }, done });
        if (calls.Length > 0) frame.Obj("message")["tool_calls"] = J.Array(calls);
        return frame;
    }

    private static HttpResponseMessage Stream(params JsonObject[] frames)
    {
        var options = new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
        var ndjson = string.Join("\r\n\n", frames.Select(f => f.ToJsonString(options)));
        return new() { Content = new StreamContent(new Fragments(Encoding.UTF8.GetBytes(ndjson))) };
    }

    [Fact]
    public async Task RechecksTheExactLocalTagBeforeSendingContext()
    {
        var handler = new Handler(Tags(), Show(), Tags(), Json(new { remote_host = "https://remote.invalid" }));
        await using var test = await Open(handler);
        var provider = test.App.Providers;
        var request = Request();
        var model = Assert.Single(await provider.ModelsAsync(request.Connection, default));
        Assert.True(JsonNode.DeepEquals(model, J.Object(new
        {
            id = Model,
            contextLength = 8192,
            tools = true,
            structured = true,
            reasoning = Array.Empty<string>()
        })));
        var failure = await Assert.ThrowsAsync<AppError>(() => provider.GenerateAsync(request, default));
        Assert.Equal("unsupported", failure.Code);
        Assert.Equal(["GET", "POST", "GET", "POST"], handler.Requests.Select(r => r.Method));
        Assert.All(handler.Requests, r =>
        {
            Assert.Equal($"{Endpoint}/api/{(r.Method == "GET" ? "tags" : "show")}", r.Url);
            Assert.True(JsonNode.DeepEquals(r.Body, r.Method == "GET" ? null : J.Object(new { model = Model })));
            Assert.False(r.Credentials);
        });
    }

    [Fact]
    public async Task RejectsNonManagedSharedStaleAndOverriddenConnectionsWithoutNetworkAccess()
    {
        var handler = new Handler();
        await using var test = await Open(handler);
        var provider = test.App.Ollama;
        foreach (var (key, value) in new (string, JsonNode)[] { ("kind", "azure"), ("managed", false), ("visibility", "shared") })
        {
            var connection = Managed();
            connection.Public[key] = value;
            Assert.Equal("invalid", (await Assert.ThrowsAsync<AppError>(() => provider.ModelsAsync(connection, default))).Code);
        }
        foreach (var (key, value) in new (string, JsonNode)[] { ("auth", "key"), ("defaultModel", "other"), ("contextLength", 1) })
        {
            var connection = Managed();
            connection.Config[key] = value;
            Assert.Equal("invalid", (await Assert.ThrowsAsync<AppError>(() => provider.ModelsAsync(connection, default))).Code);
        }
        var wrong = Request() with { Model = "other" };
        Assert.Equal("unsupported", (await Assert.ThrowsAsync<AppError>(() => provider.GenerateAsync(wrong, default))).Code);
        Assert.Empty(handler.Requests);
    }

    [Theory]
    [InlineData(null, Model)]
    [InlineData("https://api.ollama.com.", Model)]
    [InlineData("http://user@ollama.test", Model)]
    [InlineData(Endpoint, "model:Cloud")]
    [InlineData(Endpoint, "model:8B-CLOUD")]
    public async Task RejectsDisabledCloudAndCredentialedEndpoints(string? endpoint, string model)
    {
        var options = endpoint == null ? null : Local with { Endpoint = endpoint, Model = model };
        var handler = new Handler();
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { Ollama = options }, handler);
        await Assert.ThrowsAsync<AppError>(() => test.App.Ollama.ModelsAsync(Managed(options), default));
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task DoesNotPullMissingTagsOrSendChatToAmbiguousRemoteOrIncapableModels()
    {
        var handler = new Handler(
            Json(new { models = new[] { new { name = "local:latest" } } }),
            Json(new { models = new[] { new { name = Model }, new { name = Model } } }),
            Json(new { models = new[] { new { name = Model, remote_model = "elsewhere" } } }),
            Tags(), Json(new { capabilities = new[] { "embedding" } }),
            Tags(), Json(new { capabilities = new[] { "completion" } }),
            Tags(), Show());
        await using var test = await Open(handler);
        var provider = test.App.Providers;
        for (var i = 0; i < 5; i++)
        {
            var request = Request() with { Tools = [Lookup()] };
            Assert.Equal("unsupported", (await Assert.ThrowsAsync<AppError>(() => provider.GenerateAsync(request, default))).Code);
        }
        var reasoning = Request() with { Reasoning = "high" };
        Assert.Equal("unsupported", (await Assert.ThrowsAsync<AppError>(() => provider.GenerateAsync(reasoning, default))).Code);
        Assert.All(handler.Requests, r => Assert.True(r.Url.EndsWith("/tags") || r.Url.EndsWith("/show")));
    }

    [Fact]
    public async Task StreamsVisibleTextOnlyAndReplaysToolResultsWithoutReofferingTheTool()
    {
        var metrics = new { done_reason = "stop", prompt_eval_count = 31, prompt_eval_cached_count = 6, eval_count = 5 };
        var handler = new Handler(
            Tags(), Show(), Stream(Frame("Café ☕"), Frame("", false, Proposal(new { index = 12 })), Frame("", true).With(metrics)),
            Tags(), Show(), Stream(Frame("{\"ok\":"), Frame("true}", true)));
        await using var test = await Open(handler);
        var provider = test.App.Providers;
        var deltas = new List<string>();
        var schema = J.Object(new { type = "object", required = new[] { "ok" }, properties = new { ok = new { type = "boolean" } } });
        var request = Request(part => { deltas.Add(part); return Task.CompletedTask; }) with { Tools = [Lookup()], OutputSchema = schema };
        var first = await provider.GenerateAsync(request, default);
        Assert.Equal(["Café ☕"], deltas);
        var call = Assert.Single(first.Calls);
        var id = call.Str("id");
        Assert.NotEmpty(id);
        Assert.True(JsonNode.DeepEquals(call, J.Object(new { id, name = "fitness.lookup", input = new { index = 12 } })));
        Assert.Equal(request.Connection.Id, first.Usage.Str("providerId"));
        Assert.Equal(Model, first.Usage.Str("model"));
        Assert.Equal(31, first.Usage.Int("inputTokens"));
        Assert.Equal(6, first.Usage.Int("cachedTokens"));
        Assert.Equal(5, first.Usage.Int("outputTokens"));
        Assert.Equal(1, first.Usage.Int("toolCalls"));
        var chat = handler.Requests[2];
        Assert.Equal($"{Endpoint}/api/chat", chat.Url);
        Assert.Equal("application/x-ndjson", chat.Accept);
        Assert.True(JsonNode.DeepEquals(chat.Body, J.Object(new
        {
            model = Model,
            request.Messages,
            stream = true,
            think = false,
            truncate = false,
            shift = false,
            format = schema,
            options = new { num_ctx = 8192, num_predict = 100 },
            tools = new[] { new { type = "function", function = new { name = Alias, description = "Find an activity", parameters = Lookup()["inputSchema"] } } }
        })));
        request.Messages.Add(J.Object(new { role = "assistant", content = first.Text, first.Calls }));
        request.Messages.Add(J.Object(new { role = "tool", content = "found", callId = id }));
        var final = await provider.GenerateAsync(request with { Tools = [], HistoryTools = request.Tools, MaxTokens = 9000 }, default);
        Assert.Equal("{\"ok\":true}", final.Text);
        Assert.False(final.Usage.ContainsKey("outputTokens"));
        var body = Assert.IsType<JsonObject>(handler.Requests[5].Body);
        Assert.False(body.ContainsKey("tools"));
        Assert.Equal(8192, body.Obj("options").Int("num_predict"));
        Assert.True(JsonNode.DeepEquals(body.Arr("messages")[1], J.Object(new
        {
            role = "assistant",
            content = "Café ☕",
            tool_calls = new[] { new { id, function = new { name = Alias, arguments = new { index = 12 } } } }
        })));
        Assert.True(JsonNode.DeepEquals(body.Arr("messages")[2], J.Object(new { role = "tool", content = "found", tool_name = Alias, tool_call_id = id })));
        Assert.All(handler.Requests, r => Assert.False(r.Credentials));
    }

    [Fact]
    public async Task RefusesAmbiguousOffersOrphanedResultsUnboundProposalsAndInvalidArguments()
    {
        var valid = Proposal(new { index = 1 }).With(new { id = "call:1" });
        var handler = new Handler(
            Tags(), Show(), Stream(Frame("", true, valid)),
            Tags(), Show(), Stream(Frame("", true, Proposal(new { index = "wrong" }))),
            Tags(), Show(), Stream(Frame("", true, valid, valid)));
        await using var test = await Open(handler);
        var provider = test.App.Providers;
        async Task Fails(ModelRequest input, string code) =>
            Assert.Equal(code, (await Assert.ThrowsAsync<AppError>(() => provider.GenerateAsync(input, default))).Code);
        await Fails(Request() with { Tools = [Lookup(), Lookup().With(new { name = Alias })] }, "invalid");
        await Fails(Request() with { Tools = [Lookup().With(new { agentAllowed = false })] }, "invalid");
        await Fails(Request() with { Messages = [J.Object(new { role = "tool", callId = "unknown", content = "{}" })] }, "invalid");
        await Fails(Request() with { HistoryTools = [Lookup()] }, "unsupported");
        await Fails(Request() with { Tools = [Lookup()] }, "unsupported");
        await Fails(Request() with { Tools = [Lookup()] }, "provider_response");
    }

    [Theory]
    [InlineData("notifications.send", "notifications.send")]
    [InlineData("notifications.sendWebhook", "notifications.sendWebhook__2")]
    public async Task ChecksNativeGrantConstraintsWhenProposingFunctions(string nativeName, string grantedName)
    {
        var send = Schema.Manifests().SelectMany(m => m.Arr("tools")).OfType<JsonObject>().Single(t => t.Str("name") == nativeName);
        var name = ProviderHttp.WireName(grantedName);
        JsonObject Call(string message) => J.Object(new { function = new { name, arguments = new { message } } });
        var handler = new Handler(Tags(), Show(), Stream(Frame("", true, Call("ready"))), Tags(), Show(), Stream(Frame("", true, Call(" "))));
        await using var test = await Open(handler);
        var input = Request() with { Tools = [send.With(new { name = grantedName })] };
        var answer = await test.App.Providers.GenerateAsync(input, default);
        Assert.Equal(grantedName, Assert.Single(answer.Calls).Str("name"));
        var failure = await Assert.ThrowsAsync<AppError>(() => test.App.Providers.GenerateAsync(input, default));
        Assert.Equal("unsupported", failure.Code);
    }

    [Fact]
    public async Task TruncatedSubstitutedRemoteAndOversizedStreamsAreNeverAnswers()
    {
        var rate = new HttpResponseMessage(HttpStatusCode.TooManyRequests) { Content = new StringContent("private") };
        rate.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(7));
        var invalidUtf8 = Encoding.UTF8.GetBytes(Frame("X", true).ToJsonString());
        invalidUtf8[Array.IndexOf(invalidUtf8, (byte)'X')] = 0xff;
        var handler = new Handler(
            Tags(), Show(), Stream(Frame("partial")),
            Tags(), Show(), Stream(Frame("private", true).With(new { model = "other" })),
            Tags(), Show(), Stream(Frame("private", true).With(new { remote_model = Model })),
            Tags(), Show(), Json(new { error = "private" }),
            Tags(), Show(), new HttpResponseMessage { Content = new ByteArrayContent(invalidUtf8) },
            Tags(), Show(), Json(Frame(new string('x', 1024 * 1024), true)),
            Tags(), Show(), new HttpResponseMessage(HttpStatusCode.Redirect),
            Tags(), Show(), rate);
        await using var test = await Open(handler);
        var deltas = new List<string>();
        var request = Request(part => { deltas.Add(part); return Task.CompletedTask; });
        foreach (var status in new[] { 502, 422, 422, 502, 502, 502, 403, 429 })
        {
            var error = await Assert.ThrowsAsync<AppError>(() => test.App.Providers.GenerateAsync(request, default));
            Assert.Equal(status, error.Status);
            if (status == 429) Assert.Equal(7, error.RetryAfter);
            Assert.DoesNotContain("private", error.Message);
        }
        Assert.Equal(["partial"], deltas);
    }

    [Fact]
    public async Task KeepsReportedCountsWhenTheLastFrameIsAnErrorOrTheCallerCancels()
    {
        var start = Frame("visible").With(new { prompt_eval_count = 12 });
        var handler = new Handler(
            Tags(), Show(), Stream(start, J.Object(new { error = "private", eval_count = 3 })),
            Tags(), Show(), Stream(start, Frame("late", true)));
        await using var test = await Open(handler);
        var provider = test.App.Providers;
        var failed = await Assert.ThrowsAsync<ModelFailure>(() => provider.GenerateAsync(Request(), default));
        Assert.Equal("provider_response", failed.Code);
        Assert.Equal(12, failed.Usage.Int("inputTokens"));
        Assert.Equal(3, failed.Usage.Int("outputTokens"));
        Assert.DoesNotContain("private", failed.Message);
        using var cancel = new CancellationTokenSource();
        var request = Request(_ => { cancel.Cancel(); return Task.CompletedTask; });
        var cancelled = await Assert.ThrowsAsync<ModelFailure>(() => provider.GenerateAsync(request, cancel.Token));
        Assert.Equal("cancelled", cancelled.Code);
        Assert.Equal(12, cancelled.Usage.Int("inputTokens"));
        Assert.False(cancelled.Usage.ContainsKey("outputTokens"));
    }

    [Theory]
    [InlineData(31, 5, "length", "unsupported")]
    [InlineData(31, 101, "stop", "unsupported")]
    [InlineData(8192, 5, "stop", "unsupported")]
    [InlineData(31, 5, "stop", "provider_response")]
    public async Task PreservesUsageOnLengthBudgetAndMalformedStructuredFailures(int prompt, int output, string reason, string code)
    {
        var frame = Frame("private", true).With(new { prompt_eval_count = prompt, eval_count = output, done_reason = reason });
        var handler = new Handler(Tags(), Show(), Stream(frame));
        await using var test = await Open(handler);
        var request = Request() with { OutputSchema = J.Object(new { type = "object" }) };
        var error = await Assert.ThrowsAsync<ModelFailure>(() => test.App.Providers.GenerateAsync(request, default));
        Assert.Equal(code, error.Code);
        Assert.Equal(prompt, error.Usage.Int("inputTokens"));
        Assert.Equal(output, error.Usage.Int("outputTokens"));
        Assert.Equal(0, error.Usage.Int("toolCalls", -1));
        Assert.DoesNotContain("private", error.Message + error.Usage);
    }

    [Fact]
    public async Task CancellationStopsDeltasBeforeTheNextFrame()
    {
        var handler = new Handler(Tags(), Show(), Stream(Frame("first"), Frame("late", true)));
        await using var test = await Open(handler);
        using var cancel = new CancellationTokenSource();
        var seen = new List<string>();
        var request = Request(part => { seen.Add(part); cancel.Cancel(); return Task.CompletedTask; });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => test.App.Providers.GenerateAsync(request, cancel.Token));
        Assert.Equal(["first"], seen);
    }
}
