using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class Fitness(App app) : IFitness
{
    private const int ResponseLimit = 8 * 1024 * 1024;
    private const string CallbackPath = "/fitness/strava/callback";

    public void Map(RouteGroupBuilder api)
    {
        api.MapPost("/connections/{id}/authorize", AuthorizeAsync);
        api.MapGet(CallbackPath, CallbackAsync);
        api.MapPost("/fitness/files", StageAsync);
        api.MapPost("/fitness/migrate", MigrateAsync);
        api.MapGet("/fitness/records", HistoryAsync);
        api.MapPost("/fitness/records/{id}/reconcile", ReconcileAsync);
    }

    public async Task TestAsync(Connection connection, CancellationToken ct)
    {
        if (connection.Kind == "endurain")
            await new Endurain(app, connection).ListAsync(1, 1, ct);
        else
            await TestStravaAsync(connection, ct);
    }

    public Task DisconnectAsync(Connection connection, CancellationToken ct) =>
        connection.Kind == "strava" ? DisconnectStravaAsync(connection, ct) : Task.CompletedTask;

    private static void RequireNoModelSteps(RunContext ctx)
    {
        if (ctx.ActiveModel != null || ctx.Spec.Arr("steps").Any(step =>
                step.Str("kind") == "agent" || step.Str("kind") == "tool" && step.Str("tool") == "search.azure"))
            throw Unsupported("Use uploaded Strava exports, not live Strava or direct Endurain tools, with agents or Azure Web IQ");
    }

    public async Task<JsonNode?> ExecuteAsync(RunContext ctx, JsonObject call, Connection connection)
    {
        ctx.Ct.ThrowIfCancellationRequested();
        var name = call.Str("name");
        if (name.StartsWith("endurain.", StringComparison.Ordinal))
        {
            RequireNoModelSteps(ctx);
            return await ExecuteEndurainAsync(ctx, connection, name, Schema.ToolInput(name, call.Obj("input")));
        }
        if (connection.OwnerId != ctx.OwnerId) throw Forbidden();
        CheckSource(connection);
        if (connection.Config.Str("auth") != "export") RequireNoModelSteps(ctx);
        var input = Schema.ToolInput(name, call.Obj("input"));
        return name switch
        {
            "strava.listActivities" => await ListActivitiesAsync(connection, input, ctx.Ct),
            "strava.getActivity" or "strava.getActivityMetadata" =>
                await ReadSourceAsync(connection, input.Str("stravaId"), ctx.Ct),
            "fitness.previewSync" or "fitness.syncActivities" =>
                await SyncAsync(ctx, connection, Schema.Parse("sync", input), preview: name == "fitness.previewSync"),
            "fitness.getSyncHistory" => await RecordsAsync(ctx.OwnerId, connection.Id, input.Text("destinationId"),
                input.Text("status"), new PageRequest(input.Str("q"), input.Int("limit", 50), input.Int("offset")), ctx.Ct),
            "fitness.getTrainingSummary" => await TrainingSummaryAsync(connection, input, ctx.Ct),
            _ => throw NotFound()
        };
    }

    private async Task<JsonNode> ExecuteEndurainAsync(RunContext ctx, Connection target, string name, JsonObject input)
    {
        var client = new Endurain(app, target);
        switch (name)
        {
            case "endurain.listActivities":
                var items = await client.ListAsync(input.Int("page", 1), input.Int("limit", 20), ctx.Ct);
                return J.Array(items.Select(Endurain.Summary));
            case "endurain.getActivity":
                return Endurain.Summary(await client.GetAsync(input.Str("activityId"), ctx.Ct));
            case "endurain.getImportStatus":
                return await ImportStatusAsync(ctx.OwnerId, target.Id, input.Str("jobId"), ctx.Ct);
            case "endurain.importActivity":
            case "endurain.updateActivity":
                var source = await app.Connections.GetAsync(ctx.OwnerId, input.Str("sourceId"), "strava", ctx.Ct);
                var metadataOnly = name == "endurain.updateActivity";
                var options = Schema.Parse("sync", J.Object(new
                {
                    destinationId = target.Id,
                    count = 1,
                    updateExisting = metadataOnly,
                    mappings = input["mappings"] ?? new JsonObject(),
                    archiveDays = input.Int("archiveDays")
                }));
                return await SyncAsync(ctx, source, options, selectedId: input.Str("stravaId"), metadataOnly: metadataOnly);
            default:
                throw NotFound();
        }
    }

    private sealed record Accounts(string OwnerId, string SourceId, string DestinationId,
        string SourceAccount, string DestinationAccount);

    // Account claims, advisory locks and cursor hashes depend on the exact bytes of Node's JSON.stringify.
    internal static string Identity(params object?[] parts) =>
        "[" + string.Join(',', parts.Select(part => part switch
        {
            null => "null",
            string text => QuoteKey(text),
            string[] items => Identity(items),
            int or long => Convert.ToString(part, CultureInfo.InvariantCulture),
            _ => throw new InvalidOperationException("Unsupported fitness identity component")
        })) + "]";

    private static string QuoteKey(string text)
    {
        // Even the relaxed System.Text.Json encoder escapes supplementary characters. JavaScript
        // preserves valid pairs and escapes only lone surrogates, C0 controls, quotes and backslashes.
        var result = new StringBuilder(text.Length + 2).Append('"');
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            switch (c)
            {
                case '"' or '\\': result.Append('\\').Append(c); break;
                case '\b': result.Append("\\b"); break;
                case '\t': result.Append("\\t"); break;
                case '\n': result.Append("\\n"); break;
                case '\f': result.Append("\\f"); break;
                case '\r': result.Append("\\r"); break;
                default:
                    if (char.IsSurrogatePair(text, i)) result.Append(c).Append(text[++i]);
                    else if (c < ' ' || char.IsSurrogate(c))
                        result.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    else result.Append(c);
                    break;
            }
        }
        return result.Append('"').ToString();
    }

    private static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    private static string ImportKey(string id) => $"strava-{id}-{Guid.NewGuid():D}";

    private static Accounts AccountScope(string ownerId, Connection source, Connection target)
    {
        if (source.Kind != "strava" || source.OwnerId != ownerId || source.Config.Str("accountId").Length == 0 ||
            target.Kind != "endurain" || target.Config.Str("accountId").Length == 0 || target.Config.Str("endpoint").Length == 0)
            throw Invalid("Configure stable Strava and Endurain account identifiers before synchronizing");
        var origin = Regex.Replace(target.Config.Str("endpoint"), @"/(?:api/v1/?)?\z", "", RegexOptions.IgnoreCase);
        return new(ownerId, source.Id, target.Id, source.Config.Str("accountId"), Identity(origin, target.Config.Str("accountId")));
    }

    private static async Task LockIdentityAsync(Db tx, string ownerId, string account, string claim, CancellationToken ct)
    {
        if (!tx.IsSqlite)
            await tx.ExecuteAsync("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [Identity(ownerId, account, claim)], ct);
    }

    private async Task LockAccountsAsync(Db tx, Accounts scope, CancellationToken ct)
    {
        await app.Connections.LockAsync(tx, scope.OwnerId, [scope.SourceId, scope.DestinationId], ct);
        await LockIdentityAsync(tx, scope.OwnerId, scope.SourceAccount, scope.DestinationAccount, ct);
    }

    private static string? StringValue(JsonNode? value) =>
        value is JsonValue v && v.TryGetValue<string>(out var text) ? text : null;

    private static string? NumericId(JsonNode? value)
    {
        // Use the original JSON number lexeme, never a floating point representation of a Strava ID.
        var text = value?.GetValueKind() == JsonValueKind.Number ? value.ToJsonString() : StringValue(value);
        return text is { Length: > 0 and <= 24 } && text.All(char.IsAsciiDigit) ? text : null;
    }

    private static string? Uuid(string? value)
    {
        if (value is not { Length: 36 } || !Guid.TryParseExact(value, "D", out var uuid)) return null;
        // A GUID-shaped value need not have a valid UUID version or RFC variant.
        var id = uuid.ToString();
        return uuid == Guid.Empty || uuid == Guid.AllBitsSet ||
            id[14] is >= '1' and <= '8' && id[19] is '8' or '9' or 'a' or 'b' ? id : null;
    }

    private static bool IsInstant(JsonNode? node) =>
        StringValue(node) is string text &&
        Regex.IsMatch(text, @"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})\z") &&
        DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out _);

    private static AppError Ambiguous(string message) => new(409, "needs_reconciliation", message);

    private static int? RetryAfter(HttpResponseMessage response, DateTimeOffset now)
    {
        var retry = response.Headers.RetryAfter;
        var seconds = retry?.Delta?.TotalSeconds ?? (retry?.Date - now)?.TotalSeconds;
        return seconds >= 0 ? (int)Math.Min(int.MaxValue, Math.Ceiling(seconds.Value)) : null;
    }

    private static readonly JsonDocumentOptions StrictJson = new() { AllowDuplicateProperties = false };
}
