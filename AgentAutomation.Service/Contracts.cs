global using System.Globalization;
global using System.Text.Json;
global using System.Text.Json.Nodes;
global using static AgentAutomation.Errors;

namespace AgentAutomation;

internal sealed record AzureOptions(JsonObject Config, string ApiKey, string[] Users);
internal sealed record OllamaOptions(string Endpoint, string Model, int ContextLength, string[] Users)
{
    public JsonObject Config => J.Object(new { auth = "none", defaultModel = Model, contextLength = ContextLength });
}
internal sealed record CreditOptions(string Viewer, decimal MonthlyUsd, string SubscriptionId, string TenantId, string ClientId, string ClientSecret);
internal sealed record SearchOptions(bool Enabled, string? BraveApiKey, int BraveMonthlyLimit, string? Endpoint);

internal sealed record AppSettings
{
    public string BasePath { get; init; } = "";
    public string? PublicOrigin { get; init; }
    public string LogoutUrl { get; init; } = "/outpost.goauthentik.io/sign_out";
    public string[] AllowedOrigins { get; init; } = [];
    public string[] TrustedProxies { get; init; } = ["127.0.0.1", "::1"];
    public string? ProxySecret { get; init; }
    public bool RequireProxySecret { get; init; }
    public string AdminGroup { get; init; } = "agent-automation-admins";
    public string SqlitePath { get; init; } = "/data/agent-automation.sqlite";
    public string? DatabaseUrl { get; init; }
    public byte[][] Keys { get; init; } = [];
    public string? GitHubClientId { get; init; }
    public string? GitHubClientSecret { get; init; }
    public bool AllowStravaApi { get; init; }
    public bool AllowStravaWeb { get; init; }
    public const int DefaultStravaBrowserLaunchTimeoutSeconds = 30;
    public const int DefaultStravaWebNavigationTimeoutSeconds = 45;
    public const int DefaultStravaWebTestTimeoutSeconds = 150;
    public int StravaBrowserLaunchTimeoutSeconds { get; init; } = DefaultStravaBrowserLaunchTimeoutSeconds;
    public int StravaWebNavigationTimeoutSeconds { get; init; } = DefaultStravaWebNavigationTimeoutSeconds;
    public int StravaWebTestTimeoutSeconds { get; init; } = DefaultStravaWebTestTimeoutSeconds;
    public string? StravaClientId { get; init; }
    public string? StravaClientSecret { get; init; }
    public int UploadBytes { get; init; } = 16 * 1024 * 1024;
    public int WorkerConcurrency { get; init; } = 4;
    public LogLevel LogLevel { get; init; } = LogLevel.Information;
    public AzureOptions? Azure { get; init; }
    public OllamaOptions? Ollama { get; init; }
    public CreditOptions? AzureCredit { get; init; }
    public SearchOptions Search { get; init; } = new(true, null, 1000, null);
}

internal sealed record Actor(string Id, string Uid, string Name, bool Admin, JsonObject Settings)
{
    public JsonObject Public => J.Object(new { Id, Name, Admin, enabled = true, Settings });
}

internal sealed class Connection(JsonObject data, JsonObject credentials, int revision, int accessRevision)
{
    public JsonObject Public { get; } = data;
    public string Id => Public.Str("id");
    public string OwnerId => Public.Str("ownerId");
    public string Kind => Public.Str("kind");
    public string Name => Public.Str("name");
    public string Visibility => Public.Str("visibility");
    public bool Managed => Public.Bool("managed");
    public string Status => Public.Str("status");
    public JsonObject Config => Public.Obj("config");
    public JsonObject Credentials { get; set; } = credentials;
    public int Revision { get; set; } = revision;
    public int AccessRevision { get; set; } = accessRevision;
}

internal interface IRoutes
{
    void Map(RouteGroupBuilder api);
}

internal interface IConnections : IRoutes
{
    Task SyncManagedAsync(Actor actor, CancellationToken ct);
    Task<JsonArray> ListAsync(string ownerId, string? kind = null, CancellationToken ct = default);
    Task<Connection> GetAsync(string ownerId, string id, string? kind = null, CancellationToken ct = default);
    Task UpdateAsync(Connection connection, JsonObject credentials, JsonObject? config = null, CancellationToken ct = default);
    Task StatusAsync(Connection connection, string status, CancellationToken ct = default);
    Task LockAsync(Db db, string ownerId, string[] ids, CancellationToken ct = default);
    Task VerifyModelAsync(string ownerId, JsonObject model, bool system = false, CancellationToken ct = default);
    Task RotateAsync(CancellationToken ct);
}

internal sealed record ModelRequest(Connection Connection, string Model, JsonArray Messages, JsonArray Tools,
    int MaxTokens, Func<string, Task> Delta, string? Reasoning = null, JsonObject? OutputSchema = null,
    JsonArray? HistoryTools = null);
internal sealed record ModelAnswer(string Text, JsonArray Calls, JsonObject Usage);

internal interface IProvider
{
    Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct);
    Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct);
}

internal interface IAzure : IProvider, IRoutes
{
    bool UsesResponses(string? mode, string model);
    Task<bool> CanViewCreditAsync(string ownerId, CancellationToken ct);
    Task<(JsonObject Output, JsonObject Usage)> SearchAsync(Connection connection, string model, string query, int maxTokens, CancellationToken ct);
}

internal interface ICopilot : IProvider, IRoutes
{
    Task DisconnectAsync(Connection connection, CancellationToken ct);
}

internal sealed record Enqueue(string OwnerId, string Source, string? AutomationId = null, JsonObject? Spec = null,
    string? ConversationId = null, bool DryRun = false, string[]? Ancestry = null);
internal interface IScheduler : IRoutes
{
    Task<JsonObject> EnqueueAsync(Enqueue request, Db? tx = null, CancellationToken ct = default);
    Task TickAsync(CancellationToken ct);
    Task<bool> RunNextAsync(string workerId, CancellationToken ct);
    Task CancelOwnerAsync(Db tx, string ownerId, CancellationToken ct);
    Task CancelAsync(string ownerId, string executionId, CancellationToken ct);
}

internal sealed record ModelBudget(int Tokens, Func<JsonObject, Task> ChargeAsync);
internal interface IAgents : IRoutes
{
    Task<JsonNode?> RunAsync(RunContext ctx, JsonObject step);
    Task<ModelBudget> DirectSearchBudgetAsync(RunContext ctx, JsonObject model);
}

internal interface IWorkflows : IRoutes
{
    Task<JsonNode?> ExecuteAsync(RunContext ctx);
    Task ApproveAsync(RunContext ctx, string key, string action, JsonObject details);
}

internal sealed record Delivery(string OwnerId, string Message, string DedupKey, string? ExecutionId = null,
    string? ChannelId = null, int? ChannelRevision = null, bool Urgent = false);
internal interface INotifications : IRoutes
{
    Task SendAsync(Delivery delivery, Db? tx = null, CancellationToken ct = default);
    Task FinishedAsync(JsonObject run, JsonObject spec, Db tx, CancellationToken ct);
    Task DeliverAsync(CancellationToken ct);
}

internal interface ITools : IRoutes
{
    Task<JsonArray> DiscoverAsync(string ownerId, JsonArray? grants = null, bool nativeOnly = false, CancellationToken ct = default);
    Task<JsonNode?> InvokeAsync(RunContext ctx, JsonObject call, JsonArray? grants = null);
    Task TestAsync(Connection connection, CancellationToken ct);
    Task DisconnectAsync(Connection connection, CancellationToken ct);
}

internal interface IFitness : IRoutes
{
    Task<JsonNode?> ExecuteAsync(RunContext ctx, JsonObject call, Connection connection);
    Task TestAsync(Connection connection, CancellationToken ct);
    Task DisconnectAsync(Connection connection, CancellationToken ct);
}
internal interface ISearch
{
    Task<JsonNode?> ExecuteAsync(RunContext ctx, JsonObject call, Connection? connection);
}

internal class AppError(int status, string code, string message, int? retryAfter = null, bool? retryable = null)
    : Exception(message)
{
    public int Status { get; } = status;
    public string Code { get; } = code;
    public int? RetryAfter { get; } = retryAfter;
    public bool Retryable => retryable ?? Status is 408 or 429 or 502 or 503 or 504;
}

internal sealed class ModelFailure(AppError error, JsonObject usage)
    : AppError(error.Status, error.Code, error.Message, error.RetryAfter, error.Retryable)
{
    public JsonObject Usage { get; } = usage;
}
internal sealed class ToolFailure(AppError error, JsonNode? output)
    : AppError(error.Status, error.Code, error.Message, error.RetryAfter, error.Retryable)
{
    public JsonNode? Output { get; } = output;
}
internal sealed class Suspension(DateTimeOffset until, string reason) : Exception(reason)
{
    public DateTimeOffset Until { get; } = until;
    public string Reason { get; } = reason;
}
internal static class Errors
{
    public static AppError Invalid(string message) => new(400, "invalid", message);
    public static AppError Forbidden() => new(403, "forbidden", "Access denied");
    public static AppError NotFound() => new(404, "not_found", "Resource not found");
    public static AppError Conflict(string message) => new(409, "conflict", message);
    public static AppError Authorization(string message) => new(403, "authorization_required", message);
    public static AppError Unsupported(string message) => new(422, "unsupported", message);
    public static AppError BadResponse() => new(502, "provider_response", "The provider returned an invalid or incomplete response");
}
