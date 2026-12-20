using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;

namespace AgentAutomation;

internal sealed class SearchResults(string provider, string[] secrets)
{
    private readonly HashSet<string> seen = new(StringComparer.Ordinal);
    public JsonArray Items { get; } = [];

    public static string Truncate(string value, int limit)
    {
        if (value.Length <= limit) return value;
        return char.IsHighSurrogate(value[limit - 1]) ? value[..(limit - 1)] + '\uFFFD' : value[..limit];
    }

    private static string Plain(string value)
    {
        var text = Regex.Replace(value, "<[^<>]*>", "");
        text = Regex.Replace(text, @"[<>\p{Cc}\p{Cf}]", " ")
            .Replace("&nbsp;", " ", StringComparison.OrdinalIgnoreCase)
            .Replace("&amp;", "&", StringComparison.OrdinalIgnoreCase);
        return Regex.Replace(text, @"\s+", " ").Trim();
    }

    private static bool OptionalText(JsonObject hit, string field) =>
        hit[field] == null || hit[field]?.GetValueKind() == JsonValueKind.String;

    private static Uri? Link(JsonObject hit)
    {
        if (hit["url"] is not JsonValue node || !node.TryGetValue<string>(out var raw) || raw.Length > 2048 ||
            !(raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) ||
            Regex.IsMatch(raw, @"[\s\\\p{Cc}\p{Cf}]") || !Uri.TryCreate(raw, UriKind.Absolute, out var uri) ||
            uri.Host.Length == 0 || uri.UserInfo.Length > 0 || uri.AbsoluteUri.Length > 2048) return null;
        return uri;
    }

    public void Add(JsonArray? entries, string? expectedType = null)
    {
        if (entries == null) return;
        var limit = provider == "azure" ? 24 : 5;
        var field = provider switch { "brave" => "description", "searxng" => "content", _ => "snippet" };
        foreach (var node in entries)
        {
            if (Items.Count == limit) break;
            if (node is not JsonObject hit || !OptionalText(hit, "title") || !OptionalText(hit, "snippet") ||
                provider != "azure" && (!OptionalText(hit, "content") || !OptionalText(hit, "description"))) continue;
            if (expectedType != null && (!OptionalText(hit, "type") ||
                hit.Text("type") != expectedType && !(expectedType == "url" && !hit.ContainsKey("type")))) continue;
            var uri = Link(hit);
            if (uri == null || seen.Contains(uri.AbsoluteUri)) continue;
            var rawTitle = hit.Str("title").Trim();
            var rawSnippet = hit.Str(field);
            var title = Plain(rawTitle);
            var snippet = Plain(rawSnippet);
            var parameters = new JsonObject();
            foreach (var (key, values) in QueryHelpers.ParseQuery(uri.Query)) parameters[key] = J.Node(values.ToArray());
            try
            {
                // Inspect decoded keys and complete reflected values before truncating a credential.
                Schema.Safe(new JsonArray(uri.AbsoluteUri, parameters, rawTitle, rawSnippet, title, snippet), secrets);
            }
            catch (AppError error) when (error.Code == "invalid")
            {
                continue;
            }
            if (title.Length == 0 || provider == "azure" && (rawTitle.Length > 240 || Regex.IsMatch(rawTitle, @"[\p{Cc}\p{Cf}]")))
                title = uri.Host;
            seen.Add(uri.AbsoluteUri);
            Items.Add(J.Object(new
            {
                url = uri.AbsoluteUri,
                title = Truncate(title, 240),
                snippet = Truncate(snippet, 1200)
            }));
        }
    }
}
