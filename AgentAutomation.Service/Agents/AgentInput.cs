namespace AgentAutomation;

internal sealed record AgentInput(JsonArray Messages, int Estimate, int MaxTokens)
{
    private const int ToolTextLimit = 32_000;
    private const int ContextLimit = 64_000;

    private static string Shorten(string content, int limit)
    {
        if (content.Length <= limit) return content;
        var preview = content[..limit];
        if (char.IsHighSurrogate(preview[^1])) preview = preview[..^1] + '\uFFFD';
        return AgentBudget.Json(new { truncated = true, preview });
    }

    public static string ToolText(JsonNode? value)
    {
        Schema.Safe(value);
        return Shorten(AgentBudget.Json(value), ToolTextLimit);
    }

    public static AgentInput Compact(JsonArray messages, JsonArray tools, JsonObject? outputSchema, long tokens)
    {
        var context = messages.OfType<JsonObject>().Select(m => (Data: m, Bytes: AgentBudget.ByteLength(m))).ToList();
        var prompt = context.FindLastIndex(m => m.Data.Str("role") == "user");
        if (prompt <= 0 || context[0].Data.Str("role") != "system") throw Invalid("Missing agent context");
        var overhead = AgentBudget.Estimate(new { tools, outputSchema });
        var limit = (int)Math.Min(ContextLimit, tokens);
        var target = limit - Math.Min(1024, limit / 4);
        // Account for commas and brackets without re-serializing a long history on each removal.
        long Size() => overhead + (context.Sum(m => (long)m.Bytes + 1) + 1 + 2) / 3;

        while (Size() > target && prompt > 1)
        {
            var count = prompt > 2 && context[2].Data.Str("role") == "assistant" ? 2 : 1;
            context.RemoveRange(1, count);
            prompt -= count;
        }
        while (Size() > target)
        {
            var next = context.FindIndex(Math.Min(prompt + 2, context.Count), m => m.Data.Str("role") == "assistant");
            if (next == -1) break;
            context.RemoveRange(prompt + 1, next - prompt - 1);
        }
        var originals = context.ToArray();
        for (var chars = ToolTextLimit / 2; Size() > target && chars >= 128; chars /= 2)
        {
            for (var i = prompt + 1; i < context.Count; i++)
            {
                var item = originals[i].Data;
                if (item.Str("role") != "tool" || item.Str("content").Length <= chars) continue;
                var shorter = item.With(new { content = Shorten(item.Str("content"), chars) });
                context[i] = (shorter, AgentBudget.ByteLength(shorter));
            }
        }
        var size = Size();
        if (size >= limit) throw AgentBudget.Exhausted("token");
        return new(J.Array(context.Select(m => m.Data)), (int)size, limit - (int)size);
    }
}
