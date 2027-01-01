using System.Text;

namespace AgentAutomation;

internal sealed partial class AzureStream
{
    private sealed class Progress
    {
        public bool Hidden { get; set; }
        public bool Final { get; set; }
        public bool Refused { get; set; }
        public StringBuilder Sent { get; } = new();
        public List<string> Pending { get; } = [];
    }

    private sealed class Completion
    {
        public StringBuilder Text { get; } = new();
        public List<string> Remaining { get; } = [];
        public List<Proposal> Calls { get; } = [];
        public List<JsonObject> Searches { get; } = [];
        public List<JsonArray> Citations { get; } = [];
        public long? Requests { get; init; }
    }

    private static AppError StreamError(JsonNode? error)
    {
        // Upstream messages may quote private prompts, tool arguments or credentials.
        var code = error is JsonObject obj ? (obj["code"] ?? obj["type"])?.ToString().ToLowerInvariant() : null;
        return code switch
        {
            "rate_limit_exceeded" => new AppError(429, "rate_limited", "Provider rate limit reached"),
            "insufficient_quota" => new AppError(402, "quota", "Provider quota reached"),
            "invalid_api_key" or "unauthorized" => Authorization("Provider access denied. Check your connection and model access"),
            "server_error" => new AppError(503, "provider_unavailable", "Provider unavailable"),
            "context_length_exceeded" or "invalid_request_error" or "invalid_prompt" or "content_filter" or
                "content_policy_violation" or "invalid_function_parameters" or "invalid_json_schema" or
                "unsupported_parameter" or "unsupported_value" or "deploymentnotfound" or "model_not_found" =>
                AzureProvider.Rejection(error as JsonObject),
            _ => BadResponse()
        };
    }

    private static string? Phase(JsonObject item) => item.Text("phase") switch
    {
        null => null,
        "commentary" => "commentary",
        "final_answer" => "final_answer",
        _ => throw BadResponse()
    };

    private async Task<Completion> CompleteAsync(Func<string, Task>? delta = null)
    {
        var progress = new Progress?[128];
        var buffering = false;
        await foreach (var item in Events())
        {
            if (item.Data == "[DONE]") break;
            var frame = Object(JsonNode.Parse(item.Data));
            var type = Required(frame, "type");
            if (type == "error" || item.EventType == "error" || frame["error"] != null)
                throw StreamError(frame["error"] ?? frame);
            var index = frame.ContainsKey("output_index") ? Index(frame, "output_index") : 0;
            var state = progress[index] ??= new Progress();
            switch (type)
            {
                case "response.output_item.added":
                case "response.output_item.done":
                    var part = Object(frame["item"]);
                    var phase = Phase(part);
                    if (Required(part, "type") != "message" || phase == "commentary")
                    {
                        state.Hidden = true;
                        state.Pending.Clear();
                        buffering = progress.Any(p => p?.Pending.Count > 0);
                    }
                    if (phase == "final_answer") state.Final = true;
                    break;
                case "response.output_text.delta" when delta != null && !state.Hidden && !state.Refused:
                    var chunk = Required(frame, "delta");
                    if (chunk.Length == 0) break;
                    // A phase may only be supplied at completion. Do not stream unclassified
                    // commentary or let subsequent chunks jump ahead of buffered text.
                    if (state.Final && !buffering)
                    {
                        state.Sent.Append(chunk);
                        await delta(chunk);
                    }
                    else
                    {
                        buffering = true;
                        state.Pending.Add(chunk);
                    }
                    break;
                case "response.refusal.delta":
                    state.Refused = true;
                    break;
                case "response.completed":
                case "response.failed":
                case "response.incomplete":
                    var terminal = Object(frame["response"]);
                    Report(terminal["usage"], chat: false);
                    if (type == "response.failed" || terminal["error"] != null)
                        throw StreamError(terminal["error"]);
                    var reason = terminal["incomplete_details"] is { } details ? Object(details).Text("reason") : null;
                    if (type == "response.incomplete")
                        throw reason switch
                        {
                            "max_output_tokens" => Unsupported("Azure reached the token limit before completing the response"),
                            "content_filter" => Unsupported("Azure declined the response"),
                            _ => BadResponse()
                        };
                    return ParseCompleted(terminal, progress);
            }
        }
        throw BadResponse();
    }

    // Only the terminal response authorizes a proposal. Never replay partial arguments,
    // raw provider items, or reasoning into the next request.
    private static Completion ParseCompleted(JsonObject terminal, Progress?[] progress)
    {
        var items = Items(terminal["output"]);
        if (terminal.Text("status") != "completed" || items.Count is < 1 or > 128) throw BadResponse();
        var result = new Completion
        {
            Requests = terminal["tool_usage"] is JsonObject usage && usage["web_search"] is JsonObject web
                ? Count(web["num_requests"]) : null
        };
        for (var index = 0; index < items.Count; index++)
        {
            var item = Object(items[index]);
            var type = Required(item, "type");
            if (type == "reasoning") continue;
            if (item.ContainsKey("status") && item.Text("status") != "completed") throw BadResponse();
            switch (type)
            {
                case "message":
                    ReadMessage(result, item, progress[index]);
                    break;
                case "function_call":
                    var call = new Proposal(Required(item, "call_id"), Required(item, "name"), Required(item, "arguments"));
                    if (call.Id.Length is < 1 or > 256 || call.Name.Length is < 1 or > 64 ||
                        call.Arguments.Length > ArgumentLimit) throw BadResponse();
                    result.Calls.Add(call);
                    break;
                case "web_search_call":
                    if (item.Text("status") != "completed" || item["results"] is not (null or JsonArray)) throw BadResponse();
                    if (item["action"] is { } raw)
                    {
                        var action = Object(raw);
                        if (action.ContainsKey("type") && action.Text("type") != "search" ||
                            action["sources"] is not (null or JsonArray)) throw BadResponse();
                    }
                    result.Searches.Add(item);
                    break;
                default:
                    throw BadResponse();
            }
        }
        return result;
    }

    private static void ReadMessage(Completion result, JsonObject item, Progress? state)
    {
        if (item.Text("role") != "assistant") throw BadResponse();
        var hidden = Phase(item) == "commentary" || state?.Hidden == true;
        var text = new StringBuilder();
        var refused = state?.Refused == true;
        foreach (var node in Items(item["content"]))
        {
            var part = Object(node);
            switch (part.Text("type"))
            {
                case "refusal":
                    refused = true;
                    break;
                case "output_text":
                    text.Append(Required(part, "text"));
                    if (part["annotations"] is { } raw)
                    {
                        var notes = Items(raw);
                        if (!hidden) result.Citations.Add(notes);
                    }
                    break;
                default:
                    throw BadResponse();
            }
        }
        if (hidden) return;
        if (refused) throw Unsupported("Azure declined the response");
        var visible = text.ToString();
        var prefix = state == null ? "" : state.Sent.ToString() + string.Concat(state.Pending);
        if (!visible.StartsWith(prefix, StringComparison.Ordinal)) throw BadResponse();
        if (state != null) result.Remaining.AddRange(state.Pending);
        if (visible.Length > prefix.Length) result.Remaining.Add(visible[prefix.Length..]);
        result.Text.Append(visible);
    }

    private async Task<(string Text, List<Proposal> Calls)> ReadResponsesAsync(Func<string, Task> delta)
    {
        var result = await CompleteAsync(delta);
        if (result.Searches.Count != 0) throw Unsupported("Azure returned an unapproved hosted tool call");
        var text = result.Text.ToString();
        if (result.Calls.Count == 0 && string.IsNullOrWhiteSpace(text)) throw BadResponse();
        foreach (var chunk in result.Remaining)
        {
            ct.ThrowIfCancellationRequested();
            await delta(chunk);
        }
        return (text, result.Calls);
    }

    public async Task<JsonObject> ReadSearchAsync(string query, string[] secrets)
    {
        var result = await CompleteAsync();
        if (result.Searches.Count != 1 || result.Calls.Count != 0)
            throw Unsupported("Azure did not perform exactly one hosted web search");
        var text = result.Text.ToString();
        if (string.IsNullOrWhiteSpace(text)) throw BadResponse();
        Schema.Safe(text, secrets);
        var links = new SearchResults("azure", secrets);
        foreach (var notes in result.Citations) links.Add(notes, "url_citation");
        var search = result.Searches[0];
        links.Add(search["results"] as JsonArray, "text_result");
        links.Add(search["action"]?["sources"] as JsonArray, "url");
        var output = J.Object(new { provider = "azure", query, results = links.Items, summary = SearchResults.Truncate(text, 8000) });
        if (result.Requests != null) output["requests"] = result.Requests;
        return output;
    }
}
