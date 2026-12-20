using System.Text.Encodings.Web;
using System.Text.Json.Serialization;

namespace AgentAutomation;

internal sealed class AgentBudget
{
    private const string LedgerKey = "runtime:usage";
    private sealed record Charge(long Tokens, int Tools,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonObject? Receipt = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Search = null);
    private sealed record Scope(string Prefix, int Tokens, int Turns, int Tools);
    private readonly Dictionary<string, Charge> ledger;
    private readonly int executionLimit;
    private readonly Scope[] scopes;

    private AgentBudget(Dictionary<string, Charge> ledger, int executionLimit, Scope[] scopes)
    {
        this.ledger = ledger;
        this.executionLimit = executionLimit;
        this.scopes = scopes;
    }

    // Use the model's compact JSON representation for estimates, never for rendering HTML.
    private static readonly JsonSerializerOptions ModelJson = new(J.Options)
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };
    public static string Json(object? value) => JsonSerializer.Serialize(value, ModelJson);
    public static int ByteLength(object? value) => JsonSerializer.SerializeToUtf8Bytes(value, ModelJson).Length;
    public static int Estimate(object? value) => (ByteLength(value) + 2) / 3;
    public static AppError Exhausted(string limit) => new(422, "budget_exhausted", $"Agent {limit} limit reached");

    private static bool Metric(JsonNode? n) => n?.GetValueKind() == JsonValueKind.Number &&
        int.TryParse(n.ToString(), NumberStyles.None, CultureInfo.InvariantCulture, out _);

    public static JsonObject Metering(JsonObject raw, JsonObject model, IEnumerable<string>? secrets = null)
    {
        Schema.Safe(raw, secrets);
        if (model["providerId"] is not JsonValue id || !id.TryGetValue<string>(out var providerId)
            || !Guid.TryParseExact(providerId, "D", out _) || model["model"] is not JsonValue name
            || !name.TryGetValue<string>(out var selected) || selected.Length > 120 || string.IsNullOrWhiteSpace(selected)
            || !JsonNode.DeepEquals(raw["providerId"], model["providerId"]) || !JsonNode.DeepEquals(raw["model"], model["model"])
            || !Metric(raw["toolCalls"]) || !Metric(raw["durationMs"]))
            throw Invalid("The model returned an invalid response");
        var usage = raw.Copy();
        foreach (var (key, value) in raw)
        {
            var valid = key switch
            {
                "providerId" or "model" or "toolCalls" or "durationMs" => true,
                "inputTokens" or "outputTokens" or "cachedTokens" => value is null || Metric(value),
                "cost" => value is null || value.GetValueKind() == JsonValueKind.Number
                    && double.TryParse(value.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var cost)
                    && double.IsFinite(cost) && cost >= 0,
                "limits" => value is null || AgentState.Fields(value),
                _ => false
            };
            if (!valid) throw Invalid("The model returned an invalid response");
            if (value is null) usage.Remove(key);
        }
        return usage;
    }

    private static async Task<AgentBudget> ScopedAsync(RunContext ctx, int userLimit, Scope scope, AgentBudget? parent = null)
    {
        var limit = Math.Min(userLimit, ctx.Spec.Int("maxTokens"));
        if (parent is not null)
            return new(parent.ledger, Math.Min(limit, parent.executionLimit), [.. parent.scopes, scope]);

        var prior = await ctx.LoadAsync(LedgerKey);
        var entries = prior is null ? [] : AgentState.Read<Dictionary<string, Charge>>(prior, "Invalid usage checkpoint");
        var budget = new AgentBudget(entries, limit, [scope]);
        foreach (var entry in entries.Values)
        {
            if (entry is null || entry.Tokens is < 0 or > 2L * int.MaxValue || entry.Tools < 0
                || entry.Search is not (null or "reserved" or "charged"))
                throw Invalid("Invalid usage checkpoint");
        }
        foreach (var (key, entry) in entries.ToArray())
        {
            if (entry.Receipt is not { } receipt) continue;
            var usage = Metering(receipt, receipt);
            await budget.RecordAsync(ctx, key, usage, entry.Tokens);
        }
        return budget;
    }

    public static Task<AgentBudget> ForAsync(RunContext ctx, AgentProfile profile, AgentBudget? parent) =>
        ScopedAsync(ctx, profile.UserLimit, new($"{ctx.Key}:", profile.Agent.Int("maxTokens"),
            profile.Agent.Int("maxTurns"), profile.Agent.Int("maxToolCalls")), parent);

    public static async Task<ModelBudget> DirectSearchAsync(RunContext ctx, JsonObject model)
    {
        var row = await ctx.App.Db.OneAsync("SELECT settings FROM users WHERE id=$1 AND enabled",
            [ctx.OwnerId], ctx.Ct) ?? throw Forbidden();
        var limit = Schema.Parse("settings", row.Obj("settings")).Int("tokenLimit");
        var budget = await ScopedAsync(ctx, limit, new($"{ctx.Key}:", limit, 0, 0));
        if (budget.ledger.ContainsKey($"{ctx.Key}:search")) throw Exhausted("web search");
        return await budget.SearchAsync(ctx, model);
    }

    // Each delegate spends from every ancestor's allowance. All steps spend from the execution.
    public (long Tokens, int Turns, long Tools, string? SearchKey) Remaining()
    {
        var tokens = executionLimit - ledger.Values.Sum(e => e.Tokens);
        var turns = int.MaxValue;
        long tools = int.MaxValue;
        string? searchKey = null;
        foreach (var scope in scopes)
        {
            long scopeTokens = scope.Tokens;
            var scopeTurns = scope.Turns;
            long scopeTools = scope.Tools;
            foreach (var (key, charge) in ledger)
            {
                if (!key.StartsWith(scope.Prefix, StringComparison.Ordinal)) continue;
                scopeTokens -= charge.Tokens;
                scopeTools -= charge.Tools;
                if (charge.Search is null) scopeTurns--;
                else searchKey = key;
            }
            tokens = Math.Min(tokens, scopeTokens);
            turns = Math.Min(turns, scopeTurns);
            tools = Math.Min(tools, scopeTools);
        }
        return (tokens, turns, tools, searchKey);
    }

    // A billed request must not be repeated. Retry only idempotent local writes under the same key.
    public static async Task PersistAsync(RunContext ctx, Func<Task> write)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                await write();
                return;
            }
            catch (Exception ex) when (attempt < 2 && !ctx.Ct.IsCancellationRequested
                && ex is not (OperationCanceledException or AppError { Retryable: false }))
            {
                await Task.Delay(attempt == 0 ? 20 : 80, ctx.Ct);
            }
        }
    }

    private Task SaveAsync(RunContext ctx) => PersistAsync(ctx, () => ctx.SaveAsync(LedgerKey, J.Object(ledger)));

    public async Task RecordAsync(RunContext ctx, string key, JsonObject usage, long tokens)
    {
        if (ledger.TryGetValue(key, out var prior) && prior.Receipt is null) return;
        int? Optional(string name) => usage[name] is null ? null : usage.Int(name);
        double? cost = usage["cost"] is { } amount ? double.Parse(amount.ToString(), CultureInfo.InvariantCulture) : null;
        await PersistAsync(ctx, () => ctx.WhileLeasedAsync(tx => tx.ExecuteAsync("""
            INSERT INTO usage_records(owner_id,execution_id,key,provider_id,model,input_tokens,output_tokens,
                cached_tokens,cost,limits,tool_calls,duration_ms)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (execution_id,key) DO NOTHING
            """, [ctx.OwnerId, ctx.Id, key, usage.Str("providerId"), usage.Str("model"), Optional("inputTokens"),
                Optional("outputTokens"), Optional("cachedTokens"), cost, usage["limits"], usage.Int("toolCalls"),
                usage.Int("durationMs")], ctx.Ct)));
        ledger[key] = new(tokens, usage.Int("toolCalls"), Search: prior?.Search);
        await SaveAsync(ctx);
    }

    public async Task<ModelBudget> SearchAsync(RunContext ctx, JsonObject model)
    {
        var left = Remaining();
        var key = $"{ctx.Key}:search";
        if (left.Tokens < 1) throw Exhausted("token");
        if (left.SearchKey is not null && left.SearchKey != key) throw Exhausted("web search");
        if (left.SearchKey is null)
        {
            ledger[key] = new(0, 0, Search: "reserved");
            await SaveAsync(ctx);
        }
        return new((int)left.Tokens, async raw =>
        {
            var prior = ledger[key];
            if (prior.Search == "charged")
            {
                if (prior.Receipt is not null) await RecordAsync(ctx, key, prior.Receipt, prior.Tokens);
                return;
            }
            var usage = Metering(raw, model);
            // Hosted search adds tokens, not another agent call or turn.
            usage["toolCalls"] = 0;
            var spent = usage["inputTokens"] is null || usage["outputTokens"] is null
                ? Math.Max(left.Tokens, Math.Max(usage.Long("inputTokens"), usage.Long("outputTokens")))
                : usage.Long("inputTokens") + usage.Long("outputTokens");
            ledger[key] = new(spent, 0, usage, "charged");
            await SaveAsync(ctx);
            await RecordAsync(ctx, key, usage, spent);
            if (spent > left.Tokens) throw Exhausted("token");
        });
    }

    public async Task RecordFailureAsync(RunContext ctx, JsonObject usage, AgentInput input)
    {
        // Failed output is never checkpointed. Stage its receipt so a new worker can finish the insert.
        var tokens = usage.Long("inputTokens", input.Estimate) + usage.Long("outputTokens", input.MaxTokens);
        var ordinal = 1;
        var prefix = $"{ctx.Key}:failed:";
        while (ledger.ContainsKey($"{prefix}{ordinal}")) ordinal++;
        var key = $"{prefix}{ordinal}";
        ledger[key] = new(tokens, usage.Int("toolCalls"), usage);
        await SaveAsync(ctx);
        await RecordAsync(ctx, key, usage, tokens);
    }
}
