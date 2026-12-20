using System.Text;

namespace AgentAutomation;

internal static class AgentTurn
{
    public const int TextLimit = 4_000_000;

    private static string[] Secrets(Connection connection) => connection.Credentials
        .Where(p => !p.Key.Contains("interval", StringComparison.OrdinalIgnoreCase)
            && !p.Key.Contains("after", StringComparison.OrdinalIgnoreCase)
            && !p.Key.Contains("expires", StringComparison.OrdinalIgnoreCase))
        .Select(p => p.Value?.GetValue<string>()).OfType<string>().Where(s => s.Length > 0).ToArray();

    private sealed class Stream(RunContext ctx, bool live, string[] secrets)
    {
        private readonly int tailLength = Math.Max(128, secrets.Select(s => s.Length).DefaultIfEmpty().Max());
        private readonly StringBuilder pending = new();
        private string tail = "";
        public int Length { get; private set; }
        public string Remainder => pending.ToString();

        private bool PartialSecret()
        {
            foreach (var secret in secrets)
            {
                var start = Math.Max(0, tail.Length - secret.Length + 1);
                for (var i = start; i < tail.Length; i++)
                    if (secret.AsSpan().StartsWith(tail.AsSpan(i), StringComparison.Ordinal)) return true;
            }
            return false;
        }

        public async Task DeltaAsync(string part)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            if (part.Length > TextLimit - Length) throw Invalid("The model returned an invalid response");
            Length += part.Length;
            var combined = tail + part;
            Schema.Safe(combined, secrets);
            var start = Math.Max(0, combined.Length - tailLength);
            if (start > 0 && char.IsLowSurrogate(combined[start])) start--;
            tail = combined[start..];
            if (!live || part.Length == 0) return;
            // A credential can straddle deltas. Do not publish even its prefix until ruled out.
            pending.Append(part);
            if (PartialSecret()) return;
            await ctx.EventAsync("delta", pending.ToString());
            pending.Clear();
        }
    }

    public static async Task GenerateAsync(RunContext ctx, AgentState state, AgentProfile profile, AgentPolicy policy,
        string? reasoning, AgentBudget budget, bool stream, Func<Task> save)
    {
        var fallback = profile.Fallback;
        var switching = false;
        while (true)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            var left = budget.Remaining();
            if (left.Turns < 1) throw AgentBudget.Exhausted("turn");
            if (left.Tokens < 1) throw AgentBudget.Exhausted("token");
            if (left.Tools < 0) throw AgentBudget.Exhausted("tool call");
            var target = switching && fallback is not null ? fallback : state.Model;
            var tools = policy.Offered(target, left.SearchKey is null);
            if (left.Tools == 0 || left.Turns <= 1) tools = [];
            var connection = await ctx.App.Connections.GetAsync(ctx.OwnerId, target.Str("providerId"), ct: ctx.Ct);
            if (connection.Kind is not ("azure" or "copilot" or "ollama")) throw Invalid("Choose an AI provider");
            if (!switching && state.SystemDefault && connection.Visibility != "system") throw Forbidden();
            if (connection.Status is "authorization" or "disconnected" or "disconnecting")
                throw Authorization("Reconnect the selected AI provider");
            var limit = Math.Min(left.Tokens, connection.Config.Int("contextLength", int.MaxValue));
            var input = AgentInput.Compact(state.Messages, tools, profile.OutputSchema, limit);
            var historyTools = policy.HistoryTools(input.Messages, tools);
            if (switching)
            {
                state.Model = target;
                state.SystemDefault = false;
                await save();
                await ctx.EventAsync("fallback", "Primary provider unavailable; using the configured fallback", target);
            }
            var secrets = Secrets(connection);
            Schema.Safe(J.Node(new object?[] { state.Model, input.Messages, tools, historyTools, profile.OutputSchema }), secrets);
            var output = new Stream(ctx, stream && profile.OutputSchema is null, secrets);
            var request = new ModelRequest(connection, state.Model.Str("model"), input.Messages, tools, input.MaxTokens,
                output.DeltaAsync, JsonNode.DeepEquals(state.Model, profile.Model) ? reasoning : null, profile.OutputSchema, historyTools);
            ModelAnswer reply;
            ctx.Ct.ThrowIfCancellationRequested();
            try
            {
                reply = await ctx.App.Providers.GenerateAsync(request, ctx.Ct).WaitAsync(ctx.Ct);
            }
            catch (AppError error)
            {
                ctx.Ct.ThrowIfCancellationRequested();
                if (error is ModelFailure failure)
                    await budget.RecordFailureAsync(ctx, AgentBudget.Metering(failure.Usage, state.Model, secrets), input);
                if (output.Length > 0 || !error.Retryable || fallback is null || JsonNode.DeepEquals(fallback, state.Model))
                    throw;
                switching = true;
                continue;
            }
            ctx.Ct.ThrowIfCancellationRequested();
            var usage = AgentBudget.Metering(reply.Usage, state.Model, secrets);
            usage["toolCalls"] = Math.Max(usage.Int("toolCalls"), reply.Calls?.Count ?? 0);
            try
            {
                if (reply.Text is null or { Length: > TextLimit } || reply.Calls is null || !AgentState.ValidCalls(reply.Calls))
                    throw Invalid("The model returned an invalid response");
                Schema.Safe(reply.Text, secrets);
                Schema.Safe(reply.Calls, secrets);
                if (reply.Calls.Count == 0) Schema.Safe(profile.ParseOutput(reply.Text), secrets);
            }
            catch (AppError)
            {
                await budget.RecordFailureAsync(ctx, usage, input);
                throw;
            }
            var tokens = usage.Long("inputTokens", input.Estimate) + (usage["outputTokens"] is not null
                ? usage.Long("outputTokens") : AgentBudget.Estimate(new { reply.Text, reply.Calls }));
            state.Messages = input.Messages;
            state.Turn++;
            state.Pending = new(reply.Text, reply.Calls, usage, tokens, []);
            // Make the whole proposal durable before asking for approval or dispatching any tool.
            await save();
            var remainder = profile.OutputSchema is not null || output.Length == 0 ? reply.Text : output.Remainder;
            if (stream && remainder.Length > 0) await ctx.EventAsync("delta", remainder);
            return;
        }
    }
}
