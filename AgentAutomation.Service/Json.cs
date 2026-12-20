namespace AgentAutomation;

internal static class J
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { MaxDepth = 64 };
    public static JsonNode? Node(object? value) => value is JsonNode n ? n.DeepClone() : JsonSerializer.SerializeToNode(value, Options);
    public static JsonObject Object(object value) => Node(value) as JsonObject ?? throw Invalid("Expected an object");
    public static JsonArray Array(IEnumerable<JsonNode?> items) => new(items.Select(n => n?.DeepClone()).ToArray());
    public static JsonObject Copy(this JsonObject value) => value.DeepClone().AsObject();
    public static JsonObject With(this JsonObject value, object changes)
    {
        var result = value.Copy();
        foreach (var (key, item) in Object(changes)) result[key] = item?.DeepClone();
        return result;
    }
    public static string? Text(this JsonNode? node, string key) => node?[key]?.GetValue<string>();
    public static string Str(this JsonNode? node, string key, string fallback = "") => node.Text(key) ?? fallback;
    public static int Int(this JsonNode? node, string key, int fallback = 0) =>
        node?[key] is { } n ? int.Parse(n.ToString(), CultureInfo.InvariantCulture) : fallback;
    public static long Long(this JsonNode? node, string key, long fallback = 0) =>
        node?[key] is { } n ? long.Parse(n.ToString(), CultureInfo.InvariantCulture) : fallback;
    public static bool Bool(this JsonNode? node, string key, bool fallback = false) =>
        node?[key] is { } n ? n.ToString() switch { "1" => true, "0" => false, _ => bool.Parse(n.ToString()) } : fallback;
    public static JsonObject Obj(this JsonNode? node, string key) =>
        node?[key] as JsonObject ?? throw Invalid($"Expected an object for {key}");
    public static JsonArray Arr(this JsonNode? node, string key) => node?[key] switch
    {
        null => [],
        JsonArray a => a,
        _ => throw Invalid($"Expected an array for {key}")
    };
    public static string[] Strings(this JsonNode? node, string key) =>
        node.Arr(key).Select(item => item?.GetValue<string>() ?? throw Invalid("Expected a string")).ToArray();
    public static string Iso(this DateTimeOffset instant) =>
        instant.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    public static DateTimeOffset? Date(this JsonNode? node, string key) =>
        node.Text(key) is { } s ? DateTimeOffset.Parse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal).ToUniversalTime() : null;
    public static byte[] Bytes(this JsonNode node, string key) => Convert.FromBase64String(node.Str(key));
}

internal sealed record PageRequest(string Q = "", int Limit = 50, int Offset = 0);

internal static class Api
{
    public static Actor Actor(this HttpContext ctx) => ctx.Items[typeof(Actor)] as Actor ?? throw Forbidden();
    public static string OwnerId(this HttpContext ctx) => ctx.Actor().Id;
    public static string PublicOrigin(this HttpContext ctx) => ctx.Items["publicOrigin"] as string ?? throw Forbidden();
    public static string Id(string value) => Guid.TryParseExact(value, "D", out var id) ? id.ToString() : throw Invalid("Invalid identifier");
    public static void Admin(this HttpContext ctx)
    {
        if (!ctx.Actor().Admin) throw Forbidden();
    }
    public static PageRequest Page(this HttpContext ctx)
    {
        var query = ctx.Request.Query;
        int Number(string field, int fallback, int min, int max) => !query.ContainsKey(field) ? fallback :
            int.TryParse(query[field], out var n) && n >= min && n <= max ? n : throw Invalid("Invalid pagination");
        var q = query["q"].ToString().Trim();
        if (q.Length > 120) throw Invalid("Search term is too long");
        return new(q, Number("limit", 50, 1, 200), Number("offset", 0, 0, 10_000_000));
    }
    public static async Task<JsonObject> BodyAsync(this HttpContext ctx)
    {
        if (!ctx.Request.HasJsonContentType()) throw Invalid("Expected a JSON request");
        return await JsonNode.ParseAsync(ctx.Request.Body, cancellationToken: ctx.RequestAborted) as JsonObject
            ?? throw Invalid("Expected a JSON object");
    }
}
