using System.Text;

namespace AgentAutomation;

internal sealed partial class AzureStream
{
    private sealed class Fragment
    {
        private string id = "";
        private string name = "";
        private readonly StringBuilder arguments = new();

        public void Append(JsonObject fragment)
        {
            if (fragment.Text("type") is not (null or "function")) throw BadResponse();
            id += fragment.Text("id");
            if (fragment["function"] is { } raw)
            {
                var function = Object(raw);
                name += function.Text("name");
                arguments.Append(function.Text("arguments"));
            }
            if (id.Length > 256 || name.Length > 64 || arguments.Length > ArgumentLimit) throw BadResponse();
        }

        public Proposal Finish() => new(id, name, arguments.ToString());
    }

    private async Task<(string Text, List<Proposal> Calls)> ReadChatAsync(Func<string, Task> delta)
    {
        var text = new StringBuilder();
        var parts = new Dictionary<int, Fragment>();
        string? finish = null;
        AppError? rejection = null;
        var done = false;
        try
        {
            await foreach (var item in Events())
            {
                if (item.Data == "[DONE]")
                {
                    done = true;
                    break;
                }
                var frame = Object(JsonNode.Parse(item.Data));
                Report(frame["usage"], chat: true);
                if (item.EventType == "error" || frame["error"] != null)
                    throw StreamError(frame["error"] ?? frame);
                var choices = Items(frame["choices"]);
                if (choices.Count > 1) throw BadResponse();
                if (choices.Count == 0 || rejection != null) continue;
                var choice = Object(choices[0]);
                if (choice.ContainsKey("index") && Index(choice, "index") != 0) throw BadResponse();
                var reason = choice.Text("finish_reason");
                if (reason is not (null or "stop" or "tool_calls" or "length" or "content_filter")) throw BadResponse();
                var change = choice["delta"] is { } raw ? Object(raw) : null;
                if (change.Text("role") is not (null or "assistant") || change?["function_call"] != null) throw BadResponse();
                var content = change.Text("content");
                var fragments = change?["tool_calls"] is { } value ? Items(value) : null;
                if (fragments?.Count > 128) throw BadResponse();
                // Azure can send a separate usage frame after a rejected choice.
                if (reason == "content_filter" || !string.IsNullOrEmpty(change.Text("refusal")))
                    rejection = Unsupported("Azure declined the response");
                if (reason == "length")
                    rejection = Unsupported("Azure reached the token limit before completing the response");
                if (rejection != null) continue;
                if (finish != null && (reason != null || !string.IsNullOrEmpty(content) || fragments?.Count > 0))
                    throw BadResponse();
                finish ??= reason;
                if (!string.IsNullOrEmpty(content))
                {
                    text.Append(content);
                    await delta(content);
                }
                if (fragments == null) continue;
                foreach (var node in fragments)
                {
                    var fragment = Object(node);
                    var index = Index(fragment, "index");
                    if (!parts.TryGetValue(index, out var part)) parts[index] = part = new Fragment();
                    part.Append(fragment);
                }
            }
        }
        catch (Exception) when (rejection != null && !ct.IsCancellationRequested)
        {
            throw rejection;
        }
        ct.ThrowIfCancellationRequested();
        if (rejection != null) throw rejection;
        var answer = text.ToString();
        if (!done || finish != (parts.Count > 0 ? "tool_calls" : "stop") ||
            parts.Count == 0 && string.IsNullOrWhiteSpace(answer)) throw BadResponse();
        var calls = new List<Proposal>(parts.Count);
        for (var i = 0; i < parts.Count; i++)
        {
            if (!parts.TryGetValue(i, out var part)) throw BadResponse();
            calls.Add(part.Finish());
        }
        return (answer, calls);
    }
}
