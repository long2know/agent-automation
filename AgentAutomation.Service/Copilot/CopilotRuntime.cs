using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;
using Microsoft.Extensions.Logging.Abstractions;

#pragma warning disable MCPSDK001 // Pinned SDK isolation, policy and exact-model APIs.
namespace AgentAutomation;

internal static class CopilotRuntime
{
    private const string ClientName = "AgentAutomation";
    internal static AppError PolicyDenied() => new(403, "copilot_policy", "Copilot policy could not be verified for isolated inference");
    internal static AppError ModelConflict() => Unsupported("Copilot did not confirm the requested model and reasoning effort");

    private static string Direct(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            !uri.IsDefaultPort || uri.UserInfo.Length != 0 ||
            uri.Host is not ("github.com" or "api.github.com" or "copilot-proxy.githubusercontent.com") &&
            !uri.Host.EndsWith(".githubcopilot.com", StringComparison.OrdinalIgnoreCase))
            throw Forbidden();
        return "DIRECT";
    }

    internal static CopilotClientOptions ClientOptions(string clientId, string home, CopilotJournal journal) => new()
    {
        Mode = CopilotClientMode.Empty,
        // Replace the environment, don't augment it. Credentials travel only in scoped SDK calls over stdio.
        Runtime = RuntimeConnection.ForSpawnedStdio(
            environment: new Dictionary<string, string>
            {
                ["HOME"] = home,
                ["TMPDIR"] = home,
                ["COPILOT_TELEMETRY_DISABLED"] = "true"
            },
            workingDirectory: home, baseDirectory: home, sessionIdleTimeoutSeconds: 30),
        GitHub = new() { ClientId = clientId, UseLoggedInUser = false },
        Plugins = new() { BuiltinDirectories = [] },
        Observability = new() { LogLevel = CopilotLogLevel.None, Logger = NullLogger.Instance },
        SessionFs = new()
        {
            InitialWorkingDirectory = home,
            SessionStatePath = Path.Combine(home, "session"),
            Conventions = SessionFsSetProviderConventions.Posix,
            Capabilities = new() { Binary = false, ReadFileRange = false, Sqlite = false }
        },
        ResolveSessionFsProvider = _ => journal,
        Network = new()
        {
            Scope = NetworkScope.Runtime,
            ResolveProxy = (request, _) => Task.FromResult<string?>(Direct(request.Url)),
            AuthenticateNegotiate = (_, _) => Task.FromResult<string?>(null),
            AuthenticateBasic = (_, _) => Task.FromResult<NetworkAuthenticateBasicResult?>(null)
        }
    };

    internal static async Task<T> RunAsync<T>(string clientId, Func<CopilotClient, string, CopilotJournal, Task<T>> work, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var home = Path.GetFullPath(Path.Combine(".copilot-runtime", Guid.NewGuid().ToString("N")));
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(home);
        else Directory.CreateDirectory(home, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        try
        {
            var journal = new CopilotJournal(home);
            await using var client = new CopilotClient(ClientOptions(clientId, home, journal));
            try
            {
                await client.StartAsync(ct);
                return await work(client, home, journal);
            }
            finally
            {
                // Cancelling a wait is not sufficient to stop a model call.
                await client.ForceStopAsync();
            }
        }
        finally { Directory.Delete(home, recursive: true); }
    }

    internal static CreateSessionOptions SessionOptions(ModelRequest request, string token, string home,
        CopilotJournal journal, int maxTokens, CopilotProposals proposals)
    {
        var allowed = new ToolSet();
        var excluded = new ToolSet().AddBuiltIn("*").AddMcp("*");
        foreach (var tool in proposals.Definitions) allowed.AddCustom(tool.Name);
        if (allowed.Count == 0) excluded.AddCustom("*");
        return new()
        {
            ClientName = ClientName,
            Model = request.Model,
            WorkingDirectory = home,
            EnableConfigDiscovery = false,
            SystemMessage = new() { Mode = SystemMessageMode.Replace, Content = proposals.SystemMessage },
            Policy = new() { EnforceManagedModelDefaults = true },
            GitHub = new()
            {
                Token = token,
                InteractiveUser = false,
                TelemetryEnabled = false,
                FetchManagedSettings = true,
                Capi = new() { EnableWebSocketResponses = false }
            },
            Inference = new()
            {
                ReasoningEffort = request.Reasoning,
                ReasoningSummary = ReasoningSummary.None,
                AllowMultipleToolCalls = false,
                Capabilities = new() { Limits = new() { MaxOutputTokens = maxTokens } }
            },
            Permissions = new()
            {
                Mode = PermissionMode.Manual,
                OnRequest = (_, _) =>
                {
                    proposals.Deny();
                    return Task.FromResult(PermissionDecision.Reject("Operations require application authorization."));
                }
            },
            Tools = new()
            {
                Definitions = proposals.Definitions,
                AvailableTools = allowed,
                ExcludedTools = excluded,
                ManageScheduleEnabled = false,
                Search = new() { Enabled = false },
                ImageGeneration = new() { Enabled = false },
                ProgrammaticToolCalling = new() { Enabled = false }
            },
            Extensions = new() { Enabled = false },
            ExtensionPaths = [],
            Plugins = new() { Directories = [] },
            Agents = new() { IncludedBuiltInAgents = [], Definitions = [], Directories = [] },
            Skills = new() { Enabled = false, IncludedBuiltinSkills = [], Directories = [] },
            Mcp = new() { EnableApps = false, Servers = new Dictionary<string, McpServerConfig>(), OauthTokenStorage = McpOAuthTokenStorageMode.InMemory },
            Hooks = new() { EnableHostHooks = false, EnableRepositoryHooks = false, Directories = [] },
            Instructions = new() { SkipCustomInstructions = true, OnDemandDiscovery = false, Directories = [] },
            Git = new() { EnableHostGitOperations = false, CoauthorEnabled = false },
            Filesystem = new() { TrackFileChanges = false, AdditionalDirectories = [] },
            Interaction = new() { OnAutoModeSwitchRequest = (_, _) => Task.FromResult(AutoModeSwitchResponse.No), AutoModeRecovery = false },
            Execution = new() { MaxToolTurns = 1, Autopilot = new() { ContinuationEnabled = false, MaxContinues = 0 } },
            Events = new() { Streaming = true, IncludeSubAgentStreamingEvents = false },
            State = new()
            {
                CreateSessionFsProvider = _ => journal,
                Memory = new() { Enabled = false },
                InfiniteSessions = new() { Enabled = false },
                EnableCrossSessionStore = false,
                SkipEmbeddingRetrieval = true,
                EmbeddingCacheStorage = EmbeddingCacheStorageMode.InMemory
            }
        };
    }

    // Managed hooks and plugins may be required even with all config discovery disabled.
    private static bool SafeKey(string key) => key is "model" or "allowedModels" or "effortLevel" or "contextTier" or "autoTier" or "fusionTier" or "permissions";
    private static bool SafeDocument(JsonElement? doc) => doc is null or { ValueKind: JsonValueKind.Null } ||
        doc is { ValueKind: JsonValueKind.Object } obj && obj.EnumerateObject().All(p => SafeKey(p.Name));

    private static void CheckSettings(bool server, IEnumerable<string>? keys, JsonElement? settings)
    {
        if (keys == null || !keys.All(SafeKey) || !SafeDocument(settings) || server && settings is not { ValueKind: JsonValueKind.Object })
            throw PolicyDenied();
    }

    private static void Verify(ManagedSettingsResolvedData data)
    {
        if (data is not { FailClosed: false, DeviceManaged: false, ClientManaged: not true, PolicyHelperManaged: not true, PolicyHelperFailure: null })
            throw PolicyDenied();
        CheckSettings(data.ServerManaged, data.ManagedKeys, data.Settings);
    }

    internal static void Verify(SessionManagedSettingsResolvedData data)
    {
        if (data is not { FailClosed: false, DeviceManaged: false, ClientManaged: not true, PolicyHelperManaged: not true, PolicyHelperFailure: null })
            throw PolicyDenied();
        CheckSettings(data.ServerManaged, data.ManagedKeys, data.Settings);
    }

    internal static void Verify(ManagedSettingsResolveResult policy)
    {
        if (string.IsNullOrWhiteSpace(policy.Account) || policy.Diagnostics is not { Count: 0 } ||
            policy.Layers == null || policy.Layers.Any(layer => layer.Source == "device"
                ? layer.Settings is { ValueKind: not JsonValueKind.Null }
                : layer.Source != "server" || !SafeDocument(layer.Settings))) throw PolicyDenied();
        Verify(policy.Resolved);
    }

    internal static async Task VerifyPolicyAsync(CopilotClient client, string token, CancellationToken ct) =>
        Verify(await client.Rpc.ManagedSettings.ResolveAsync(new() { GitHubToken = token, ClientName = ClientName }, ct));

    internal static void Exact(CurrentModel current, ModelRequest request)
    {
        if (current.ModelId != request.Model || request.Reasoning != null && current.ReasoningEffort != request.Reasoning)
            throw ModelConflict();
    }

    internal static void Exact(ModelSetAllowedModelsResult allowed, ModelRequest request)
    {
        if (allowed.EffectiveAllowedModels is not [var only] || only != request.Model ||
            allowed.FallbackModel != null && allowed.FallbackModel != request.Model ||
            allowed.ModelId != null && allowed.ModelId != request.Model) throw ModelConflict();
    }

    internal static async Task RestrictAsync(CopilotSession session, ModelRequest request, CancellationToken ct)
    {
        if (session.PermissionModeResult is not { Success: true } mode || mode.Mode != PermissionMode.Manual) throw PolicyDenied();
        Verify(await session.Rpc.ManagedSettings.GetAsync(ct));
        Exact(await session.Rpc.Model.GetCurrentAsync(ct), request);
        Exact(await session.Rpc.Model.SetAllowedModelsAsync([request.Model], ct), request);
        Exact(await session.Rpc.Model.GetCurrentAsync(ct), request);
    }

    internal static AppError Failure(string? type, int? status, double? seconds)
    {
        int? retry = seconds is > 0 && double.IsFinite(seconds.Value) ? (int)Math.Min(int.MaxValue, Math.Ceiling(seconds.Value)) : null;
        if (type == "rate_limit" || status == 429) return new(429, "rate_limited", "Provider rate limit reached", retry);
        if (type == "authentication" || status == 401) return Authorization("Reauthorize GitHub Copilot");
        if (type is "authorization" or "policy" || status == 403)
            return new(403, "copilot_denied", "Check the Copilot subscription, model access and organization policy");
        if (type is "quota" or "session_limits" || status == 402) return new(402, "quota", "Provider quota reached");
        if (type == "context_limit") return Unsupported("The prompt exceeds the model context limit");
        if (status is 408 or 504) return new(504, "timeout", "Provider timed out");
        if (status is >= 400 and < 500) return Unsupported("Provider rejected the request. Check the selected model and capabilities");
        return new(503, "provider_unavailable", "GitHub Copilot is unavailable", retry);
    }

    internal static AppError Failure(Exception error)
    {
        if (error is AppError known) return known;
        if (error is TimeoutException or OperationCanceledException) return Failure(null, 504, null);
        if (error is JsonException) return BadResponse();
        if (error is RemoteRpcException { ErrorData: { ValueKind: JsonValueKind.Object } data })
        {
            return Failure(
                data.TryGetProperty("errorType", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null,
                data.TryGetProperty("statusCode", out var s) && s.ValueKind == JsonValueKind.Number && s.TryGetInt32(out var n) ? n : null,
                data.TryGetProperty("retryAfterSeconds", out var r) && r.ValueKind == JsonValueKind.Number && r.TryGetDouble(out var d) ? d : null);
        }
        return Failure(null, null, null);
    }
}
