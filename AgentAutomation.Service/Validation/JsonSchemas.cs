using System.Text.Encodings.Web;
using System.Text.RegularExpressions;
using Json.Schema;

namespace AgentAutomation;

internal static partial class Schema
{
    private static readonly JsonSerializerOptions SchemaJson = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static readonly Regex Uuid = new(
        @"\A(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)\z",
        RegexOptions.NonBacktracking);
    private static readonly Regex QualifiedTime = new(
        @"T[0-9]{2}:[0-9]{2}:[0-5][0-9](?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})\z", RegexOptions.NonBacktracking);

    private static readonly EvaluationOptions Evaluation = new()
    {
        OutputFormat = OutputFormat.Flag,
        RequireFormatValidation = true
    };

    // Zod accepts unqualified local times, but requires an offset or Z on a date-time.
    private static readonly Dialect ContractDialect = Dialect.Draft202012.With(
        formatRegistry: new FormatRegistry([
            Formats.Date,
            new PredicateFormat("uri", value => value.ValueKind != JsonValueKind.String ||
                value.GetString() is { } url && IsUrl(Trim(url))),
            new RegexFormat("uuid", Uuid),
            new PredicateFormat("date-time", value => value.ValueKind != JsonValueKind.String ||
                value.GetString() is { } text && QualifiedTime.IsMatch(text) && Formats.DateTime.Validate(value, out _)),
            new RegexFormat("time", new Regex(@"\A(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]+)?)?\z",
                RegexOptions.NonBacktracking)),
            new RegexFormat("email", new Regex(
                @"\A(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}\z",
                RegexOptions.NonBacktracking))
        ]));

    // Uri.TryCreate also accepts absolute filesystem paths, which are not URL inputs.
    private static bool IsUrl(string text) => Uri.TryCreate(text, UriKind.Absolute, out var uri) &&
        text.StartsWith(uri.Scheme + ":", StringComparison.OrdinalIgnoreCase);

    private static bool InvalidJson(Exception error) => error is JsonException or JsonSchemaException or
        InvalidOperationException or ArgumentException or FormatException or OverflowException or RegexMatchTimeoutException;
    private static AppError BadSchema() => Invalid("Invalid or unsupported JSON schema");

    public static void Validate(JsonObject schema) => Compile(schema, native: false);

    public static bool Matches(JsonObject schema, JsonNode? value, bool native = false)
    {
        var validator = Compile(schema, native);
        try
        {
            return Accepts(validator, value);
        }
        catch (Exception error) when (InvalidJson(error))
        {
            throw BadSchema();
        }
    }

    private static bool Accepts(JsonSchema validator, JsonNode? value) =>
        validator.Evaluate(JsonSerializer.SerializeToElement(value), Evaluation).IsValid;

    private static JsonSchema Compile(JsonObject source, bool native)
    {
        var nodes = 0;
        void Inspect(JsonNode? part, int depth)
        {
            if (!native && (depth > 10 || ++nodes > 128)) throw BadSchema();
            if (part is JsonValue boolean && boolean.TryGetValue<bool>(out _)) return;
            if (part is not JsonObject obj) throw BadSchema();
            foreach (var (key, value) in obj)
            {
                switch (key)
                {
                    case "title" or "description" or "default" or "examples" or "deprecated" or "readOnly" or
                        "writeOnly" or "type" or "const" or "required" or "minimum" or "maximum" or "multipleOf" or
                        "exclusiveMinimum" or "exclusiveMaximum" or "minItems" or "maxItems" or "minLength" or
                        "maxLength" or "minProperties" or "maxProperties":
                    case "enum" when value is JsonArray { Count: > 0 }:
                    case "format" when value?.GetValue<string>() is "uuid" or "date-time" or "date" or "time" or "email" or "uri":
                    case "pattern" when native:
                        break;
                    case "properties" when value is JsonObject properties:
                        foreach (var child in properties) Inspect(child.Value, depth + 1);
                        break;
                    case "items" or "additionalProperties":
                    case "propertyNames" when native:
                        Inspect(value, depth + 1);
                        break;
                    case "oneOf" or "allOf" or "anyOf" when value is JsonArray choices && (native || choices.Count <= 8):
                        foreach (var child in choices) Inspect(child, depth + 1);
                        break;
                    default:
                        throw BadSchema();
                }
            }
            if (native && obj.Text("pattern") is { } pattern)
            {
                // Zod's apiVersion pattern loses its /i flag in JSON, and unlike JavaScript,
                // .NET's ECMAScript mode treats \s as ASCII and $ accepts a trailing newline.
                if (pattern == "^[a-z0-9.-]{1,50}$") pattern = "^[A-Za-z0-9.-]{1,50}$";
                pattern = pattern.Replace(@"\S", @"[^\u0009-\u000D\p{Zs}\u2028\u2029\uFEFF]");
                obj["pattern"] = pattern.EndsWith('$') ? pattern[..^1] + @"\z" : pattern;
            }
        }

        try
        {
            if (!native)
            {
                Safe(source);
                if (JsonSerializer.SerializeToUtf8Bytes(source, SchemaJson).Length > 16_384) throw BadSchema();
            }
            var schema = source.Copy();
            if (schema.Remove("$schema", out var dialect) && dialect?.GetValue<string>() is not
                ("https://json-schema.org/draft/2020-12/schema" or "http://json-schema.org/draft-07/schema#" or
                 "https://json-schema.org/draft-07/schema#")) throw BadSchema();

            // Inspect schema positions before building. No reference keywords, user patterns,
            // custom dialects or process-wide registrations of untrusted schemas.
            Inspect(schema, 0);
            var body = JsonSerializer.SerializeToElement(schema);
            if (!native && !MetaSchemas.Draft202012.Evaluate(body).IsValid) throw BadSchema();
            return JsonSchema.Build(body, new BuildOptions { Dialect = ContractDialect, SchemaRegistry = new() });
        }
        catch (Exception error) when (InvalidJson(error))
        {
            throw BadSchema();
        }
    }
}
