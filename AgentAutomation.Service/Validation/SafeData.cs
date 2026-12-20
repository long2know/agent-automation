using System.Text.RegularExpressions;
using System.Text.Unicode;

namespace AgentAutomation;

internal static partial class Schema
{
    private const RegexOptions CredentialOptions =
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
    private static readonly Regex CredentialKey = new(
        @"\A(?:authorization|proxyauthorization|cookie|setcookie|credentials?|password|passwd|secret|clientsecret|privatekey|apikey|xapikey|token|authtoken|accesstoken|refreshtoken|idtoken)\z",
        CredentialOptions);
    private static readonly Regex CredentialText = new(
        """\b(?:bearer\s+[\w./+~-]{6,}|basic\s+[\w/+]{16,})|\b(?:authorization|password|cookie|api[_-]?key|(?:(?:auth|access|refresh)[_-]?)?token|(?:client[_-]?)?secret)["']?\s*[:=]\s*\S|https?://[^\s/@]+@""",
        CredentialOptions);

    // Reject instead of redacting so approval, storage and dispatch see the same data.
    public static void Safe(JsonNode? value, IEnumerable<string>? secrets = null)
    {
        var known = secrets?.Where(secret => !string.IsNullOrEmpty(secret)).ToArray() ?? [];
        var nodes = 0;

        void CheckText(string text)
        {
            if (text.Contains('\0') || !Utf16.IsValid(text) || CredentialText.IsMatch(text.Replace('\uFEFF', ' ')) ||
                known.Any(secret => text.Contains(secret, StringComparison.Ordinal)))
                throw Invalid("Data must not contain credentials or invalid text");
        }

        void Visit(JsonNode? node, int depth)
        {
            if (depth > 32 || ++nodes > 200_000) throw Invalid("Data is too complex");
            switch (node)
            {
                case null:
                    break;
                case JsonArray array:
                    foreach (var item in array) Visit(item, depth + 1);
                    break;
                case JsonObject obj:
                    foreach (var (key, child) in obj)
                    {
                        CheckText(key);
                        if (key is "__proto__" or "prototype" or "constructor" ||
                            CredentialKey.IsMatch(key.Replace("-", "").Replace("_", "")))
                            throw Invalid("Data contains a reserved or credential field");
                        Visit(child, depth + 1);
                    }
                    break;
                case JsonValue scalar:
                    switch (scalar.GetValueKind())
                    {
                        case JsonValueKind.String:
                            CheckText(scalar.ToString());
                            break;
                        case JsonValueKind.Number:
                            if (scalar.TryGetValue<double>(out var number) ? !double.IsFinite(number) :
                                scalar.TryGetValue<float>(out var single) && !float.IsFinite(single))
                                throw Invalid("Expected JSON data");
                            break;
                        case JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null:
                            break;
                        default:
                            throw Invalid("Expected JSON data");
                    }
                    break;
            }
        }

        try
        {
            Visit(value, 0);
        }
        catch (Exception error) when (InvalidJson(error))
        {
            throw Invalid("Expected JSON data");
        }
    }
}
