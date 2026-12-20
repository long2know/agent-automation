using System.Text.Encodings.Web;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed class OllamaTools
{
    private sealed record Binding(string Name, JsonObject Schema, bool Offered, bool Native);
    private static readonly JsonSerializerOptions WireJson = new(J.Options) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly Dictionary<string, Binding> bindings = new(StringComparer.Ordinal);
    private readonly HashSet<string> ids = new(StringComparer.Ordinal);
    public JsonArray Messages { get; } = [];
    public JsonArray Definitions { get; } = [];
    public bool HasHistory => ids.Count > 0;

    public OllamaTools(ModelRequest request)
    {
        var history = request.HistoryTools ?? [];
        if (request.Tools.Count + history.Count > 128) throw BadOffer();
        if (request.Tools.Count + history.Count > 0)
        {
            var native = Schema.Manifests().SelectMany(item => item.Arr("tools"))
                .ToDictionary(tool => tool.Str("name"), tool => tool.Obj("inputSchema"), StringComparer.Ordinal);
            foreach (var tool in request.Tools) Bind(tool, true, native);
            foreach (var tool in history) Bind(tool, false, native);
        }
        Replay(request.Messages);
    }

    private static AppError BadOffer() => Invalid("Offer at most 128 distinct agent tools with object inputs");
    private static AppError BadHistory() => Invalid("Incomplete or inconsistent Ollama tool history");
    private static bool ValidId(string id) => Regex.IsMatch(id, @"\A[a-zA-Z0-9_.:-]{1,256}\z");
    private static string? StringValue(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private void Bind(JsonNode? item, bool offered, IReadOnlyDictionary<string, JsonObject> native)
    {
        if (item is not JsonObject tool || StringValue(tool["name"]) is not { Length: > 0 and <= 160 } name ||
            tool.TryGetPropertyValue("agentAllowed", out var allowed) && allowed?.GetValueKind() != JsonValueKind.True ||
            tool["inputSchema"] is not JsonObject schema || StringValue(schema["type"]) != "object")
            throw BadOffer();
        var alias = ProviderHttp.WireName(name);
        // The agent suffixes duplicate grants with their position. Trust only the actual manifest schema.
        var grantName = Regex.Replace(name, @"__[1-9][0-9]*\z", "");
        var trusted = StringValue(tool["connectionKind"]) != "mcp" &&
            native.TryGetValue(grantName, out var expected) && JsonNode.DeepEquals(expected, schema);
        if (!bindings.TryAdd(alias, new(name, schema, offered, trusted))) throw BadOffer();
        if (offered)
            Definitions.Add(J.Object(new
            {
                type = "function",
                function = new { name = alias, description = StringValue(tool["description"]) ?? "", parameters = schema }
            }));
    }

    private static JsonObject Arguments(Binding tool, JsonNode? value)
    {
        Schema.Safe(value);
        if (value is not JsonObject input || input.Any(pair => pair.Key.Length is 0 or > 120) ||
            JsonSerializer.SerializeToUtf8Bytes(input, WireJson).Length > 256 * 1024 || !Schema.Matches(tool.Schema, input, tool.Native))
            throw Unsupported("Ollama returned invalid tool arguments");
        return input;
    }

    private void Replay(JsonArray messages)
    {
        var pending = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var item in messages)
        {
            if (item is not JsonObject message || StringValue(message["role"]) is not { } role ||
                StringValue(message["content"]) is not { } content) throw BadHistory();
            if (role == "tool")
            {
                if (StringValue(message["callId"]) is not { } callId || !pending.Remove(callId, out var name))
                    throw BadHistory();
                Messages.Add(J.Object(new { role, content, tool_name = name, tool_call_id = callId }));
                continue;
            }
            if (pending.Count > 0 || role is not ("system" or "user" or "assistant")) throw BadHistory();
            var replay = J.Object(new { role, content });
            if (message.TryGetPropertyValue("calls", out var calls))
            {
                if (role != "assistant" || calls is not JsonArray { Count: <= 128 } batch) throw BadHistory();
                var functions = new JsonArray();
                foreach (var entry in batch)
                {
                    if (entry is not JsonObject call || StringValue(call["id"]) is not { } id || !ValidId(id) ||
                        !ids.Add(id) || StringValue(call["name"]) is not { } name) throw BadHistory();
                    var alias = ProviderHttp.WireName(name);
                    if (!bindings.TryGetValue(alias, out var tool) || tool.Name != name) throw BadHistory();
                    pending.Add(id, alias);
                    functions.Add(J.Object(new { id, function = new { name = alias, arguments = Arguments(tool, call["input"]) } }));
                }
                if (functions.Count > 0) replay["tool_calls"] = functions;
            }
            Messages.Add(replay);
        }
        if (pending.Count > 0) throw BadHistory();
    }

    public JsonObject Proposal(JsonNode? value)
    {
        if (value is not JsonObject call || call.ContainsKey("type") && StringValue(call["type"]) != "function" ||
            call["function"] is not JsonObject function || StringValue(function["name"]) is not { Length: > 0 and <= 64 } alias ||
            !function.ContainsKey("arguments")) throw BadResponse();
        var id = call.ContainsKey("id") ? StringValue(call["id"]) : Guid.NewGuid().ToString();
        if (id is null || !ValidId(id)) throw BadResponse();
        if (!bindings.TryGetValue(alias, out var tool) || !tool.Offered)
            throw Unsupported("Ollama requested a tool that was not offered");
        if (!ids.Add(id)) throw BadResponse();
        return J.Object(new { id, tool.Name, input = Arguments(tool, function["arguments"]) });
    }
}
