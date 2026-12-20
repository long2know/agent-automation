namespace AgentAutomation;

internal sealed class App
{
    public AppSettings Config { get; }
    public Db Db { get; }
    public Vault Vault { get; }
    public HttpClient Http { get; }
    public ILogger<App> Log { get; }
    public TimeProvider Clock { get; }
    public DateTimeOffset Now => Clock.GetUtcNow();
    public IConnections Connections { get; }
    public IProvider Providers { get; set; }
    public IAzure Azure { get; }
    public ICopilot Copilot { get; }
    public IProvider Ollama { get; }
    public IScheduler Scheduler { get; }
    public IWorkflows Workflows { get; }
    public IAgents Agents { get; }
    public ITools Tools { get; }
    public ISearch Search { get; }
    public INotifications Notifications { get; }
    public IFitness Fitness { get; }

    public App(AppSettings config, Db db, HttpClient http, ILogger<App> log, TimeProvider clock)
    {
        Config = config;
        Db = db;
        Http = http;
        Log = log;
        Clock = clock;
        Vault = new Vault(config.Keys);
        Connections = new Connections(this);
        Azure = new AzureProvider(this);
        Ollama = new OllamaProvider(this);
        Copilot = new CopilotProvider(this);
        Providers = new Providers(this);
        Scheduler = new Scheduler(this);
        Workflows = new Workflows(this);
        Agents = new Agents(this);
        Tools = new Tools(this);
        Search = new Search(this);
        Notifications = new Notifications(this);
        Fitness = new Fitness(this);
    }

    public Uri Endpoint(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != "https" ||
            uri.UserInfo.Length > 0 || uri.Query.Length > 0 || uri.Fragment.Length > 0 || value.Contains('\\'))
            throw Invalid("Use HTTPS without credentials, query or fragment");
        if (Config.AllowedOrigins.Length > 0 &&
            !Config.AllowedOrigins.Contains(uri.GetLeftPart(UriPartial.Authority), StringComparer.OrdinalIgnoreCase))
            throw new AppError(403, "origin_not_allowed", "This service origin has not been approved by the operator");
        return uri;
    }

    // Callers must supply a fixed provider URL, operator endpoint or Endpoint-checked URI.
    public async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct, int timeoutSeconds = 30)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        try
        {
            var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if ((int)response.StatusCode is >= 300 and < 400)
            {
                response.Dispose();
                throw Forbidden();
            }
            return response;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "The remote service timed out");
        }
        catch (HttpRequestException)
        {
            throw new AppError(503, "unavailable", "Could not reach the remote service");
        }
    }
}

internal sealed record RunContext(App App, JsonObject Run, string Key, CancellationToken Ct)
{
    public string Id => Run.Str("id");
    public string OwnerId => Run.Str("ownerId");
    public string? AutomationId => Run.Text("automationId");
    public string? ConversationId => Run.Text("conversationId");
    public JsonObject Spec => Run.Obj("spec");
    public bool DryRun => Run.Bool("dryRun");
    public string LeaseToken => Run.Str("leaseToken");
    public JsonObject? ActiveModel { get; init; }
    public ModelBudget? ModelBudget { get; init; }

    public Task<T> WhileLeasedAsync<T>(Func<Db, Task<T>> work) => App.Db.TransactionAsync(async tx =>
    {
        var row = await tx.OneAsync($"""
            SELECT id FROM executions WHERE id=$1 AND owner_id=$2 AND lease_token=$3
              AND status='running' AND NOT cancel_requested AND lease_until>clock_timestamp() {tx.Lock()}
            """, [Id, OwnerId, LeaseToken], Ct);
        if (row is null) throw Conflict("Execution lease lost");
        Ct.ThrowIfCancellationRequested();
        return await work(tx);
    }, Ct);

    public Task WhileLeasedAsync(Func<Db, Task> work) =>
        WhileLeasedAsync(async tx => { await work(tx); return true; });

    public Task EventAsync(string type, string message, JsonNode? data = null) => WhileLeasedAsync(tx =>
        tx.ExecuteAsync("INSERT INTO execution_events(execution_id,type,message,data) VALUES($1,$2,$3,$4)",
            [Id, type, message, data], Ct));
    public Task<JsonNode?> LoadAsync(string key) => WhileLeasedAsync(async tx =>
        (await tx.OneAsync("SELECT value FROM checkpoints WHERE execution_id=$1 AND key=$2", [Id, key], Ct))?["value"]?.DeepClone());
    public Task SaveAsync(string key, JsonNode? value) => WhileLeasedAsync(tx => tx.ExecuteAsync("""
        INSERT INTO checkpoints(execution_id,key,value) VALUES($1,$2,$3)
        ON CONFLICT(execution_id,key) DO UPDATE SET value=excluded.value
        """, [Id, key, value?.ToJsonString() ?? "null"], Ct));
    public Task ApproveAsync(string key, string action, JsonObject details) =>
        App.Workflows.ApproveAsync(this, key, action, details);
}
