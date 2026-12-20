using System.Text.Json.Serialization;

namespace AgentAutomation;

internal sealed record AgentProposal(string Text, JsonArray Calls, JsonObject Usage, long Tokens, JsonArray Results);

internal sealed class AgentState
{
    public required AgentVersion Agent { get; init; }
    public required AgentVersion[] Skills { get; init; }
    public required JsonObject Model { get; set; }
    public required bool SystemDefault { get; set; }
    public required string? ConversationId { get; init; }
    public required JsonArray Messages { get; set; }
    public required int ElapsedMs { get; set; }
    public required int Turn { get; set; }
    public required AgentProposal? Pending { get; set; }

    public static string Key(string stepKey) => $"runtime:agent:{stepKey}";

    private static readonly JsonSerializerOptions CheckpointJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        AllowDuplicateProperties = false
    };

    public static T Read<T>(JsonNode raw, string message) where T : class
    {
        Schema.Safe(raw);
        try { return raw.Deserialize<T>(CheckpointJson) ?? throw Invalid(message); }
        catch (JsonException) { throw Invalid(message); }
    }

    public static bool Fields(JsonNode? value) => value is JsonObject obj && obj.All(p => p.Key.Length is >= 1 and <= 120);

    private static bool Text(JsonNode? value, int min, int max) =>
        value is JsonValue text && text.TryGetValue<string>(out var result) && result.Length >= min && result.Length <= max;

    public static bool ValidCalls(JsonNode? value)
    {
        if (value is not JsonArray { Count: <= 128 } calls) return false;
        var ids = new HashSet<string>();
        return calls.All(item => item is JsonObject { Count: 3 } call && Text(call["id"], 1, 256)
            && Text(call["name"], 1, 160) && Fields(call["input"]) && ids.Add(call.Str("id")));
    }

    private static bool ValidMessage(JsonNode? node)
    {
        if (node is not JsonObject message || !Text(message["role"], 1, 9) || !Text(message["content"], 0, AgentTurn.TextLimit))
            return false;
        return message.Str("role") switch
        {
            "system" or "user" => message.Count == 2,
            "assistant" => message.Count == 2 || message.Count == 3 && ValidCalls(message["calls"]),
            "tool" => message.Count == 3 && Text(message["callId"], 0, int.MaxValue),
            _ => false
        };
    }

    public static AgentState Restore(JsonNode raw, AgentProfile profile)
    {
        const string invalid = "Invalid agent checkpoint";
        var state = Read<AgentState>(raw, invalid);
        if (state.ElapsedMs < 0 || state.Turn < 0 || state.Agent.Version < 1
            || !Guid.TryParseExact(state.Agent.Id, "D", out _)
            || state.Skills.Any(s => s is not { Version: > 0 } || !Guid.TryParseExact(s.Id, "D", out _))
            || state.ConversationId is not null && !Guid.TryParseExact(state.ConversationId, "D", out _)
            || !state.Messages.All(ValidMessage))
            throw Invalid(invalid);
        var primary = JsonNode.DeepEquals(state.Model, profile.Model) && state.SystemDefault == profile.SystemDefault;
        var fallback = JsonNode.DeepEquals(state.Model, profile.Fallback) && !state.SystemDefault;
        if (state.Agent != profile.Definition || !state.Skills.SequenceEqual(profile.SkillVersions) || !(primary || fallback))
            throw Conflict("Agent or skill settings changed; start a new execution");
        if (state.Pending is { } batch)
        {
            if (state.Turn == 0 || batch.Text.Length > AgentTurn.TextLimit || !ValidCalls(batch.Calls)
                || batch.Tokens is < 0 or > 2L * int.MaxValue)
                throw Invalid(invalid);
            var usage = AgentBudget.Metering(batch.Usage, state.Model);
            if (usage.Int("toolCalls") < batch.Calls.Count || batch.Results.Count > batch.Calls.Count) throw Invalid(invalid);
            for (var i = 0; i < batch.Results.Count; i++)
            {
                var result = batch.Results[i];
                if (!ValidMessage(result) || result.Str("role") != "tool" || result.Str("callId") != batch.Calls[i].Str("id"))
                    throw Invalid("Invalid agent tool checkpoint");
            }
        }
        return state;
    }

    public static async Task<AgentState> InitializeAsync(RunContext ctx, JsonObject step, AgentProfile profile, AgentProfile[] parents)
    {
        if (profile.Model is null) throw Invalid("Select an AI provider and model for this agent");
        var memory = profile.Agent.Bool("memory") && parents.All(p => p.Agent.Bool("memory"));
        var messages = await profile.InstructionsAsync(ctx, memory);
        var session = await AgentChat.OpenAsync(ctx, step, profile.Agent.Str("name"));
        foreach (var message in session.History) messages.Add(message);
        messages.Add(J.Object(new { role = "user", content = profile.Prompt }));
        return new()
        {
            Agent = profile.Definition,
            Skills = profile.SkillVersions,
            Model = profile.Model,
            SystemDefault = profile.SystemDefault,
            ConversationId = session.Id,
            Messages = messages,
            ElapsedMs = 0,
            Turn = 0,
            Pending = null
        };
    }

    public void CompleteTurn()
    {
        if (Pending is not { } batch || batch.Calls.Count != batch.Results.Count) throw Invalid("Missing tool results");
        Messages.Add(J.Object(new { role = "assistant", content = batch.Text, calls = batch.Calls }));
        foreach (var result in batch.Results) Messages.Add(result?.DeepClone());
        Pending = null;
    }
}
