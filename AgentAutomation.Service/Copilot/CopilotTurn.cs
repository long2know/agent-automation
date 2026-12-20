using System.Threading.Channels;
using Microsoft.Copilot;

#pragma warning disable MCPSDK001 // Pinned SDK event and quota contracts.
namespace AgentAutomation;

internal sealed class CopilotTurn(ModelRequest request, TimeProvider clock)
{
    private const int TextLimit = 4 * 1024 * 1024;
    private readonly long started = clock.GetTimestamp();
    private readonly Lock gate = new();
    private readonly Channel<string> output = Channel.CreateBounded<string>(32_768);
    private readonly JsonObject limits = new();
    private long? inputs = 0, outputs = 0, cached = 0;
    private double? premium = 0, credits = 0;
    private Exception? failure;
    private int streamed, turns;
    private bool done, confirmed;
    private string text = "";
    private string? phase;

    internal CopilotProposals Proposals { get; } = new(request);
    internal bool HasUsage { get; private set; }

    // Partial measurements are not totals. The SDK's "cost" is premium requests, not currency.
    private static long? Sum(long? total, long? value) =>
        value is >= 0 && total <= int.MaxValue - value ? total + value : null;
    private static double? Sum(double? total, double? value) =>
        value is >= 0 && total + value is { } sum && double.IsFinite(sum) ? sum : null;

    private void Measure(AssistantUsageData data)
    {
        HasUsage = true;
        inputs = Sum(inputs, data.InputTokens);
        outputs = Sum(outputs, data.OutputTokens);
        cached = Sum(cached, data.CacheReadTokens);
        premium = Sum(premium, data.Cost);
        credits = Sum(credits, data.AiCreditsStatus == AiCreditsStatus.Complete ? data.CopilotUsage?.TotalNanoAiu : null);
        if (data.Model != request.Model || data.IsAuto == true || data.IsByok == true || data.Fusion != null ||
            data.Provider != null && data.Provider.Kind != ModelProviderKind.Copilot ||
            request.Reasoning != null && data.ReasoningEffort != null && data.ReasoningEffort != request.Reasoning)
            throw CopilotRuntime.ModelConflict();
        if (data.ContentFilterTriggered == true || data.FinishReason == "length")
            throw Unsupported("Copilot filtered or truncated the response");
        if (data.OutputTokens > limits.Int("maxOutputTokens"))
            throw Unsupported("Copilot exceeded the requested output budget");
    }

    internal JsonObject Usage(int toolCalls)
    {
        lock (gate)
        {
            var usage = J.Object(new
            {
                providerId = request.Connection.Id,
                request.Model,
                toolCalls,
                durationMs = (int)clock.GetElapsedTime(started).TotalMilliseconds
            });
            var reported = limits.Copy();
            if (HasUsage)
            {
                if (inputs != null) usage["inputTokens"] = inputs;
                if (outputs != null) usage["outputTokens"] = outputs;
                if (cached != null) usage["cachedTokens"] = cached;
                if (premium != null) reported["premiumRequests"] = premium;
                if (credits != null) reported["aiCredits"] = credits / 1_000_000_000d;
            }
            usage["limits"] = reported;
            return usage;
        }
    }

    private void Fail(Exception error)
    {
        Interlocked.CompareExchange(ref failure, error, null);
        output.Writer.TryComplete();
    }

    private void Message(AssistantMessageData data)
    {
        if (data.Model != null && data.Model != request.Model || data.Fusion != null) throw CopilotRuntime.ModelConflict();
        if (data.ServerTools is { } server && (server.AdvisorModel != null || server.Items?.Length > 0 ||
            server.RawContentBlocks?.Length > 0 || server.FunctionCallNamespaces?.Count > 0)) throw CopilotProposals.Unexpected();
        text = data.Content ?? "";
        if (text.Length > TextLimit) throw BadResponse();
        confirmed = data.Model == request.Model;
        phase = data.Phase;
    }

    private void Process(SessionEvent evt)
    {
        Proposals.Observe(evt);
        var model = evt switch
        {
            AssistantTurnStartEvent e => e.Data.Model,
            AssistantTurnEndEvent e => e.Data.Model,
            ToolExecutionStartEvent e => e.Data.Model,
            ToolExecutionCompleteEvent e => e.Data.Model,
            _ => null
        };
        if (model != null && model != request.Model) throw CopilotRuntime.ModelConflict();
        if (!string.IsNullOrEmpty(evt.AgentId))
        {
            if (evt is AssistantTurnStartEvent) throw CopilotProposals.Unexpected();
            return;
        }
        switch (evt)
        {
            case AssistantTurnStartEvent { Data: var turn }:
                if (++turns > 1 || turn.ParentToolCallId != null || turn.AgentMode == SessionMode.Autopilot)
                    throw CopilotProposals.Unexpected();
                break;
            case AssistantMessageDeltaEvent { Data: var delta }:
                if (delta.Fusion != null) throw CopilotRuntime.ModelConflict();
                if (delta.DeltaContent is not { Length: > 0 } part) break;
                if (part.Length > TextLimit - streamed || !output.Writer.TryWrite(part)) throw BadResponse();
                streamed += part.Length;
                break;
            case AssistantMessageEvent message:
                Message(message.Data);
                break;
            case AssistantUsageEvent usage:
                Measure(usage.Data);
                break;
            case SessionUsageInfoEvent info:
                limits["contextTokens"] = info.Data.CurrentTokens;
                limits["contextLimit"] = info.Data.TokenLimit;
                break;
            case SessionQuotaObservationEvent { Data.Observation: var quota }
                when quota.Provider.Kind == ModelProviderKind.Copilot &&
                     quota.AcquisitionStatus == ProviderQuotaAcquisitionStatus.Succeeded &&
                     quota.QuantityKind == ProviderQuotaQuantityKind.AuthoritativeBudget:
                limits["quota"] = J.Object(new
                {
                    unit = quota.Unit.Value,
                    available = quota.AvailableQuantity,
                    entitlement = quota.EntitledQuantity,
                    unlimited = quota.BudgetMetadata?.Unlimited,
                    resetAt = quota.BudgetMetadata?.ResetAtEpochMs
                });
                break;
            case SessionModelChangeEvent { Data: var change }:
                if (change.NewModel != request.Model || request.Reasoning != null && change.ReasoningEffort != null &&
                    change.ReasoningEffort != request.Reasoning) throw CopilotRuntime.ModelConflict();
                break;
            case SessionModelDeselectedEvent or SessionFusionRouteStartedEvent:
                throw CopilotRuntime.ModelConflict();
            case SessionModeChangedEvent mode when mode.Data.NewMode == SessionMode.Autopilot:
            case SessionPermissionsChangedEvent { Data.Mode: { } permission } when permission != PermissionMode.Manual:
            case SessionManagedSettingsEnforcedEvent { Data.FailClosed: true }:
                throw CopilotRuntime.PolicyDenied();
            case SessionManagedSettingsResolvedEvent settings:
                CopilotRuntime.Verify(settings.Data);
                break;
            case SessionErrorEvent { Data: var error }:
                throw CopilotRuntime.Failure(error.ErrorType, error.StatusCode, error.RetryAfterSeconds);
            case SessionShutdownEvent:
                throw BadResponse();
            case SessionIdleEvent idle:
                if (idle.Data.Aborted == true || idle.Data.Mode == SessionMode.Autopilot) throw BadResponse();
                done = true;
                output.Writer.TryComplete();
                break;
        }
    }

    internal void Observe(SessionEvent evt)
    {
        lock (gate)
        {
            if (done || failure != null) return;
            try { Process(evt); }
            catch (Exception error) { Fail(error is AppError known ? known : BadResponse()); }
        }
    }

    internal async Task<ModelAnswer> RunAsync(string sessionId, int maxTokens, Func<CancellationToken, Task> send,
        Func<CancellationToken, Task> confirm, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var active = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limits["maxOutputTokens"] = maxTokens;
        Proposals.Begin(sessionId, Fail, active.Token);
        async Task SubmitAsync()
        {
            try { await send(active.Token); }
            catch (Exception error) { Fail(error); }
        }
        // SDK events are synchronous. Serialize persistence separately, and retire the turn on any failed write.
        var sending = SubmitAsync();
        try
        {
            await foreach (var part in output.Reader.ReadAllAsync(ct))
            {
                ct.ThrowIfCancellationRequested();
                if (failure != null) throw failure;
                await request.Delta(part);
            }
            ct.ThrowIfCancellationRequested();
            if (failure != null) throw failure;
            await sending.WaitAsync(ct);
            if (failure != null) throw failure;
            var calls = Proposals.Finish();
            if (calls.Count == 0 && (string.IsNullOrWhiteSpace(text) || phase is not (null or "final_answer"))) throw BadResponse();
            if (outputs > maxTokens) throw Unsupported("Copilot exceeded the requested output budget");
            if (!confirmed) await confirm(ct);
            if (streamed == 0 && text.Length > 0) await request.Delta(text);
            ct.ThrowIfCancellationRequested();
            return new(text, calls, Usage(calls.Count));
        }
        finally
        {
            lock (gate) done = true;
            await active.CancelAsync();
        }
    }
}
