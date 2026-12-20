using System.Text;
using System.Text.Encodings.Web;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal static class WorkflowExpressions
{
    internal sealed class MissingOutput(string path) : AppError(400, "invalid", $"Missing workflow output: {path}")
    {
        public string StepId { get; } = path.Split('.')[0];
    }

    private static readonly JsonSerializerOptions InlineJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static readonly Regex Skills = new(@"\{\{\s*skill:[^{}]*\}\}", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // Null is a real JSON output. Only a missing property/index is undefined.
    private static bool Lookup(JsonNode? data, string path, out JsonNode? value)
    {
        if (path.Length > 200 || !Regex.IsMatch(path, @"\A[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*\z"))
            throw Invalid("Invalid workflow reference");
        var parts = path.Split('.');
        if (parts.Any(part => part is "__proto__" or "prototype" or "constructor"))
            throw Invalid("Invalid workflow reference");

        value = data;
        foreach (var part in parts)
        {
            if (value is JsonObject obj)
            {
                if (!obj.TryGetPropertyValue(part, out value)) return false;
            }
            else if (value is JsonArray items)
            {
                if (part == "length") value = items.Count;
                else if ((part.Length == 1 || part[0] != '0') &&
                         int.TryParse(part, NumberStyles.None, CultureInfo.InvariantCulture, out var i) && i < items.Count)
                    value = items[i];
                else return false;
            }
            else return false;
        }
        return true;
    }

    private static string Text(JsonNode? value) => value?.GetValueKind() == JsonValueKind.String
        ? value.GetValue<string>() : value?.ToJsonString(InlineJson) ?? "null";

    private sealed class References(JsonObject outputs)
    {
        // Count repeated expansions across the entire step, including nested arrays.
        private int remaining = 8 * 1024 * 1024;

        public JsonNode? Render(string template, bool prompt = false)
        {
            if (!template.Contains("{{", StringComparison.Ordinal)) return template;
            var cursor = 0;
            var result = new StringBuilder(template.Length);
            int start;
            while ((start = template.IndexOf("{{", cursor, StringComparison.Ordinal)) >= 0)
            {
                var end = template.IndexOf("}}", start + 2, StringComparison.Ordinal);
                if (end < 0) throw Invalid("Unclosed workflow reference");
                var path = template[(start + 2)..end].Trim();
                result.Append(template, cursor, start - cursor);
                cursor = end + 2;
                if (prompt && Regex.IsMatch(path, @"\Askill:[^{}]+\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                {
                    result.Append(template, start, cursor - start);
                    continue;
                }
                if (!Lookup(outputs, path, out var value)) throw new MissingOutput(path);
                var rendered = Text(value);
                remaining -= rendered.Length;
                if (remaining < 0) throw Invalid("Workflow references expand to too much data");
                // Preserve the type of whole-field references and never interpret inserted text again.
                if (!prompt && start == 0 && cursor == template.Length) return value?.DeepClone();
                result.Append(rendered);
            }
            return result.Append(template, cursor, template.Length - cursor).ToString();
        }

        public JsonNode? Substitute(JsonNode? value) => value switch
        {
            JsonObject obj => new JsonObject(obj.Select(pair =>
                KeyValuePair.Create(pair.Key, Substitute(pair.Value)))),
            JsonArray array => new JsonArray(array.Select(Substitute).ToArray()),
            JsonValue scalar when scalar.GetValueKind() == JsonValueKind.String => Render(scalar.GetValue<string>()),
            _ => value?.DeepClone()
        };
    }

    public static JsonObject Resolve(JsonObject step, JsonObject outputs)
    {
        var references = new References(outputs);
        var resolved = step.Copy();
        switch (step.Str("kind"))
        {
            case "tool":
                resolved["input"] = references.Substitute(step["input"]);
                break;
            case "transform":
                resolved["value"] = references.Substitute(step["value"]);
                break;
            case "notify":
            case "approval":
                resolved["message"] = Text(references.Render(step.Str("message")));
                break;
            case "agent":
                var template = step.Str("prompt");
                var prompt = Text(references.Render(template, prompt: true));
                if (!Skills.Matches(template).Select(m => m.Value).SequenceEqual(Skills.Matches(prompt).Select(m => m.Value)))
                    throw Invalid("Workflow output cannot select agent skills");
                resolved["prompt"] = prompt;
                break;
            default:
                return step;
        }
        try { return Schema.Parse("step", resolved); }
        catch (AppError) { throw Invalid($"Invalid resolved input for step {step.Str("id")}"); }
    }

    public static bool Matches(JsonObject condition, JsonObject outputs, JsonNode? previous)
    {
        var path = condition.Str("path");
        var op = condition.Str("operator");
        var present = Lookup(outputs, path, out var current);
        if (op == "exists") return present;
        if (op == "changed") return present && Lookup(previous, path, out var prior) && !JsonNode.DeepEquals(current, prior);
        if (!condition.TryGetPropertyValue("value", out var expected)) throw Invalid("A comparison requires a value");
        if (!present) return false;
        if (expected?.GetValueKind() == JsonValueKind.String)
            expected = new References(outputs).Render(expected.GetValue<string>());
        if (op == "eq") return JsonNode.DeepEquals(current, expected);
        if (op == "ne") return !JsonNode.DeepEquals(current, expected);
        if (current == null || expected == null || current.GetValueKind() != expected.GetValueKind()) return false;

        int comparison;
        if (current.GetValueKind() == JsonValueKind.String)
            comparison = string.CompareOrdinal(current.GetValue<string>(), expected.GetValue<string>());
        else if (current.GetValueKind() == JsonValueKind.Number)
            comparison = double.Parse(current.ToJsonString(), CultureInfo.InvariantCulture)
                .CompareTo(double.Parse(expected.ToJsonString(), CultureInfo.InvariantCulture));
        else return false;
        return op switch
        {
            "lt" => comparison < 0,
            "lte" => comparison <= 0,
            "gt" => comparison > 0,
            "gte" => comparison >= 0,
            _ => throw Invalid("Invalid workflow comparison")
        };
    }
}
