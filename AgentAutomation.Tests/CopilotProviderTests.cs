using System.Text.Json;
using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;

#pragma warning disable MCPSDK001 // Use the same pinned SDK types as the provider; no live session is started.
namespace AgentAutomation.Tests;

public sealed class CopilotProviderTests
{
    private const string ModelId = "test-model";
    private const string Session = "sdk-session";
    private const string Home = "/private-home";
    private static readonly JsonElement Args = JsonSerializer.SerializeToElement(new { text = "Please review" });

    private static ModelRequest Request(Func<string, Task>? delta = null) => new(
        new Connection(J.Object(new
        {
            id = "daba5fa7-3321-467e-ab6a-f6b829af4f36",
            ownerId = "owner",
            kind = "copilot",
            status = "connected",
            visibility = "private",
            config = new { auth = "device" }
        }), J.Object(new { clientId = "Iv1.test", accessToken = "ghu_synthetic" }), 1, 1),
        ModelId, [
            J.Object(new { role = "system", content = "Be concise" }),
            J.Object(new { role = "user", content = "first" }),
            J.Object(new { role = "assistant", content = "second", reasoningText = "hidden" }),
            J.Object(new { role = "user", content = "last" })
        ], [], 400, delta ?? (_ => Task.CompletedTask), "high");

    private static JsonObject Tool(string name = "team.send") => J.Object(new
    {
        name,
        description = "Send a message",
        connectionId = "server-only",
        inputSchema = new
        {
            type = "object",
            properties = new { text = new { type = "string" } },
            required = new[] { "text" },
            additionalProperties = false
        }
    });

    private static Model Choice(string id) => new()
    {
        Id = id,
        Name = "Test Model",
        Capabilities = new()
        {
            Supports = new() { ReasoningEffort = true, ToolCalls = true },
            Limits = new() { MaxOutputTokens = 3000, MaxContextWindowTokens = 16000 }
        },
        SupportedReasoningEfforts = ["high", "future-value", "high"],
        Billing = new() { Multiplier = 2 }
    };

    private static Task<ModelAnswer> Feed(CopilotTurn turn, Action emit, CancellationToken ct = default) =>
        turn.RunAsync(Session, 400, _ =>
        {
            emit();
            turn.Observe(new SessionIdleEvent { Data = new() });
            return Task.CompletedTask;
        }, _ => Task.CompletedTask, ct);

    [Fact]
    public void SelectsOnlyEligibleUnambiguousCopilotModelsAndTheRequestedEffort()
    {
        var other = Choice("other");
        other.Provider = new() { Id = "other", Kind = ModelProviderKind.Loki, Label = "Other" };
        var denied = Choice("denied");
        denied.Policy = new() { State = ModelPolicyState.Disabled };
        var utility = Choice("utility");
        utility.Utility = true;
        var catalog = CopilotProvider.Catalog([Choice(ModelId), Choice("auto"), Choice("dup"), Choice("dup"), utility, denied, other]);
        Assert.True(JsonNode.DeepEquals(Assert.Single(catalog), J.Object(new
        {
            id = ModelId,
            name = "Test Model",
            tools = true,
            structured = false,
            reasoning = new[] { "high" },
            maxTokens = 3000,
            multiplier = 2
        })));
        var request = Request();
        var proposals = new CopilotProposals(request);
        Assert.Equal(400, CopilotProvider.Select(catalog, request, proposals));
        Assert.Throws<AppError>(() => CopilotProvider.Select(catalog, request with { Reasoning = "low" }, proposals));
        Assert.Throws<AppError>(() => CopilotRuntime.Exact(new CurrentModel { ModelId = ModelId, ReasoningEffort = "low" }, request));
        Assert.Throws<AppError>(() => CopilotRuntime.Exact(new ModelSetAllowedModelsResult
        {
            EffectiveAllowedModels = [ModelId],
            FallbackModel = "different"
        }, request));
        var policy = new ManagedSettingsResolveResult
        {
            Account = "synthetic",
            Diagnostics = [],
            Layers = [],
            Resolved = new() { ManagedKeys = [] }
        };
        CopilotRuntime.Verify(policy);
        policy.Resolved.ManagedKeys = ["enabledPlugins"];
        Assert.Equal("copilot_policy", Assert.Throws<AppError>(() => CopilotRuntime.Verify(policy)).Code);
    }

    [Fact]
    public async Task EmptyClientHasNoAmbientCredentialsHostToolsOrSharedJournal()
    {
        var journal = new CopilotJournal(Home);
        var client = CopilotRuntime.ClientOptions("Iv1.test", Home, journal);
        Assert.Equal(CopilotClientMode.Empty, client.Mode);
        var runtime = Assert.IsType<SpawnedStdioRuntimeConnection>(client.Runtime);
        Assert.NotNull(runtime.Environment);
        Assert.Equal(["COPILOT_TELEMETRY_DISABLED", "HOME", "TMPDIR"], runtime.Environment.Keys.Order());
        Assert.False(client.GitHub?.UseLoggedInUser);
        Assert.Null(client.GitHub?.Token);
        Assert.NotNull(client.Network?.ResolveProxy);
        Assert.Equal("DIRECT", await client.Network.ResolveProxy(new() { Url = "https://api.githubcopilot.com" }, default));
        await Assert.ThrowsAsync<AppError>(() => client.Network.ResolveProxy(new() { Url = "https://githubcopilot.com.invalid" }, default));
        ISessionFsHandler first = journal;
        ISessionFsHandler second = new CopilotJournal(Home);
        await first.WriteFileAsync(new() { Path = Home + "/state/events", Content = "private", SessionId = Session }, default);
        await first.RenameAsync(new() { Src = Home + "/state", Dest = Home + "/current", SessionId = Session }, default);
        var read = new SessionFsReadFileRequest { Path = Home + "/current/events", SessionId = Session };
        Assert.Equal("private", (await first.ReadFileAsync(read, default)).Content);
        Assert.NotNull((await second.ReadFileAsync(read, default)).Error);

        var request = Request();
        var proposals = new CopilotProposals(request);
        var options = CopilotRuntime.SessionOptions(request, "ghu_synthetic", Home, journal, 400, proposals);
        Assert.False(options.EnableConfigDiscovery);
        Assert.False(options.GitHub?.InteractiveUser);
        Assert.False(options.Hooks?.EnableHostHooks);
        Assert.False(options.Extensions?.Enabled);
        Assert.Equal(400, options.Inference?.Capabilities?.Limits?.MaxOutputTokens);
        Assert.Equal(ReasoningSummary.None, options.Inference?.ReasoningSummary);
        Assert.NotNull(options.Tools?.AvailableTools);
        Assert.Empty(options.Tools.AvailableTools);
        Assert.Equal(["builtin:*", "mcp:*", "custom:*"], options.Tools.ExcludedTools);
        Assert.NotNull(options.Permissions?.OnRequest);
        Assert.Equal(PermissionMode.Manual, options.Permissions.Mode);
        var result = await options.Permissions.OnRequest(new PermissionRequestRead { Path = "/blocked", Intention = "test" }, new());
        Assert.Equal("reject", result.Kind);
        Assert.Throws<AppError>(() => proposals.Begin(Session, _ => { }, default));
    }

    [Fact]
    public async Task OnlyPublicRootDeltasAndSelectedUsageAreReturned()
    {
        List<string> deltas = [];
        var request = Request(async part => { await Task.Yield(); deltas.Add(part); });
        var turn = new CopilotTurn(request, TimeProvider.System);
        Assert.Equal("last", turn.Proposals.Prompt);
        var history = JsonSerializer.Serialize(turn.Proposals.History);
        Assert.Contains("first", history);
        Assert.Contains("second", history);
        Assert.DoesNotContain("hidden", history);
        Assert.DoesNotContain("Be concise", history);
        Assert.DoesNotContain("last", history);
        var answer = await Feed(turn, () =>
        {
            turn.Observe(new AssistantReasoningDeltaEvent { Data = new() { ReasoningId = "r", DeltaContent = "hidden" } });
            turn.Observe(new AssistantMessageDeltaEvent { Data = new() { MessageId = "m", DeltaContent = "hel" } });
            turn.Observe(new AssistantMessageDeltaEvent { AgentId = "nested", Data = new() { MessageId = "n", DeltaContent = "hidden" } });
            turn.Observe(new AssistantMessageDeltaEvent { Data = new() { MessageId = "m", DeltaContent = "lo" } });
            turn.Observe(new AssistantUsageEvent
            {
                Data = new()
                {
                    Model = ModelId,
                    InputTokens = 4,
                    OutputTokens = 2,
                    CacheReadTokens = 1,
                    Cost = 2,
                    AiCreditsStatus = AiCreditsStatus.Complete,
                    CopilotUsage = new() { TotalNanoAiu = 500_000_000 }
                }
            });
            turn.Observe(new SessionQuotaObservationEvent
            {
                Data = new()
                {
                    Observation = new()
                    {
                        Provider = new() { Kind = ModelProviderKind.Copilot, Id = "hidden", Label = "hidden" },
                        AccessState = ProviderQuotaAccessState.Allowed,
                        CapacityState = ProviderQuotaCapacityState.Available,
                        AcquisitionStatus = ProviderQuotaAcquisitionStatus.Succeeded,
                        QuantityKind = ProviderQuotaQuantityKind.AuthoritativeBudget,
                        Unit = ProviderQuotaUnit.Requests,
                        QuotaId = "hidden",
                        AvailableQuantity = 6
                    }
                }
            });
            turn.Observe(new AssistantMessageEvent
            {
                Data = new() { Model = ModelId, MessageId = "m", Content = "hello", ReasoningText = "hidden" }
            });
        });
        Assert.Equal(["hel", "lo"], deltas);
        Assert.Equal("hello", answer.Text);
        Assert.DoesNotContain("hidden", J.Object(answer).ToJsonString());
        Assert.DoesNotContain("ghu_", J.Object(answer).ToJsonString());
        Assert.Equal(2, answer.Usage.Int("outputTokens"));
        Assert.Equal(1, answer.Usage.Int("cachedTokens"));
        Assert.False(answer.Usage.ContainsKey("cost"));
        var limits = answer.Usage.Obj("limits");
        Assert.Equal(2, limits.Int("premiumRequests"));
        Assert.Equal(.5, limits["aiCredits"]?.GetValue<double>());
        Assert.Equal(6, limits.Obj("quota").Int("available"));
    }

    [Fact]
    public async Task ErrorsStayRedactedAndPartialMeasurementsAreNotTotals()
    {
        var turn = new CopilotTurn(Request(), TimeProvider.System);
        var error = await Assert.ThrowsAsync<AppError>(() => Feed(turn, () =>
        {
            turn.Observe(new AssistantUsageEvent { Data = new() { Model = ModelId, OutputTokens = 8, InputTokens = 2, Cost = 1 } });
            turn.Observe(new AssistantUsageEvent { Data = new() { Model = ModelId, OutputTokens = 1 } });
            turn.Observe(new SessionErrorEvent { Data = new() { ErrorType = "rate_limit", RetryAfterSeconds = 12, Message = "ghu_synthetic" } });
            turn.Observe(new AssistantMessageEvent { Data = new() { MessageId = "m", Content = "not a success" } });
        }));
        Assert.Equal("rate_limited", error.Code);
        Assert.Equal(12, error.RetryAfter);
        Assert.DoesNotContain("ghu_", error.Message);
        Assert.True(turn.HasUsage);
        var receipt = turn.Usage(0);
        Assert.Equal(9, receipt.Int("outputTokens"));
        Assert.False(receipt.ContainsKey("inputTokens"));
        Assert.False(receipt.Obj("limits").ContainsKey("premiumRequests"));
        Assert.False(receipt.Obj("limits").ContainsKey("aiCredits"));
    }

    [Theory]
    [InlineData(4, "length")]
    [InlineData(401, "stop")]
    public async Task FilteredOrOverBudgetTurnsKeepUsageButDoNotSucceed(int count, string reason)
    {
        var turn = new CopilotTurn(Request(), TimeProvider.System);
        var error = await Assert.ThrowsAsync<AppError>(() => Feed(turn, () =>
        {
            turn.Observe(new AssistantMessageEvent { Data = new() { Model = ModelId, MessageId = "m", Content = "partial" } });
            turn.Observe(new AssistantUsageEvent { Data = new() { Model = ModelId, OutputTokens = count, FinishReason = reason } });
        }));
        Assert.Equal("unsupported", error.Code);
        Assert.Equal(count, turn.Usage(0).Int("outputTokens"));
    }

    [Fact]
    public async Task ARegisteredTerminalProposalBecomesHistoryButNeverAnExecutedOperation()
    {
        var request = Request() with { Tools = [Tool()] };
        var turn = new CopilotTurn(request, TimeProvider.System);
        var recorder = Assert.Single(turn.Proposals.Definitions);
        var alias = recorder.Name;
        Assert.True(Assert.IsType<bool>(recorder.AdditionalProperties["is_terminal"]));
        Assert.True(Assert.IsType<bool>(recorder.AdditionalProperties["skip_permission"]));
        Assert.True(JsonNode.DeepEquals(request.Tools[0]?["inputSchema"], JsonObject.Create(recorder.JsonSchema)));
        Assert.DoesNotContain("server-only", recorder.Description);
        var options = CopilotRuntime.SessionOptions(request, "ghu_synthetic", Home, new(Home), 400, turn.Proposals);
        Assert.Equal([$"custom:{alias}"], options.Tools?.AvailableTools);
        Assert.Equal(["builtin:*", "mcp:*"], options.Tools?.ExcludedTools);
        var result = await Feed(turn, () =>
        {
            turn.Observe(new AssistantMessageEvent
            {
                Data = new()
                {
                    Model = ModelId,
                    MessageId = "m",
                    Content = "",
                    ToolRequests = [new() { Name = alias, ToolCallId = "call", Arguments = Args }]
                }
            });
            turn.Observe(new ToolExecutionStartEvent { Data = new() { ToolCallId = "call", ToolName = alias, Arguments = Args } });
            var reply = turn.Proposals.Record(alias, Invocation(alias), default);
            Assert.Contains("No action was executed", reply.Result.TextResultForLlm);
            turn.Observe(new ExternalToolRequestedEvent
            {
                Data = new() { SessionId = Session, RequestId = "external", ToolCallId = "call", ToolName = alias, Arguments = Args }
            });
            turn.Observe(new ExternalToolCompletedEvent { Data = new() { RequestId = "external" } });
            turn.Observe(new ToolExecutionCompleteEvent { Data = new() { ToolCallId = "call", Success = true } });
        });
        Assert.True(JsonNode.DeepEquals(Assert.Single(result.Calls), J.Object(new { id = "call", name = "team.send", input = Args })));
        Assert.Equal(1, result.Usage.Int("toolCalls"));
        request.Messages.Add(J.Object(new { role = "assistant", content = result.Text, calls = result.Calls }));
        request.Messages.Add(J.Object(new { role = "tool", callId = "call", content = "actual result" }));
        var continuation = new CopilotProposals(request with { Tools = [], HistoryTools = request.Tools });
        Assert.Empty(continuation.Definitions);
        Assert.Null(continuation.Prompt);
        var events = continuation.History;
        Assert.Equal(alias, Assert.IsType<HistoryImportConversationEventToolExecutionStart>(events[^2]).Data.ToolName);
        Assert.Equal("actual result", Assert.IsType<HistoryImportConversationEventToolExecutionComplete>(events[^1]).Data.Result?.Content);
        Assert.DoesNotContain("Proposal recorded", JsonSerializer.Serialize(events));
        Assert.Throws<AppError>(() => new CopilotProposals(request with { Tools = [Tool("other")] }));
        Assert.IsType<JsonObject>(request.Messages[^1])["callId"] = "orphan";
        Assert.Throws<AppError>(() => new CopilotProposals(request));
    }

    private static ToolInvocation Invocation(string alias, JsonElement? args = null, string? agent = null) => new()
    {
        SessionId = Session,
        ToolName = alias,
        RequestId = "external",
        ToolCallId = "call",
        Arguments = args ?? Args,
        AgentId = agent
    };

    private static JsonObject WebhookGrant(int position) =>
        Schema.Manifests().SelectMany(m => m.Arr("tools")).OfType<JsonObject>()
            .Single(t => t.Str("name") == "notifications.sendWebhook").With(new { name = $"notifications.sendWebhook__{position}" });

    [Fact]
    public async Task DuplicateWebhookGrantsRetainDistinctNamesAndNativeValidationThroughHistory()
    {
        const string selected = "notifications.sendWebhook__12";
        var request = Request() with { Tools = [WebhookGrant(1), WebhookGrant(12)] };
        var turn = new CopilotTurn(request, TimeProvider.System);
        var alias = ProviderHttp.WireName($"propose_{selected}");
        Assert.Equal([ProviderHttp.WireName("propose_notifications.sendWebhook__1"), alias], turn.Proposals.Definitions.Select(t => t.Name));
        var answer = await Feed(turn, () => turn.Proposals.Record(alias,
            Invocation(alias, JsonSerializer.SerializeToElement(new { message = "Ready" })), default));
        Assert.Equal(selected, Assert.Single(answer.Calls).Str("name"));
        request.Messages.Add(J.Object(new { role = "assistant", content = "", calls = answer.Calls }));
        request.Messages.Add(J.Object(new { role = "tool", callId = "call", content = "queued" }));
        var replay = new CopilotProposals(request with { Tools = [], HistoryTools = request.Tools });
        Assert.Equal(alias, Assert.IsType<HistoryImportConversationEventToolExecutionStart>(replay.History[^2]).Data.ToolName);
        request.Messages[^2].Arr("calls")[0].Obj("input")["message"] = " ";
        Assert.Throws<AppError>(() => new CopilotProposals(request));
    }

    [Fact]
    public void SuffixedNamesDoNotMakeMcpOrModifiedSchemasNative()
    {
        var webhook = WebhookGrant(1);
        Assert.Throws<AppError>(() => new CopilotProposals(Request() with { Tools = [webhook.With(new { connectionKind = "mcp" })] }));
        webhook.Obj("inputSchema")["additionalProperties"] = true;
        Assert.Throws<AppError>(() => new CopilotProposals(Request() with { Tools = [webhook] }));
    }

    [Theory]
    [InlineData("nested")]
    [InlineData("invalid")]
    [InlineData("duplicate")]
    [InlineData("unhandled")]
    [InlineData("mismatch")]
    [InlineData("mcp")]
    [InlineData("substitution")]
    public async Task RejectsExtraUnboundAndConflictingOperations(string scenario)
    {
        var turn = new CopilotTurn(Request() with { Tools = [Tool()] }, TimeProvider.System);
        var alias = Assert.Single(turn.Proposals.Definitions).Name;
        var error = await Assert.ThrowsAsync<AppError>(() => Feed(turn, () =>
        {
            turn.Observe(new AssistantToolCallDeltaEvent { Data = new() { ToolName = alias, ToolCallId = "call", InputDelta = "{" } });
            if (scenario == "unhandled") return;
            var args = scenario == "invalid" ? JsonSerializer.SerializeToElement(new { text = 3 }) : Args;
            turn.Proposals.Record(alias, Invocation(alias, args, scenario == "nested" ? "subagent" : null), default);
            if (scenario == "duplicate") turn.Proposals.Record(alias, Invocation(alias), default);
            if (scenario == "substitution") turn.Observe(new SessionModelChangeEvent { Data = new() { NewModel = "other" } });
            if (scenario is "mcp" or "mismatch")
                turn.Observe(new ExternalToolRequestedEvent
                {
                    Data = new()
                    {
                        SessionId = Session,
                        ToolName = alias,
                        RequestId = "external",
                        ToolCallId = "call",
                        ProviderId = scenario == "mcp" ? "remote" : null,
                        Arguments = scenario == "mismatch" ? JsonSerializer.SerializeToElement(new { text = "different" }) : Args
                    }
                });
        }));
        Assert.Equal("unsupported", error.Code);
    }

    [Fact]
    public async Task CancellationStopsQueuedDeltas()
    {
        using var cancellation = new CancellationTokenSource();
        List<string> seen = [];
        var turn = new CopilotTurn(Request(part =>
        {
            seen.Add(part);
            cancellation.Cancel();
            return Task.CompletedTask;
        }), TimeProvider.System);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Feed(turn, () =>
        {
            foreach (var part in new[] { "a", "b" })
                turn.Observe(new AssistantMessageDeltaEvent { Data = new() { MessageId = "m", DeltaContent = part } });
        }, cancellation.Token));
        Assert.Equal("a", Assert.Single(seen));
    }
}
