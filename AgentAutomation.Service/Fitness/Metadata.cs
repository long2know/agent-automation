using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    private sealed record Link(Uri Url, string Raw, string Prefix);

    // A Markdown closing parenthesis is punctuation, but balanced parentheses can belong to a URL.
    [GeneratedRegex("""(?<=^|[\s(<:"'])(?:https?://|www\.)(?:[^\s<>"'`()\\]|\([^\s<>"'`()\\]*\))+""",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LinkPattern();

    private static string Markdown(string text) => text.Replace("&amp;", "&", StringComparison.Ordinal);

    private static IEnumerable<Link> Links(string text)
    {
        var previousEnd = 0;
        foreach (Match match in LinkPattern().Matches(text))
        {
            // Don't use the preceding URL as the label for this one.
            var prefix = text[Math.Max(previousEnd, match.Index - 80)..match.Index];
            previousEnd = match.Index + match.Length;
            var raw = Markdown(match.Value).TrimEnd('.', ',', ';', '!', '*');
            if (raw.StartsWith("www.", StringComparison.OrdinalIgnoreCase)) raw = "https://" + raw;
            if (Uri.TryCreate(raw, UriKind.Absolute, out var url) && url.UserInfo.Length == 0)
                yield return new(url, raw, prefix);
        }
    }

    private static bool RaceResultsUrl(Uri url)
    {
        var address = url.Host + url.AbsolutePath;
        const RegexOptions options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
        if (Regex.IsMatch(url.Host, @"^(?:www\.)?results\.", options) ||
            Regex.IsMatch(address, @"(?:^|[./_-])(?:race|marathon)[./_-]?results?(?:[./_-]|$)", options))
            return true;
        var raceSite = Regex.IsMatch(url.Host, @"(?:^|[.-])(?:races?|marathon)(?:[.-]|$)", options) ||
            Regex.IsMatch(url.Host, @"(?:^|\.)(?:athlinks|runsignup)\.com$", options);
        return raceSite && Regex.IsMatch(address, @"(?:^|[./_-])results?(?:[./_-]|$)", options);
    }

    private static IEnumerable<string> OfficialResults(string description, string existing)
    {
        var seen = Links(existing).Select(link => link.Url.AbsoluteUri).ToHashSet(StringComparer.Ordinal);
        foreach (var (url, raw, prefix) in Links(description))
        {
            if (seen.Contains(url.AbsoluteUri) || Regex.IsMatch(url.Host, @"(^|\.)strava\.(?:com|app\.link)\.?$"))
                continue;
            var labeled = Regex.IsMatch(prefix,
                @"(?:^|[\s\[(*>])(?:official(?:\s+race)?|race)[ -]+results?\b[\s:*_\[\]()<>–—-]*$",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            if (!labeled && !RaceResultsUrl(url)) continue;
            seen.Add(url.AbsoluteUri);
            yield return raw;
        }
    }

    private static (HashSet<string> Ids, bool HasLink) StravaSources(JsonObject activity)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        if (NumericId(activity["strava_activity_id"]) is string nativeId) ids.Add(nativeId);
        foreach (var source in activity.Arr("sources"))
            if (source.Str("kind") == "strava" && source.Text("external_id") is { Length: > 0 } externalId)
                ids.Add(externalId);
        var hasLink = false;
        foreach (var (url, _, prefix) in Links(activity.Str("private_notes")))
        {
            if (url.GetLeftPart(UriPartial.Authority) is not ("https://www.strava.com" or "https://strava.com"))
                continue;
            var path = Regex.Match(url.AbsolutePath, @"\A/activities/([0-9]{1,24})/?\z");
            if (!path.Success) continue;
            hasLink = true;
            ids.Add(path.Groups[1].Value);
            var label = Regex.Match(prefix, @"\bSource:\s*\[Strava activity ([0-9]+)\]\(\z");
            if (label.Success) ids.Add(label.Groups[1].Value);
        }
        return (ids, hasLink);
    }

    internal static bool MatchesSource(JsonObject activity, string stravaId) =>
        NumericId(stravaId) != null && StravaSources(activity).Ids.SetEquals([stravaId]);

    private static string? MappedType(JsonObject source, JsonObject mappings)
    {
        var type = source.Str("type");
        if (mappings.Text(type) is string mapped) return mapped;
        var sport = type.ToLowerInvariant();
        if (sport == "run" && source.Bool("trainer")) return "treadmill_run";
        return sport is "walk" or "hike" or "tennis" or "pickleball" ? sport : null;
    }

    internal sealed record MetadataEdit(string StravaId, JsonObject Expected, JsonObject Patch)
    {
        public bool VerifiedBy(JsonObject saved)
        {
            if (!MatchesSource(saved, StravaId)) return false;
            foreach (var (field, value) in Expected)
            {
                if (!saved.TryGetPropertyValue(field, out var actual)) return false;
                if (JsonNode.DeepEquals(value, actual)) continue;
                // Endurain sanitizes Markdown, including '&' between query parameters.
                if (field is not ("description" or "private_notes") ||
                    StringValue(actual) is not string text || StringValue(value) is not string expected ||
                    Markdown(text) != Markdown(expected)) return false;
            }
            return true;
        }
    }

    internal static MetadataEdit MetadataPlan(JsonObject current, JsonObject source, JsonObject mappings)
    {
        static string Append(string? text, string extra) => string.IsNullOrEmpty(text) ? extra : $"{text}\n\n{extra}";

        var stravaId = NumericId(source["stravaId"]) ?? throw Invalid("Invalid Strava activity ID");
        if (current.Text("name") == null || !current.ContainsKey("description") || !current.ContainsKey("private_notes") ||
            current.Str("activity_type").Length == 0)
            throw Ambiguous("Endurain did not return complete activity metadata");
        var (ids, hasLink) = StravaSources(current);
        if (ids.Count > 0 && !ids.SetEquals([stravaId]))
            throw Ambiguous("Endurain contains conflicting Strava identifiers");

        var link = $"Source: [Strava activity {stravaId}](https://www.strava.com/activities/{stravaId})";
        var notes = current.Str("private_notes");
        if (!hasLink) notes = Append(notes, link);
        var description = current.Text("description");
        var additions = OfficialResults(source.Str("description"), description ?? "").ToArray();
        if (additions.Length > 0)
            description = Append(description, "Official results:\n- " + string.Join("\n- ", additions));
        var title = source.Str("title");
        if (title.EnumerateRunes().Count() > 250 || notes.EnumerateRunes().Count() > 2500 ||
            (description ?? "").EnumerateRunes().Count() > 2500)
            throw new AppError(422, "metadata_too_long", "Activity metadata exceeds Endurain limits; nothing was truncated");

        var expected = J.Object(new
        {
            name = title,
            private_notes = notes,
            activity_type = MappedType(source, mappings) ?? current.Str("activity_type"),
            description
        });
        var patch = new JsonObject();
        foreach (var (key, value) in expected)
            if (!JsonNode.DeepEquals(current[key], value)) patch[key] = value?.DeepClone();
        return new(stravaId, expected, patch);
    }
}
