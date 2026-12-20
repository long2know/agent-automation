using System.Net.ServerSentEvents;

namespace AgentAutomation;

internal sealed partial class AzureStream(HttpResponseMessage response, CancellationToken ct)
{
    private const int StreamLimit = 32 * 1024 * 1024;
    private const int ArgumentLimit = 256 * 1024;
    private const long MaxSafeInteger = 9_007_199_254_740_991;
    private sealed record Proposal(string Id, string Name, string Arguments);

    private long? inputTokens;
    private long? cachedTokens;
    public long? OutputTokens { get; private set; }
    public bool HasUsage { get; private set; }
    public int ToolCalls { get; private set; }

    private static JsonObject Object(JsonNode? node) => node as JsonObject ?? throw BadResponse();
    private static JsonArray Items(JsonNode? node) => node as JsonArray ?? throw BadResponse();
    private static string Required(JsonObject obj, string field) => obj.Text(field) ?? throw BadResponse();

    private static long? Count(JsonNode? node) =>
        node is JsonValue n && n.TryGetValue<double>(out var value) && value is >= 0 and <= MaxSafeInteger &&
        double.IsInteger(value) ? (long)value : null;

    private static int Index(JsonObject obj, string field) =>
        Count(obj[field]) is { } index and <= 127 ? (int)index : throw BadResponse();

    private void Report(JsonNode? raw, bool chat)
    {
        if (raw == null) return;
        var usage = Object(raw);
        static long? Read(JsonObject item, string key, long? fallback = null) =>
            item.ContainsKey(key) ? Count(item[key]) ?? throw BadResponse() : fallback;
        var input = Read(usage, chat ? "prompt_tokens" : "input_tokens", inputTokens);
        var output = Read(usage, chat ? "completion_tokens" : "output_tokens", OutputTokens);
        var detailKey = chat ? "prompt_tokens_details" : "input_tokens_details";
        if (usage.ContainsKey(detailKey))
            cachedTokens = usage[detailKey] is { } details ? Read(Object(details), "cached_tokens") : null;
        inputTokens = input;
        OutputTokens = output;
        HasUsage = true;
    }

    public JsonObject Usage(string providerId, JsonObject model, int toolCalls, TimeSpan elapsed)
    {
        var usage = J.Object(new
        {
            providerId,
            model = model.Str("id"),
            toolCalls,
            durationMs = (int)Math.Round(elapsed.TotalMilliseconds, MidpointRounding.AwayFromZero)
        });
        if (inputTokens != null) usage["inputTokens"] = inputTokens;
        if (OutputTokens != null) usage["outputTokens"] = OutputTokens;
        if (cachedTokens != null) usage["cachedTokens"] = cachedTokens;
        if (inputTokens is { } input && OutputTokens is { } output &&
            model["inputCostPerMillion"] is { } inPrice && model["outputCostPerMillion"] is { } outPrice)
        {
            var cost = (input * double.Parse(inPrice.ToString(), CultureInfo.InvariantCulture) +
                        output * double.Parse(outPrice.ToString(), CultureInfo.InvariantCulture)) / 1_000_000;
            if (double.IsFinite(cost)) usage["cost"] = cost;
        }
        var limits = new JsonObject();
        foreach (var key in new[] { "remaining-tokens", "remaining-requests", "limit-tokens", "limit-requests" })
            if (response.Headers.TryGetValues("x-ratelimit-" + key, out var values) &&
                long.TryParse(string.Join(",", values), NumberStyles.None, CultureInfo.InvariantCulture, out var number) &&
                number <= MaxSafeInteger)
                limits[key] = number;
        if (limits.Count > 0) usage["limits"] = limits;
        return usage;
    }

    public async Task<(string Text, JsonArray Calls)> ReadAnswerAsync(ModelRequest request,
        Dictionary<string, string> names, bool responses)
    {
        var (text, proposals) = responses ? await ReadResponsesAsync(request.Delta) : await ReadChatAsync(request.Delta);
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var calls = new JsonArray();
        foreach (var part in proposals)
        {
            if (!AzureRequests.ValidCallId(part.Id) || !ids.Add(part.Id)) throw BadResponse();
            if (!names.TryGetValue(part.Name, out var name))
                throw Unsupported("The model requested a tool that was not offered");
            var input = Object(JsonNode.Parse(part.Arguments));
            if (input.Any(entry => entry.Key.Length is < 1 or > 120)) throw BadResponse();
            calls.Add(J.Object(new { part.Id, name, input }));
        }
        if (request.OutputSchema != null && calls.Count == 0) JsonDocument.Parse(text).Dispose();
        ToolCalls = calls.Count;
        return (text, calls);
    }

    private async IAsyncEnumerable<SseItem<string>> Events()
    {
        if (response.Content.Headers.ContentLength > StreamLimit) throw BadResponse();
        var content = await response.Content.ReadAsStreamAsync(ct);
        using var stream = new LimitedStream(content);
        await foreach (var item in SseParser.Create(stream).EnumerateAsync(ct))
        {
            ct.ThrowIfCancellationRequested();
            if (item.Data.Length != 0) yield return item;
        }
    }

    // Limit decoded bytes, including framing and unterminated events, without buffering a full answer.
    private sealed class LimitedStream(Stream source) : Stream
    {
        private int remaining = StreamLimit;
        private int Check(int count) => (remaining -= count) >= 0 ? count : throw BadResponse();
        public override int Read(byte[] buffer, int offset, int count) => Check(source.Read(buffer, offset, count));
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Check(await source.ReadAsync(buffer, cancellationToken));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override void Flush() => throw new NotSupportedException();
    }
}
