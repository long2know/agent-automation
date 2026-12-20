using Json.Schema;

namespace AgentAutomation;

internal static partial class Schema
{
    private sealed class InputContract(JsonObject shape)
    {
        public JsonObject Shape { get; } = shape;
        public JsonSchema Validator { get; } = Compile(shape, native: true);
    }

    private static class Catalog
    {
        private static JsonNode Load(string file) =>
            JsonNode.Parse(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "contracts", file)))
            ?? throw new InvalidDataException($"Missing contract data in {file}");

        public static readonly JsonArray Manifests = Load("manifests.json").AsArray();
        public static readonly Dictionary<string, InputContract> Inputs = Load("schemas.json").AsObject()
            .ToDictionary(entry => entry.Key, entry => new InputContract(entry.Value!.AsObject()));
        public static readonly Dictionary<string, InputContract> Tools = Manifests.SelectMany(m => m.Arr("tools"))
            .ToDictionary(tool => tool.Str("name"), tool => new InputContract(tool.Obj("inputSchema")));
    }

    public static JsonArray Manifests() => Catalog.Manifests.DeepClone().AsArray();

    public static JsonObject ToolInput(string name, JsonObject input) =>
        ReadInput(Catalog.Tools.GetValueOrDefault(name) ?? throw Invalid("Unknown native tool"), input);

    public static JsonObject Parse(string name, JsonObject input)
    {
        var parsed = ReadInput(Catalog.Inputs.GetValueOrDefault(name) ?? throw Invalid("Unknown input contract"), input);
        if (name == "automation")
        {
            var ids = new HashSet<string>(StringComparer.Ordinal);
            if (parsed.Arr("steps").Any(step => !ids.Add(step.Str("id"))))
                throw Invalid("Use unique step identifiers");
        }
        return parsed;
    }

    private static JsonObject ReadInput(InputContract contract, JsonObject input)
    {
        try
        {
            if (Normalize(input, contract.Shape, "") is JsonObject result && Accepts(contract.Validator, result))
                return result;
        }
        catch (Exception error) when (InvalidJson(error))
        {
            throw Invalid("Expected JSON data");
        }
        throw Invalid("Input does not match its schema");
    }

    // Defaults apply only to omitted properties. In particular, an explicit null in a chat
    // routing override clears that setting, and a prefaulted trigger has defaults of its own.
    private static JsonNode? Normalize(JsonNode? value, JsonObject shape, string field)
    {
        if (value is null) return null;
        if (value is JsonObject step && shape["oneOf"] is JsonArray variants)
        {
            shape = variants.OfType<JsonObject>().FirstOrDefault(option =>
                JsonNode.DeepEquals(option["properties"]?["kind"]?["const"], step["kind"]))
                ?? throw Invalid("Invalid step kind");
        }
        if (shape["anyOf"] is JsonArray choices)
        {
            var kind = value.GetValueKind() switch
            {
                JsonValueKind.Object => "object",
                JsonValueKind.String => "string",
                JsonValueKind.Number => "number",
                _ => "boolean"
            };
            shape = choices.OfType<JsonObject>().FirstOrDefault(option => option.Str("type") == kind) ?? shape;
        }
        if (value is JsonObject obj && shape["properties"] is JsonObject properties)
        {
            var result = new JsonObject();
            foreach (var (key, child) in obj)
                result[key] = properties[key] is JsonObject rule ? Normalize(child, rule, key) : child?.DeepClone();
            foreach (var (key, child) in properties)
            {
                if (!result.ContainsKey(key) && child is JsonObject rule && rule.TryGetPropertyValue("default", out var initial))
                    result[key] = Normalize(initial, rule, key);
            }
            return result;
        }
        if (value is JsonObject record && shape["additionalProperties"] is JsonObject values)
        {
            var result = new JsonObject();
            foreach (var (key, child) in record)
            {
                var name = field == "mappings" ? Trim(key) : key;
                if (name.Length > shape["propertyNames"].Int("maxLength", int.MaxValue))
                    throw Invalid("Field name is too long");
                result[name] = Normalize(child, values, field);
            }
            return result;
        }
        if (value is JsonArray array && shape["items"] is JsonObject items)
            return new JsonArray(array.Select(child => Normalize(child, items, field)).ToArray());
        if (value is JsonValue scalar)
        {
            if (shape.Str("type") == "string" && scalar.TryGetValue<string>(out var text))
                return NormalizeText(text, shape, field);
            if (scalar.GetValueKind() == JsonValueKind.Number && scalar.TryGetValue<double>(out var number))
            {
                if (!double.IsFinite(number)) throw Invalid("Expected a finite number");
                // JSON Schema accepts 1.0 and 1e1 as integers. Store the same integral
                // representation that consumers of parsed Zod numbers expect.
                if (shape.Str("type") == "integer" && double.IsInteger(number))
                    return JsonSerializer.SerializeToNode(checked((long)number));
            }
        }
        return value.DeepClone();
    }

    private static string NormalizeText(string text, JsonObject shape, string field)
    {
        if (shape.Str("format") == "uuid" && Uuid.IsMatch(text)) return text.ToLowerInvariant();

        // Zod does not export its string transforms. Only normalize declared fields:
        // echo text, notification tool messages, descriptions and opaque records are verbatim.
        var trim = field switch
        {
            "name" or "instructions" or "prompt" or "tool" or "cron" or "model" or "defaultModel" or
            "memoryModel" or "endpoint" or "accountId" or "enabledTools" or "connectors" or "tools" or
            "include" or "exclude" or "mappings" or "q" => true,
            "type" or "status" or "id" or "text" => shape["minLength"] is not null,
            "message" => shape["pattern"] is null,
            _ => false
        };
        if (trim) text = Trim(text);
        // Zod counts UTF-16 code units, JSON Schema counts Unicode scalar values.
        if (text.Length > shape.Int("maxLength", int.MaxValue)) throw Invalid("Text is too long");
        // Use CLDR for aliases and the system list for IANA zones with no Windows
        // mapping. Looking up arbitrary files by name also accepts "localtime".
        if (field == "timezone" && !TimeZoneInfo.TryConvertIanaIdToWindowsId(text, out _) &&
            !TimeZoneInfo.GetSystemTimeZones().Any(zone => zone.HasIanaId && zone.Id.Equals(text, StringComparison.OrdinalIgnoreCase)))
            throw Invalid("Use an IANA time zone");
        return text;
    }

    private static string Trim(string text)
    {
        // ECMAScript considers BOM whitespace but not the Unicode next-line character.
        static bool Space(char c) => c == '\uFEFF' || (c != '\u0085' && char.IsWhiteSpace(c));
        var start = 0;
        var end = text.Length;
        while (start < end && Space(text[start])) start++;
        while (start < end && Space(text[end - 1])) end--;
        return text[start..end];
    }
}
