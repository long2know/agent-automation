using System.Net;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace AgentAutomation.Tests;

public sealed partial class AzureTests
{
    private const string Origin = "https://models.example.test";
    private const string Deployment = "reporter";
    private const string ProviderId = "5d4b9859-93bb-46c0-b4d0-bb7ce70c8cb7";
    private const string Tenant = "53a4dc8a-412b-406f-9cc4-839ee82becfb";
    private const string Client = "ac70a820-ebb1-40fc-81bf-874703995c52";
    private const string ModelKey = "synthetic-model-key";
    private const string Token = "synthetic-access-token";
    private static readonly string Alias = ProviderHttp.WireName("fitness.lookup");
    private static readonly object Tokens = new { input_tokens = 10, output_tokens = 5, input_tokens_details = new { cached_tokens = 4 } };

    private sealed record Sent(Uri Target, string? Key, string? Bearer, string? Subscription, string Body, string? ClientType)
    {
        public JsonObject Json => JsonNode.Parse(Body)!.AsObject();
    }

    private sealed class Handler(params HttpResponseMessage[] responses) : HttpMessageHandler
    {
        private readonly Queue<HttpResponseMessage> queue = new(responses);
        public List<Sent> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            string? Header(string name) => request.Headers.TryGetValues(name, out var values) ? values.Single() : null;
            var body = request.Content == null ? "" : await request.Content.ReadAsStringAsync(ct);
            lock (queue)
            {
                Requests.Add(new(request.RequestUri!, Header("api-key"), Header("Authorization"), Header("X-Subscription-Token"),
                    body, Header("ClientType")));
                return queue.Dequeue();
            }
        }
    }

    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 1, 31, 23, 59, 59, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class Fragments(byte[] bytes) : MemoryStream(bytes)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) =>
            base.ReadAsync(buffer[..Math.Min(7, buffer.Length)], ct);
    }

    private static HttpResponseMessage Json(object value, HttpStatusCode status = HttpStatusCode.OK) => new(status)
    {
        Content = new StringContent(J.Object(value).ToJsonString(), Encoding.UTF8, "application/json")
    };

    private static HttpResponseMessage Grant() =>
        Json(new { access_token = Token, token_type = "Bearer", expires_in = 3600 });

    private static HttpResponseMessage Stream(params object[] frames)
    {
        var options = new JsonSerializerOptions(J.Options) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
        var sse = ": ping\r\n\r\n" + string.Concat(frames.Select(frame =>
            $"data: {(frame is string text ? text : JsonSerializer.Serialize(frame, options))}\r\n\r\n"));
        var response = new HttpResponseMessage { Content = new StreamContent(new Fragments(Encoding.UTF8.GetBytes(sse))) };
        response.Headers.Add("x-ratelimit-remaining-tokens", "100");
        return response;
    }

    private static object Frame(object delta, string? finish = null) =>
        new { choices = new[] { new { index = 0, delta, finish_reason = finish } } };

    private static object Message(string text, string? phase = null, params object[] annotations) =>
        new { type = "message", role = "assistant", phase, content = new[] { new { type = "output_text", text, annotations } } };

    private static object Completed(params object[] output) =>
        new { type = "response.completed", response = new { status = "completed", output, usage = Tokens } };

    private static JsonObject Tool() => J.Object(new
    {
        name = "fitness.lookup",
        description = "Lookup",
        connectionId = "server-only",
        inputSchema = new { type = "object" }
    });

    private static ModelRequest Request(string? mode = null, Func<string, Task>? delta = null)
    {
        var config = J.Object(new
        {
            endpoint = Origin,
            deployments = new[] { new { id = Deployment, tools = true, structured = true, reasoning = new[] { "high" },
                maxTokens = 800, inputCostPerMillion = 2, outputCostPerMillion = 6 } }
        });
        if (mode != null) config["apiMode"] = mode;
        var connection = new Connection(J.Object(new { id = ProviderId, kind = "azure", status = "connected", config }),
            J.Object(new { apiKey = ModelKey }), 1, 1);
        return new(connection, Deployment, [J.Object(new { role = "user", content = "hello" })],
            [], 1000, delta ?? (_ => Task.CompletedTask));
    }

    [Fact]
    public async Task OnlyConfiguredDeploymentsAreExposedAndManagedOriginsAreNotUserGrants()
    {
        var handler = new Handler(Json(new { data = new[] { new { id = "base-model" } } }));
        var request = Request("chat-only");
        request.Connection.Config["endpoint"] = "https://operator.example.test";
        var settings = TestApp.Settings() with { Azure = new AzureOptions(request.Connection.Config.Copy(), ModelKey, []) };
        await using var test = await TestApp.CreateAsync(settings, handler);
        var azure = test.App.Azure;
        Assert.Equal("origin_not_allowed", (await Assert.ThrowsAsync<AppError>(() =>
            azure.ModelsAsync(request.Connection, default))).Code);
        request.Connection.Public["managed"] = true;
        var model = Assert.Single(await azure.ModelsAsync(request.Connection, default));
        Assert.Equal(Deployment, model.Str("id"));
        Assert.False(model.Bool("tools"));
        Assert.True(request.Connection.Config.Arr("deployments")[0].Bool("tools"));
        await Assert.ThrowsAsync<AppError>(() => azure.GenerateAsync(request with { Tools = [Tool()] }, default));
        Assert.Equal("https://operator.example.test/openai/v1/models", Assert.Single(handler.Requests).Target.AbsoluteUri);
        Assert.True(azure.UsesResponses("auto", "GPT-5.6-new"));
        Assert.True(azure.UsesResponses("auto", "gpt-6.2-sol"));
        Assert.False(azure.UsesResponses(null, "gpt-6"));
        Assert.False(azure.UsesResponses("auto", "gpt-60"));
        Assert.False(azure.UsesResponses("chat-completions", "gpt-6"));
    }

    [Fact]
    public void ChatToolSchemasKeepTheirFieldNamesWithoutSendingLocalValidationRules()
    {
        var tool = J.Object(new
        {
            name = "example.lookup",
            inputSchema = new
            {
                type = "object",
                properties = new
                {
                    format = new { type = "string", @enum = new[] { "summary", "full" } },
                    filters = new { type = "array", maxItems = 2, items = new { type = "string", pattern = "^[a-z]+$" } },
                    limit = new { type = "integer", minimum = 1, maximum = 25, @default = 5 }
                },
                required = new[] { "format" },
                additionalProperties = false
            }
        });
        var original = tool.Obj("inputSchema").Copy();
        var (body, _) = AzureRequests.Generate(Request() with { Tools = [tool] }, 100, responses: false);
        var parameters = Assert.Single(body.Arr("tools")).Obj("function").Obj("parameters");
        var fields = parameters.Obj("properties");
        Assert.Equal(["summary", "full"], fields.Obj("format").Strings("enum"));
        Assert.False(fields.Obj("filters").Obj("items").ContainsKey("pattern"));
        Assert.False(fields.Obj("filters").ContainsKey("maxItems"));
        Assert.False(fields.Obj("limit").ContainsKey("default"));
        Assert.False(fields.Obj("limit").ContainsKey("maximum"));
        Assert.True(JsonNode.DeepEquals(original, tool.Obj("inputSchema")));
    }

    [Fact]
    public async Task ChatBindsFragmentedCallsReplaysHistoryAndMetersOnlyReportedCounts()
    {
        var handler = new Handler(Stream(
            Frame(new { content = "Café ", reasoning_content = "hidden" }), Frame(new { content = "☕" }),
            Frame(new { tool_calls = new[] { new { index = 0, id = "call_1", function = new { name = Alias, arguments = "{\"num" } } } }),
            Frame(new { tool_calls = new[] { new { index = 0, function = new { arguments = "ber\":12}" } } } }, "tool_calls"),
            new { choices = Array.Empty<object>(), usage = new { prompt_tokens = 10 } },
            new { choices = Array.Empty<object>(), usage = new { completion_tokens = 5, prompt_tokens_details = new { cached_tokens = 4 } } },
            "[DONE]"), Stream(Frame(new { content = "{\"ok\":true}" }, "stop"), "[DONE]"));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var deltas = new List<string>();
        var request = Request(delta: part => { deltas.Add(part); return Task.CompletedTask; }) with
        {
            Tools = [Tool()],
            Reasoning = "high",
            OutputSchema = J.Object(new { type = "object" })
        };
        var first = await test.App.Providers.GenerateAsync(request, default);
        Assert.Equal(["Café ", "☕"], deltas);
        Assert.Equal("Café ☕", first.Text);
        Assert.True(JsonNode.DeepEquals(Assert.Single(first.Calls),
            J.Object(new { id = "call_1", name = "fitness.lookup", input = new { number = 12 } })));
        Assert.True(JsonNode.DeepEquals(first.Usage, J.Object(new
        {
            providerId = ProviderId,
            model = Deployment,
            inputTokens = 10,
            outputTokens = 5,
            cachedTokens = 4,
            toolCalls = 1,
            cost = 0.00005,
            durationMs = first.Usage.Int("durationMs"),
            limits = new JsonObject { ["remaining-tokens"] = 100 }
        })));
        var sent = Assert.Single(handler.Requests);
        Assert.Equal($"{Origin}/openai/v1/chat/completions", sent.Target.AbsoluteUri);
        Assert.Equal(ModelKey, sent.Key);
        Assert.Equal(800, sent.Json.Int("max_completion_tokens"));
        Assert.Equal("high", sent.Json.Str("reasoning_effort"));
        Assert.True(sent.Json.Obj("response_format").Obj("json_schema").Bool("strict"));
        Assert.False(sent.Json.Bool("parallel_tool_calls", true));
        Assert.DoesNotContain("server-only", sent.Body);
        request.Messages.Add(J.Object(new { role = "assistant", content = first.Text, first.Calls }));
        request.Messages.Add(J.Object(new { role = "tool", callId = "call_1", content = "found" }));
        var final = await test.App.Providers.GenerateAsync(request, default);
        var messages = handler.Requests[1].Json.Arr("messages");
        Assert.Equal(Alias, messages[1].Arr("tool_calls")[0].Obj("function").Str("name"));
        Assert.Equal("call_1", messages[2].Str("tool_call_id"));
        Assert.False(final.Usage.ContainsKey("inputTokens"));
        Assert.False(final.Usage.ContainsKey("cost"));
    }

    [Fact]
    public async Task EntraUsesOnlyExplicitPublicCloudCredentialsAndDatedChatPath()
    {
        var handler = new Handler(Grant(), Stream(Frame(new { content = "ok" }, "stop"), "[DONE]"));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var request = Request() with { MaxTokens = 150 };
        request.Connection.Config["auth"] = "entra";
        request.Connection.Config["apiVersion"] = "2025-01-01-preview";
        await Assert.ThrowsAsync<AppError>(() => test.App.Azure.GenerateAsync(request, default));
        Assert.Empty(handler.Requests);
        request.Connection.Credentials = J.Object(new { tenantId = Tenant, clientId = Client, clientSecret = "synthetic-model-secret" });
        await test.App.Azure.GenerateAsync(request, default);
        var grant = handler.Requests[0];
        Assert.Equal($"https://login.microsoftonline.com/{Tenant}/oauth2/v2.0/token", grant.Target.GetLeftPart(UriPartial.Path));
        Assert.Contains("https://cognitiveservices.azure.com/.default", WebUtility.UrlDecode(grant.Body));
        var sent = handler.Requests[1];
        Assert.Equal($"{Origin}/openai/deployments/{Deployment}/chat/completions?api-version=2025-01-01-preview", sent.Target.AbsoluteUri);
        Assert.Equal("Bearer " + Token, sent.Bearer);
        Assert.Null(sent.Key);
        Assert.Equal(150, sent.Json.Int("max_completion_tokens"));
    }

    [Fact]
    public async Task ResponsesExcludeEarlyAndLateCommentaryAndReplayOnlyMatchedFunctionHistory()
    {
        var note = Message("hidden", "commentary");
        var answer = Message("{\"ok\":true}", "final_answer");
        var handler = new Handler(Stream(
            new { type = "response.output_text.delta", output_index = 0, delta = "hidden" },
            new { type = "response.reasoning_summary_text.delta", delta = "hidden" },
            new { type = "response.function_call_arguments.delta", delta = "untrusted" },
            Completed(note, new { type = "reasoning", encrypted_content = "hidden" },
                new { type = "function_call", call_id = "id", name = Alias, arguments = "{\"number\":12}" })),
            Stream(new { type = "response.output_item.added", output_index = 0, item = note },
                new { type = "response.output_item.added", output_index = 1, item = answer },
                new { type = "response.output_text.delta", output_index = 1, delta = "{\"ok\":" },
                new { type = "response.output_text.delta", output_index = 0, delta = "hidden" },
                Completed(note, answer)));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var deltas = new List<string>();
        var request = Request("responses", part => { deltas.Add(part); return Task.CompletedTask; }) with
        {
            Tools = [Tool()],
            OutputSchema = J.Object(new { type = "object" }),
            Reasoning = "high"
        };
        request.Connection.Config["apiVersion"] = "2025-01-01-preview";
        request.Messages.Insert(0, J.Object(new { role = "system", content = "Use tools" }));
        var first = await test.App.Azure.GenerateAsync(request, default);
        Assert.Empty(first.Text);
        Assert.Empty(deltas);
        Assert.Equal(4, first.Usage.Int("cachedTokens"));
        var sent = Assert.Single(handler.Requests);
        Assert.Equal($"{Origin}/openai/v1/responses", sent.Target.AbsoluteUri);
        Assert.False(sent.Json.Bool("store", true));
        Assert.Equal("Use tools", sent.Json.Str("instructions"));
        Assert.Equal(Alias, Assert.Single(sent.Json.Arr("tools")).Str("name"));
        Assert.Equal("json_schema", sent.Json.Obj("text").Obj("format").Str("type"));
        Assert.Equal("high", sent.Json.Obj("reasoning").Str("effort"));
        request.Messages.Add(J.Object(new { role = "assistant", content = first.Text, first.Calls }));
        await Assert.ThrowsAsync<AppError>(() => test.App.Azure.GenerateAsync(request, default));
        request.Messages.Add(J.Object(new { role = "tool", callId = "id", content = "found" }));
        var final = await test.App.Azure.GenerateAsync(request with { Tools = [] }, default);
        Assert.Equal("{\"ok\":true}", final.Text);
        Assert.Equal(["{\"ok\":", "true}"], deltas);
        var follow = handler.Requests[1].Json;
        Assert.False(follow.ContainsKey("tools"));
        Assert.DoesNotContain("hidden", follow.ToJsonString());
        Assert.Equal("function_call", follow.Arr("input")[1].Str("type"));
        Assert.Equal("{\"number\":12}", follow.Arr("input")[1].Str("arguments"));
        Assert.Equal("function_call_output", follow.Arr("input")[2].Str("type"));
    }

    [Fact]
    public async Task UnclassifiedDeltasWaitForMatchingVisibleItemsAndNeverLeakLateCommentary()
    {
        var handler = new Handler(Stream(
            new { type = "response.output_text.delta", output_index = 0, delta = "checking" },
            new { type = "response.output_text.delta", output_index = 1, delta = "Café " },
            new { type = "response.output_item.done", output_index = 0, item = Message("checking", "commentary") },
            Completed(Message("checking"), Message("Café ☕", "final_answer"))),
            Stream(new { type = "response.output_text.delta", delta = "different" }, Completed(Message("answer"))));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var deltas = new List<string>();
        var request = Request("responses", part => { deltas.Add(part); return Task.CompletedTask; });
        var answer = await test.App.Azure.GenerateAsync(request, default);
        Assert.Equal("Café ☕", answer.Text);
        Assert.Equal(["Café ", "☕"], deltas);
        deltas.Clear();
        var error = await Assert.ThrowsAsync<ModelFailure>(() => test.App.Azure.GenerateAsync(request, default));
        Assert.Equal("provider_response", error.Code);
        Assert.Empty(deltas);
    }

    [Fact]
    public async Task RefusesPartialMalformedAndOverBudgetAnswersWithoutLosingReportedUsage()
    {
        var usage = new { choices = Array.Empty<object>(), usage = new { prompt_tokens = 10, completion_tokens = 5 } };
        var rateLimit = Json(new { message = "private" }, HttpStatusCode.TooManyRequests);
        rateLimit.Headers.Add("retry-after-ms", "2500");
        var handler = new Handler(Stream(Frame(new { content = "partial" }, "stop")), rateLimit,
            Stream(Frame(new { }, "length"), usage, "[DONE]"),
            Stream(Frame(new { tool_calls = new[] { new { index = 0, id = "call", function = new { name = Alias, arguments = "{\"private\":" } } } }, "tool_calls"), usage, "[DONE]"),
            Stream(Completed(Message("private", "commentary"))),
            Stream(Completed(Message("not json"))),
            Stream(Completed(new { type = "function_call", call_id = "id", name = "other", arguments = "{}" })),
            Stream(Completed(Message("{}"))),
            Stream(new { type = "response.failed", response = new { error = new { code = "rate_limit_exceeded", message = "private" }, usage = Tokens } }),
            Stream(new { type = "response.incomplete", response = new { incomplete_details = new { reason = "max_output_tokens" }, usage = Tokens } }));
        await using var test = await TestApp.CreateAsync(handler: handler);
        var azure = test.App.Azure;
        var chat = Request() with { Tools = [Tool()] };
        Assert.Equal("provider_response", (await Assert.ThrowsAsync<AppError>(() => azure.GenerateAsync(chat, default))).Code);
        Assert.Equal(3, (await Assert.ThrowsAsync<AppError>(() => azure.GenerateAsync(chat, default))).RetryAfter);
        var responses = Request("responses") with { OutputSchema = J.Object(new { type = "object" }) };
        foreach (var (request, code) in new[]
        {
            (chat, "unsupported"), (chat, "provider_response"), (responses, "provider_response"),
            (responses, "provider_response"), (responses, "unsupported"), (responses with { MaxTokens = 4 }, "unsupported"),
            (responses, "rate_limited"), (responses, "unsupported")
        })
        {
            var error = await Assert.ThrowsAsync<ModelFailure>(() => azure.GenerateAsync(request, default));
            Assert.Equal(code, error.Code);
            Assert.Equal(10, error.Usage.Int("inputTokens"));
            Assert.Equal(0, error.Usage.Int("toolCalls"));
            Assert.DoesNotContain("private", error.Message);
        }
    }

    [Fact]
    public async Task KnownFinalPhaseStreamsBeforeCompletionAndHonorsCancellation()
    {
        var handler = new Handler(Stream(
            new { type = "response.output_item.added", item = Message("", "final_answer") },
            new { type = "response.output_text.delta", delta = "one" },
            new { type = "response.output_text.delta", delta = "two" }, "[DONE]"));
        await using var test = await TestApp.CreateAsync(handler: handler);
        using var stop = new CancellationTokenSource();
        var deltas = new List<string>();
        var request = Request("responses", part => { deltas.Add(part); stop.Cancel(); return Task.CompletedTask; });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => test.App.Azure.GenerateAsync(request, stop.Token));
        Assert.Equal(["one"], deltas);
    }
}
