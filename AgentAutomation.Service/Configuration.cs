using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Npgsql;

namespace AgentAutomation;

internal sealed class Configuration(IConfiguration source)
{
    private string? Get(string name, string alias)
    {
        var value = source[$"AgentAutomation:{name}"] ?? source[alias];
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }

    private string? Secret(string name, string alias, string? legacyName = null)
    {
        bool Configured(string key) => !string.IsNullOrWhiteSpace(source[$"AgentAutomation:{key}"]) ||
            !string.IsNullOrWhiteSpace(source[$"AgentAutomation:{key}File"]);
        if (legacyName != null && Configured(legacyName))
        {
            if (Configured(name))
                throw new InvalidOperationException($"Use only AgentAutomation:{name}; remove the legacy AgentAutomation:{legacyName} setting");
            name = legacyName;
        }
        var value = Get(name, alias);
        var file = Get(name + "File", alias + "_FILE");
        if (value != null && file != null) throw new InvalidOperationException($"Set only one of {alias} or {alias}_FILE");
        if (file == null) return value;
        var text = File.ReadAllText(file).Trim();
        if (text.Length == 0 && alias == "DATABASE_URL") throw new InvalidOperationException("Empty database URL file");
        return text.Length > 0 ? text : null;
    }

    private int Number(string name, string alias, int fallback, int min, int max)
    {
        var value = Get(name, alias);
        if (value == null) return fallback;
        return int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var n) && n >= min && n <= max
            ? n : throw new InvalidOperationException($"{alias} must be an integer between {min} and {max}");
    }

    private bool Flag(string name, string alias, bool fallback = false) =>
        bool.TryParse(Get(name, alias) ?? fallback.ToString(), out var value)
            ? value : throw new InvalidOperationException($"{alias} must be true or false");

    private static string[] Parts(string? value) =>
        value?.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries) ?? [];

    private static byte[]? DecodeKey(string value)
    {
        Span<byte> bytes = stackalloc byte[32];
        if (value.Length == bytes.Length * 2 && value.All(char.IsAsciiHexDigit))
            return Convert.FromHexString(value);
        return Convert.TryFromBase64String(value, bytes, out int length) && length == bytes.Length &&
            Convert.ToBase64String(bytes) == value ? bytes.ToArray() : null;
    }

    private byte[][] EncryptionKeys()
    {
        var configured = Secret("EncryptionKey", "ENCRYPTION_KEYS", legacyName: "Copilot:EncryptionKey");
        var keys = new List<byte[]>();
        foreach (var value in Parts(configured))
        {
            var key = DecodeKey(value) ?? throw new InvalidOperationException(
                "Each AGENT_AUTOMATION_ENCRYPTION_KEY entry must be 32 bytes encoded as 64 hex characters or standard Base64. For a new installation use openssl rand -base64 32.");
            if (keys.Any(existing => CryptographicOperations.FixedTimeEquals(existing, key)))
                throw new InvalidOperationException("List each encryption key only once, even when using different encodings");
            keys.Add(key);
        }
        if (keys.Count == 0) throw new InvalidOperationException("Set a persistent AgentAutomation__EncryptionKey");
        return keys.ToArray();
    }

    private static string[] Users(string? value)
    {
        var users = Parts(value);
        if (users.Any(s => !Regex.IsMatch(s, @"^authentik:[^,\s]{1,256}$")))
            throw new InvalidOperationException("Use authentik:<uid> for provider access");
        return users;
    }

    private static string Origin(string value, bool local = false, bool allowHttp = false)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            (uri.Scheme != "https" && !(uri.Scheme == "http" && (allowHttp || (local && uri.IsLoopback)))) ||
            uri.UserInfo.Length != 0 || uri.PathAndQuery != "/" || uri.Fragment.Length != 0 || value.Contains('\\'))
            throw new InvalidOperationException("Use an approved service origin without credentials, path, query or fragment");
        return uri.GetLeftPart(UriPartial.Authority);
    }

    private string[] AllowedOrigins()
    {
        var configured = source["AgentAutomation:AllowedOrigins"];
        if (string.IsNullOrWhiteSpace(configured)) configured = source["ALLOWED_ORIGINS"];
        if (string.IsNullOrWhiteSpace(configured)) return [];
        var origins = Parts(configured).Select(value => Origin(value)).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        if (origins.Length == 0) throw new InvalidOperationException("Specify HTTPS origins or leave ALLOWED_ORIGINS empty");
        return origins;
    }

    private string? DatabaseUrl()
    {
        var direct = Secret("DatabaseUrl", "DATABASE_URL");
        if (direct != null) return direct;
        var password = Secret("Postgres:Password", "PGPASSWORD");
        if (password == null && new[] { "PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "PGPASSWORD_FILE" }.All(k => source[k] == null))
            return null;
        if (string.IsNullOrEmpty(source["PGHOST"]) || string.IsNullOrEmpty(source["PGUSER"]) ||
            string.IsNullOrEmpty(source["PGDATABASE"]) || password == null)
            throw new InvalidOperationException("Provide a complete PostgreSQL configuration");
        return new NpgsqlConnectionStringBuilder
        {
            Host = source["PGHOST"],
            Username = source["PGUSER"],
            Password = password,
            Database = source["PGDATABASE"],
            Port = Number("Postgres:Port", "PGPORT", 5432, 1, 65535),
            MaxPoolSize = 20,
            Timeout = 5,
            CommandTimeout = 30,
            Timezone = "UTC"
        }.ConnectionString;
    }

    private AzureOptions? Azure()
    {
        var apiKey = Secret("Azure:ApiKey", "AZURE_OPENAI_API_KEY");
        var resource = Get("Azure:ResourceName", "AZURE_RESOURCE_NAME");
        var endpoint = Get("Azure:Endpoint", "AZURE_OPENAI_ENDPOINT");
        var models = Parts(Get("Azure:Deployment", "AZURE_OPENAI_DEPLOYMENT"))
            .Concat(Parts(Get("Azure:Deployments", "AZURE_OPENAI_DEPLOYMENTS"))).Distinct(StringComparer.Ordinal).ToArray();
        var users = Users(Get("Azure:Users", "AZURE_USERS"));
        var defaults = Parts(Get("Azure:DefaultModels", "AZURE_OPENAI_DEFAULT_MODELS"));
        if (apiKey == null && resource == null && endpoint == null && models.Length + users.Length + defaults.Length == 0)
            return null;
        if (apiKey == null || !Regex.IsMatch(apiKey, "^[!-~]+$") || (resource == null && endpoint == null) ||
            models.Length is < 1 or > 100 || models.Any(model => !Regex.IsMatch(model, @"^[a-zA-Z0-9][\w.-]{0,119}$")))
            throw new InvalidOperationException("Configure the Azure key, resource or endpoint and deployment names");
        if (resource != null && !Regex.IsMatch(resource, "^[A-Za-z0-9][A-Za-z0-9-]{0,62}$"))
            throw new InvalidOperationException("Invalid Azure resource name");
        endpoint ??= $"https://{resource}.openai.azure.com";
        if (endpoint.TrimEnd('/').EndsWith("/openai/v1", StringComparison.Ordinal))
            endpoint = endpoint.TrimEnd('/')[..^10];
        var mode = Get("Azure:ApiMode", "AZURE_OPENAI_API_MODE")?.ToLowerInvariant() ?? "auto";
        var version = Get("Azure:ApiVersion", "AZURE_OPENAI_API_VERSION");
        if (mode is not ("auto" or "responses" or "chat-completions" or "chat-only") ||
            (version != null && !Regex.IsMatch(version, @"^(v1|preview|\d{4}-\d{2}-\d{2}(-preview)?)$")))
            throw new InvalidOperationException("Invalid Azure API mode or version");
        var roles = new Dictionary<string, string>();
        foreach (var entry in defaults)
        {
            var pair = entry.Split(':', 2, StringSplitOptions.TrimEntries);
            var role = pair[0].ToLowerInvariant();
            if (pair.Length != 2 || role is not ("chat" or "memory") || !models.Contains(pair[1]) || !roles.TryAdd(role, pair[1]))
                throw new InvalidOperationException("Use chat:<deployment>,memory:<deployment> with configured Azure deployments");
        }
        var config = J.Object(new
        {
            endpoint = Origin(endpoint),
            auth = "key",
            apiMode = mode,
            defaultModel = roles.GetValueOrDefault("chat", models[0]),
            memoryModel = roles.GetValueOrDefault("memory", models[0]),
            deployments = models.Select(id => new { id, tools = mode != "chat-only", structured = false, reasoning = Array.Empty<string>() })
        });
        if (version != null) config["apiVersion"] = version;
        return new(config, apiKey, users);
    }

    private CreditOptions? Credit(AzureOptions? azure)
    {
        var viewer = Get("Azure:Credit:Viewer", "AZURE_CREDIT_VIEWER");
        var monthly = Get("Azure:Credit:MonthlyUsd", "AZURE_CREDIT_MONTHLY_USD");
        var subscription = Get("Azure:Credit:SubscriptionId", "AZURE_CREDIT_SUBSCRIPTION_ID");
        var tenant = Get("Azure:Credit:TenantId", "AZURE_CREDIT_TENANT_ID");
        var client = Get("Azure:Credit:ClientId", "AZURE_CREDIT_CLIENT_ID");
        var secret = Secret("Azure:Credit:ClientSecret", "AZURE_CREDIT_CLIENT_SECRET");
        if (viewer == null && subscription == null && tenant == null && client == null && secret == null) return null;
        if (viewer == null || Users(viewer).Length != 1 || secret == null || secret == azure?.ApiKey ||
            !decimal.TryParse(monthly, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var amount) ||
            amount <= 0 || decimal.Round(amount, 2) != amount || !Guid.TryParseExact(subscription, "D", out _) ||
            !Guid.TryParseExact(tenant, "D", out _) || !Guid.TryParseExact(client, "D", out _))
            throw new InvalidOperationException("Set the Azure credit viewer, monthly USD allowance and separate billing credentials");
        return new(viewer, amount, subscription, tenant, client, secret);
    }

    private OllamaOptions? Ollama()
    {
        var endpoint = Get("Ollama:Endpoint", "OLLAMA_ENDPOINT");
        var users = Users(Get("Ollama:Users", "OLLAMA_USERS"));
        if (endpoint == null && users.Length == 0) return null;
        var model = Get("Ollama:Model", "OLLAMA_MODEL") ?? "qwen3.5:latest";
        if (endpoint == null || !Regex.IsMatch(model, @"^(?:[\w][\w.-]*/)*\w[\w.-]*(?::\w[\w.-]*)?$") ||
            model.Length > 120 || Regex.IsMatch(model, "[:-]cloud$", RegexOptions.IgnoreCase))
            throw new InvalidOperationException("Provide a self-hosted Ollama endpoint and one installed model tag");
        var origin = Origin(endpoint, allowHttp: true);
        if (Regex.IsMatch(new Uri(origin).Host, @"(^|\.)ollama\.com\.?$", RegexOptions.IgnoreCase))
            throw new InvalidOperationException("Use a self-hosted Ollama server");
        return new(origin, model, Number("Ollama:ContextLength", "OLLAMA_CONTEXT_LENGTH", 8192, 1, int.MaxValue), users);
    }

    public AppSettings Load(bool databaseOnly = false)
    {
        var db = DatabaseUrl();
        var path = Get("SqlitePath", "SQLITE_PATH") ?? "/data/agent-automation.sqlite";
        if (db == null && !Path.IsPathFullyQualified(path))
            throw new InvalidOperationException("Set an absolute SQLite file path");
        if (databaseOnly) return new() { DatabaseUrl = db, SqlitePath = path };
        var keys = EncryptionKeys();
        var required = Flag("Auth:RequireProxySecret", "REQUIRE_PROXY_SECRET");
        var secret = Secret("Auth:ProxySecret", "PROXY_SECRET");
        if ((required || secret != null) && (secret == null || !Regex.IsMatch(secret, "^[!-~]{32,512}$") ||
            DecodeKey(secret) is { } proxyKey && keys.Any(key => CryptographicOperations.FixedTimeEquals(key, proxyKey))))
            throw new InvalidOperationException("Configure a separate proxy secret with at least 32 characters");
        var peers = Get("Auth:TrustedProxies", "TRUSTED_PROXIES");
        var trusted = peers == null ? (required ? [] : LocalPeers()) : Parts(peers);
        if (trusted.Length == 0 && !required || trusted.Any(peer => !ProxyIdentity.ValidPeer(peer)))
            throw new InvalidOperationException("Configure trusted proxy IP addresses or narrow CIDRs");
        var mount = Get("BaseUrl", "BASE_URL") ?? "/";
        var host = Get("PublicOrigin", "PUBLIC_ORIGIN");
        if (Uri.TryCreate(mount, UriKind.Absolute, out var absolute) && absolute.Scheme is "http" or "https")
        {
            if (absolute.UserInfo.Length + absolute.Query.Length + absolute.Fragment.Length != 0)
                throw new InvalidOperationException("Invalid BASE_URL");
            host = absolute.GetLeftPart(UriPartial.Authority);
            mount = absolute.AbsolutePath;
        }
        if (!Regex.IsMatch(mount, @"^(?:/[a-zA-Z0-9_-]+)*/?$")) throw new InvalidOperationException("Use a path or full HTTPS URL for BASE_URL");
        if (host != null) host = Origin(host, true);
        var logout = Get("Auth:LogoutUrl", "AUTHENTIK_LOGOUT_URL") ?? "/outpost.goauthentik.io/sign_out";
        if (logout.Contains('\\') || logout.Any(char.IsControl) || logout.StartsWith("//", StringComparison.Ordinal) ||
            (!logout.StartsWith('/') && (!Uri.TryCreate(logout, UriKind.Absolute, out var signout) ||
            signout.UserInfo.Length != 0 || signout.Scheme != "https")))
            throw new InvalidOperationException("Sign-out must use a local path or HTTPS");
        var azure = Azure();
        var search = Get("Search:Endpoint", "SEARCH_ENDPOINT");
        return new()
        {
            BasePath = mount.TrimEnd('/'),
            PublicOrigin = host,
            LogoutUrl = logout,
            DatabaseUrl = db,
            SqlitePath = path,
            Keys = keys,
            TrustedProxies = trusted,
            RequireProxySecret = required,
            ProxySecret = secret,
            AdminGroup = Get("Auth:AdminGroup", "ADMIN_GROUP") ?? "agent-automation-admins",
            AllowedOrigins = AllowedOrigins(),
            GitHubClientId = Get("Copilot:ClientId", "GITHUB_CLIENT_ID"),
            GitHubClientSecret = Secret("Copilot:ClientSecret", "GITHUB_CLIENT_SECRET"),
            AllowStravaApi = Flag("Strava:Enabled", "ALLOW_STRAVA_API"),
            AllowStravaWeb = Flag("Strava:WebEnabled", "ALLOW_STRAVA_WEB"),
            StravaBrowserLaunchTimeoutSeconds = Number("Strava:BrowserLaunchTimeoutSeconds", "STRAVA_BROWSER_LAUNCH_TIMEOUT_SECONDS",
                AppSettings.DefaultStravaBrowserLaunchTimeoutSeconds, 5, 120),
            StravaWebNavigationTimeoutSeconds = Number("Strava:WebNavigationTimeoutSeconds", "STRAVA_WEB_NAVIGATION_TIMEOUT_SECONDS",
                AppSettings.DefaultStravaWebNavigationTimeoutSeconds, 5, 180),
            StravaWebTestTimeoutSeconds = Number("Strava:WebTestTimeoutSeconds", "STRAVA_WEB_TEST_TIMEOUT_SECONDS",
                AppSettings.DefaultStravaWebTestTimeoutSeconds, 30, 600),
            StravaClientId = Get("Strava:ClientId", "STRAVA_CLIENT_ID"),
            StravaClientSecret = Secret("Strava:ClientSecret", "STRAVA_CLIENT_SECRET"),
            UploadBytes = Number("UploadBytes", "UPLOAD_BYTES", 16 * 1024 * 1024, 1, 64 * 1024 * 1024),
            WorkerConcurrency = Number("WorkerConcurrency", "WORKER_CONCURRENCY", 4, 1, 16),
            LogLevel = Get("LogLevel", "LOG_LEVEL")?.ToLowerInvariant() switch
            {
                "debug" => LogLevel.Debug,
                "info" or "information" or null => LogLevel.Information,
                "warn" or "warning" => LogLevel.Warning,
                "error" => LogLevel.Error,
                "silent" or "none" => LogLevel.None,
                _ => throw new InvalidOperationException("Use debug, info, warn, error or silent for LOG_LEVEL")
            },
            Azure = azure,
            AzureCredit = Credit(azure),
            Ollama = Ollama(),
            Search = new(Flag("Search:Enabled", "SEARCH_ENABLED", true), Secret("Search:BraveApiKey", "BRAVE_API_KEY"),
                Number("Search:BraveMonthlyLimit", "BRAVE_MONTHLY_LIMIT", 1000, 0, int.MaxValue),
                search == null ? null : Origin(search, allowHttp: true))
        };
    }

    private static string[] LocalPeers()
    {
        string[] local = ["127.0.0.1", "::1"];
        if (!OperatingSystem.IsLinux() || !File.Exists("/.dockerenv")) return local;
        var gateways = NetworkInterface.GetAllNetworkInterfaces().SelectMany(i => i.GetIPProperties().GatewayAddresses)
            .Select(g => g.Address).Where(a => a.AddressFamily == AddressFamily.InterNetwork).Distinct().ToArray();
        if (gateways.Length != 1) return local;
        return gateways[0].GetAddressBytes() switch
        {
            [10, ..] or [172, >= 16 and <= 31, ..] or [192, 168, ..] => [.. local, gateways[0].ToString()],
            _ => local
        };
    }
}
