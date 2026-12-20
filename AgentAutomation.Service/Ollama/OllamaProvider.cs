using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed class OllamaProvider(App app) : IProvider
{
    private sealed record Server(Uri Api, string Model, int ContextLength);

    private Server Settings(Connection connection)
    {
        if (app.Config.Ollama is not { } options || connection.Kind != "ollama" ||
            !connection.Managed || connection.Visibility != "private")
            throw Invalid("Choose a private, operator-managed Ollama connection");
        var model = options.Model;
        var config = connection.Config;
        if (model.Length is 0 or > 120 || !Regex.IsMatch(model, @"\A(?:\w[\w.-]*/)*\w[\w.-]*(?::\w[\w.-]*)?\z", RegexOptions.ECMAScript) ||
            options.ContextLength < 1 || !JsonNode.DeepEquals(config["auth"], "none") ||
            !JsonNode.DeepEquals(config["defaultModel"], model) || !JsonNode.DeepEquals(config["contextLength"], options.ContextLength))
            throw Invalid("Check the managed Ollama model and context length");
        if (model.EndsWith(":cloud", StringComparison.OrdinalIgnoreCase) || model.EndsWith("-cloud", StringComparison.OrdinalIgnoreCase))
            throw Unsupported("Choose a local Ollama model");

        // A connection is a grant, never a source of outbound addresses or credentials.
        if (!Uri.TryCreate(options.Endpoint, UriKind.Absolute, out var endpoint) || endpoint.Scheme is not ("http" or "https") ||
            endpoint.UserInfo.Length > 0 || endpoint.Query.Length > 0 || endpoint.Fragment.Length > 0 || options.Endpoint.Contains('\\'))
            throw Invalid("Check the operator's Ollama endpoint");
        var host = endpoint.IdnHost.TrimEnd('.');
        if (host.Equals("ollama.com", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".ollama.com", StringComparison.OrdinalIgnoreCase))
            throw Unsupported("Choose a self-hosted Ollama server");
        return new(new Uri(endpoint.AbsoluteUri.TrimEnd('/') + "/api/"), model, options.ContextLength);
    }

    private static bool ValidSource(JsonObject source) => source["error"] is null &&
        (!source.TryGetPropertyValue("model", out var model) || model?.GetValueKind() == JsonValueKind.String);

    private static void RequireLocal(JsonObject source, string model)
    {
        if (source["remote_host"] is not null || source["remote_model"] is not null ||
            source.Text("model") is { } actual && actual != model)
            throw Unsupported("Ollama did not confirm the selected local model");
    }

    private async Task<JsonObject> MetadataAsync(Uri uri, string? model, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var request = new HttpRequestMessage(model is null ? HttpMethod.Get : HttpMethod.Post, uri);
        if (model is not null) request.Content = JsonContent.Create(new { model });
        using var response = await app.SendAsync(request, ct);
        ProviderHttp.Check(response);
        var data = await ProviderHttp.ReadJsonAsync(response, ct);
        ct.ThrowIfCancellationRequested();
        return data;
    }

    private async Task<JsonObject> InspectAsync(Server server, CancellationToken ct)
    {
        try
        {
            var tags = await MetadataAsync(new Uri(server.Api, "tags"), null, ct);
            if (tags["error"] is not null || tags["models"] is not JsonArray models ||
                models.Any(item => item is not JsonObject tag || !ValidSource(tag) || tag["name"]?.GetValueKind() != JsonValueKind.String))
                throw BadResponse();
            var matches = models.OfType<JsonObject>().Where(tag => tag.Str("name") == server.Model).Take(2).ToArray();
            if (matches.Length != 1) throw Unsupported("The selected Ollama model is not uniquely installed");
            RequireLocal(matches[0], server.Model);

            var details = await MetadataAsync(new Uri(server.Api, "show"), server.Model, ct);
            if (!ValidSource(details)) throw BadResponse();
            RequireLocal(details, server.Model);
            var tools = false;
            if (details.TryGetPropertyValue("capabilities", out var capabilities))
            {
                if (capabilities is not JsonArray list || list.Any(item => item?.GetValueKind() != JsonValueKind.String))
                    throw BadResponse();
                var names = details.Strings("capabilities");
                if (!names.Contains("completion")) throw Unsupported("The selected Ollama model does not support chat");
                tools = names.Contains("tools");
            }
            return J.Object(new { id = server.Model, server.ContextLength, tools, structured = true, reasoning = Array.Empty<string>() });
        }
        catch (Exception e) when (e is IOException or HttpRequestException or JsonException or ArgumentException or InvalidOperationException)
        {
            ct.ThrowIfCancellationRequested();
            throw BadResponse();
        }
    }

    public async Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct) =>
        new(await InspectAsync(Settings(connection), ct));

    public async Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var server = Settings(request.Connection);
        if (request.Model != server.Model) throw Unsupported("Choose the configured Ollama model");
        if (request.MaxTokens < 1) throw Invalid("Invalid token budget");
        var tools = new OllamaTools(request);
        // Tags can be replaced with remote models after discovery. Recheck before sending any context.
        var selected = await InspectAsync(server, ct);
        if (!string.IsNullOrEmpty(request.Reasoning)) throw Unsupported("The selected model does not offer this reasoning effort");
        if ((tools.Definitions.Count > 0 || tools.HasHistory) && !selected.Bool("tools"))
            throw Unsupported("The selected Ollama model does not support tools or tool history");

        var maxTokens = Math.Min(server.ContextLength, request.MaxTokens);
        var body = J.Object(new
        {
            server.Model,
            stream = true,
            think = false,
            truncate = false,
            shift = false,
            options = new { num_ctx = server.ContextLength, num_predict = maxTokens }
        });
        body["messages"] = tools.Messages;
        if (tools.Definitions.Count > 0) body["tools"] = tools.Definitions;
        if (request.OutputSchema is not null) body["format"] = request.OutputSchema.Copy();
        using var chat = new HttpRequestMessage(HttpMethod.Post, new Uri(server.Api, "chat")) { Content = JsonContent.Create(body) };
        chat.Headers.Accept.ParseAdd("application/x-ndjson");
        var started = app.Clock.GetTimestamp();
        using var response = await app.SendAsync(chat, ct, 600);
        ProviderHttp.Check(response);

        var counts = new JsonObject();
        JsonObject Usage(int toolCalls) => counts.With(new
        {
            providerId = request.Connection.Id,
            server.Model,
            toolCalls,
            durationMs = (int)Math.Round(app.Clock.GetElapsedTime(started).TotalMilliseconds)
        });
        try
        {
            var text = new StringBuilder();
            var proposals = new List<JsonNode?>();
            var done = false;
            await foreach (var frame in FramesAsync(response.Content, ct))
            {
                ct.ThrowIfCancellationRequested();
                var part = ReadFrame(frame, counts, server, maxTokens);
                if (part.Calls is not null) proposals.AddRange(part.Calls);
                if (proposals.Count > 128 || text.Length + part.Content.Length > 4_000_000) throw BadResponse();
                if (part.Content.Length > 0)
                {
                    text.Append(part.Content);
                    await request.Delta(part.Content);
                }
                done = part.Done;
                if (done) break;
            }
            ct.ThrowIfCancellationRequested();
            var answer = text.ToString();
            if (!done || proposals.Count == 0 && string.IsNullOrWhiteSpace(answer)) throw BadResponse();
            var calls = new JsonArray();
            foreach (var proposal in proposals)
            {
                ct.ThrowIfCancellationRequested();
                calls.Add(tools.Proposal(proposal));
            }
            if (request.OutputSchema is not null && calls.Count == 0) JsonNode.Parse(answer);
            ct.ThrowIfCancellationRequested();
            return new(answer, calls, Usage(calls.Count));
        }
        catch (Exception error)
        {
            // Preserve reported counts even when the remainder cannot be trusted. Never attach raw frames.
            if (counts.Count > 0)
            {
                var safe = ct.IsCancellationRequested ? new AppError(409, "cancelled", "Model request cancelled") :
                    error as AppError ?? BadResponse();
                throw new ModelFailure(safe, Usage(0));
            }
            ct.ThrowIfCancellationRequested();
            if (error is AppError) throw;
            throw BadResponse();
        }
    }

    private static (string Content, JsonArray? Calls, bool Done) ReadFrame(JsonObject frame, JsonObject counts,
        Server server, int maxTokens)
    {
        Account(frame, counts);
        if (!ValidSource(frame) || !frame.ContainsKey("model") || frame["message"] is not JsonObject message ||
            message.Text("content") is not { } content || message.ContainsKey("role") && message.Text("role") != "assistant" ||
            message.ContainsKey("tool_calls") && message["tool_calls"] is not JsonArray { Count: <= 128 } ||
            frame["done"] is not JsonValue status || !status.TryGetValue<bool>(out var done) ||
            frame.ContainsKey("done_reason") && frame["done_reason"]?.GetValueKind() != JsonValueKind.String)
            throw BadResponse();
        RequireLocal(frame, server.Model);
        var reason = frame.Text("done_reason");
        if (reason == "length" || counts.Int("outputTokens") > maxTokens)
            throw Unsupported("Ollama reached the token limit before completing the response");
        if (counts.Long("inputTokens") + counts.Long("outputTokens") > server.ContextLength)
            throw Unsupported("Ollama exceeded the configured context length");
        if (reason is not null && (!done || reason != "stop")) throw BadResponse();
        return (content, message["tool_calls"] as JsonArray, done);
    }

    private static void Account(JsonObject frame, JsonObject counts)
    {
        int? Count(string name)
        {
            if (!frame.TryGetPropertyValue(name, out var node)) return null;
            if (node is not JsonValue value || !value.TryGetValue<int>(out var count) || count < 0) throw BadResponse();
            return count;
        }
        var input = Count("prompt_eval_count");
        var cached = Count("prompt_eval_cached_count");
        var output = Count("eval_count");
        if (input.HasValue) counts["inputTokens"] = input.Value;
        if (cached.HasValue) counts["cachedTokens"] = cached.Value;
        if (output.HasValue) counts["outputTokens"] = output.Value;
    }

    private static async IAsyncEnumerable<JsonObject> FramesAsync(HttpContent content, [EnumeratorCancellation] CancellationToken ct)
    {
        const int bodyLimit = 32 * 1024 * 1024, lineLimit = 1024 * 1024;
        if (content.Headers.ContentLength > bodyLimit) throw BadResponse();
        var stream = await content.ReadAsStreamAsync(ct);
        var utf8 = new UTF8Encoding(false, true);
        var decoder = utf8.GetDecoder();
        var bytes = new byte[16384];
        var chars = new char[utf8.GetMaxCharCount(bytes.Length)];
        var line = new StringBuilder();
        var total = 0;
        var first = true;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var read = await stream.ReadAsync(bytes, ct);
            total += read;
            if (total > bodyLimit) throw BadResponse();
            var count = decoder.GetChars(bytes, 0, read, chars, 0, flush: read == 0);
            if (read == 0) chars[count++] = '\n'; // The final frame need not have a delimiter.
            if (count == 0) continue;
            var start = first && chars[0] == '\uFEFF' ? 1 : 0;
            first = false;
            while (start < count)
            {
                var end = Array.IndexOf(chars, '\n', start, count - start);
                var length = (end < 0 ? count : end) - start;
                if (line.Length + length > lineLimit) throw BadResponse();
                line.Append(chars, start, length);
                if (end < 0) break;
                start = end + 1;
                var json = line.ToString();
                line.Clear();
                if (!string.IsNullOrWhiteSpace(json))
                    yield return JsonNode.Parse(json) as JsonObject ?? throw BadResponse();
            }
            if (read == 0) yield break;
        }
    }
}
