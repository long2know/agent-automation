namespace AgentAutomation;

internal sealed partial class Connections
{
    private JsonObject CheckInput(Actor user, JsonObject input, JsonObject? previous)
    {
        var kind = input.Str("kind");
        var visibility = input.Str("visibility");
        var grants = input.Strings("grants");
        var config = input.Obj("config").Copy();
        var prior = previous?["config"] as JsonObject;
        if (kind == "ollama") throw Forbidden();
        if (config.ContainsKey("contextLength")) throw Invalid("Context length is managed by the Ollama operator");
        if (!user.Admin && (visibility != "private" || previous is not null && previous.Str("visibility") != "private"))
            throw Forbidden();
        if (visibility == "private" && grants.Length > 0) throw Invalid("Private connections cannot be shared");
        if (grants.Contains(user.Id)) throw Invalid("The owner already has access");
        if (visibility != "private" && kind is "copilot" or "strava") throw Invalid("Personal authorizations cannot be shared");
        if (previous is not null && previous.Str("kind") != kind) throw Invalid("Choose a new connection to change service type");
        if (kind != "azure" && (config["apiMode"] is not null || config["memoryModel"] is not null))
            throw Invalid("Azure settings require an Azure connection");

        var secrets = input["credentials"] as JsonObject ?? new JsonObject();
        foreach (var (name, value) in secrets)
        {
            var allowed = kind switch
            {
                "azure" => name is "apiKey" or "tenantId" or "clientId" or "clientSecret",
                "strava" when config.Str("auth") == "web" => name is "email" or "password",
                "mcp" or "endurain" or "webhook" => name == "token",
                _ => false
            };
            if (!allowed || string.IsNullOrWhiteSpace(value?.GetValue<string>()))
                throw Invalid("Invalid credentials for this service");
        }

        if (kind == "endurain") config["endpoint"] ??= "https://fitness.long2know.com";
        if (kind is "azure" or "mcp" or "endurain" or "webhook")
        {
            var endpoint = app.Endpoint(config.Text("endpoint") ?? throw Invalid("A service URL is required"));
            if (kind == "azure" && endpoint.AbsolutePath is not ("/" or "/openai/v1" or "/openai/v1/"))
                throw Invalid("Use the Azure resource origin");
            if (kind == "endurain" && endpoint.AbsolutePath is not ("/" or "/api/v1" or "/api/v1/"))
                throw Invalid("Use the Endurain server origin");
            config["endpoint"] = PrivateEndpoint(kind)
                ? endpoint.GetLeftPart(UriPartial.Authority)
                : endpoint.AbsoluteUri.TrimEnd('/');
            if (prior is not null && prior.Text("endpoint") != config.Text("endpoint"))
                throw Invalid("Use a new connection for a different endpoint");
        }
        else if (config["endpoint"] is not null) throw Invalid("This provider has a fixed endpoint");

        if (kind == "azure") config["auth"] ??= "key";
        if (kind == "endurain") config["auth"] ??= "bearer";
        if (PrivateEndpoint(kind))
            config["auth"] = secrets["token"] is not null ? "bearer" : config.Text("auth") ?? prior.Text("auth") ?? "none";
        var auth = config.Text("auth");
        var requiresSecret = previous is null || previous.Str("status") == "disconnected" ||
                             prior.Text("auth") != auth || secrets.Count > 0;
        switch (kind)
        {
            case "azure":
                var deployments = config.Arr("deployments");
                if (deployments.Count == 0 || auth is not ("key" or "entra"))
                    throw Invalid("Configure Azure authentication and at least one deployment");
                foreach (var model in new[] { config.Text("defaultModel"), config.Text("memoryModel") })
                    if (model is not null && !deployments.Any(item => item.Text("id") == model))
                        throw Invalid("The default deployment is not configured");
                var missing = auth == "key" ? secrets["apiKey"] is null :
                    secrets["tenantId"] is null || secrets["clientId"] is null || secrets["clientSecret"] is null;
                if (requiresSecret && missing) throw Invalid("Provide complete Azure credentials");
                break;
            case "strava":
                if (auth is not ("oauth" or "export" or "web")) throw Invalid("Choose a Strava authentication method");
                if (auth == "oauth")
                {
                    if (!app.Config.AllowStravaApi || string.IsNullOrEmpty(app.Config.StravaClientId) ||
                        string.IsNullOrEmpty(app.Config.StravaClientSecret))
                        throw Invalid("Strava API access is not enabled; use exports");
                    if (prior.Text("accountId") is { } account) config["accountId"] = account;
                    else config.Remove("accountId");
                }
                else if (auth == "web")
                {
                    if (!app.Config.AllowStravaWeb) throw Invalid("Strava website sign-in is not enabled");
                    if (requiresSecret && (secrets.Text("email") is not { Length: > 0 and <= 254 } email ||
                        !new System.ComponentModel.DataAnnotations.EmailAddressAttribute().IsValid(email) ||
                        email != email.Trim() || secrets.Text("password") is not { Length: > 0 and <= 1024 }))
                        throw Invalid("Provide a Strava email and password");
                    if (prior.Text("accountId") is { } athlete) config["accountId"] = athlete;
                    else config.Remove("accountId");
                }
                else if (config["accountId"] is null) throw Invalid("Provide a stable source account identifier");
                break;
            case "copilot":
                config["auth"] = "device";
                if (string.IsNullOrEmpty(app.Config.GitHubClientId)) throw Invalid("GitHub device authorization is not configured");
                break;
            case "endurain":
                if (auth is not ("bearer" or "key")) throw Invalid("Choose Endurain API key or bearer authentication");
                if (requiresSecret && secrets["token"] is null) throw Invalid("An Endurain token is required");
                if (config["accountId"] is null) throw Invalid("Provide a stable destination account identifier");
                break;
            default:
                if (auth is not ("bearer" or "none")) throw Invalid("Choose bearer or no authentication");
                if (auth == "bearer" && requiresSecret && secrets["token"] is null) throw Invalid("Provide a bearer token");
                break;
        }
        if (prior is not null && kind is "strava" or "endurain" &&
            (prior.Text("accountId") != config.Text("accountId") || prior.Text("auth") != auth))
            throw Invalid("Use a new connection for a different fitness account");
        return config;
    }

    private async Task<JsonObject?> ServiceSecretAsync(Db tx, string ownerId, string id, JsonObject input,
        JsonObject config, JsonObject? previous, CancellationToken ct)
    {
        if (!PrivateEndpoint(input.Str("kind"))) return input["credentials"] as JsonObject;
        var proposed = app.Endpoint(input.Obj("config").Str("endpoint"));
        var current = previous is not null && previous.Str("status") != "disconnected"
            ? await ResolveAsync(tx, ownerId, id, null, false, ct)
            : null;
        var saved = current?.Credentials.Text("serviceUrl");
        if (saved is not null && proposed.AbsolutePath != "/" && proposed.AbsoluteUri != saved)
            throw Invalid("Use a new connection for a different endpoint");

        // Edits round-trip only the public origin. Keep the hidden service path in the vault.
        var credentials = new JsonObject { ["serviceUrl"] = saved ?? proposed.AbsoluteUri };
        var token = input["credentials"].Text("token") ?? current?.Credentials.Text("token");
        if (config.Str("auth") == "bearer" && token is not null) credentials["token"] = token;
        return credentials;
    }

    private Task<JsonObject> SaveAsync(Actor user, JsonObject input, string? existingId, CancellationToken ct) =>
        app.Db.TransactionAsync(async tx =>
        {
            var id = existingId ?? Guid.NewGuid().ToString();
            var previous = existingId is null ? null : await ReadAsync(tx, user.Id, id, ct, locked: true);
            if (previous is not null && previous.Str("ownerId") != user.Id) throw NotFound();
            if (previous.Bool("managed")) throw Forbidden();
            if (previous.Text("status") == "disconnecting") throw Conflict("Disconnect is in progress");
            var config = CheckInput(user, input, previous);
            var credentials = await ServiceSecretAsync(tx, user.Id, id, input, config, previous, ct);
            var status = config.Str("auth") is "oauth" or "device" ? "authorization" : "unverified";
            if (previous is not null && previous.Str("status") != "disconnected" && status == "authorization")
                status = previous.Str("status");
            if (config.Str("auth") == "web" && previous is not null && credentials is not { Count: > 0 })
                status = previous.Str("status");

            var kind = input.Str("kind");
            var visibility = input.Str("visibility");
            var grants = input.Strings("grants");
            object?[] args = [user.Id, id, kind, input.Str("name"), visibility, config, status];
            if (previous is not null)
            {
                await tx.ExecuteAsync("""
                    UPDATE connections SET name=$4,visibility=$5,config=$6,status=$7,
                      updated_at=now(),revision=revision+1,access_revision=access_revision+1
                    WHERE owner_id=$1 AND id=$2 AND kind=$3
                    """, args, ct);
                await tx.ExecuteAsync("DELETE FROM access_grants WHERE connection_id=$1", [id], ct);
            }
            else
            {
                await tx.ExecuteAsync("""
                    INSERT INTO connections(owner_id,id,kind,name,visibility,config,status)
                    VALUES($1,$2,$3,$4,$5,$6,$7)
                    """, args, ct);
            }
            if (grants.Length > 0)
                await tx.ExecuteAsync($"""
                    INSERT INTO access_grants(connection_id,user_id)
                    SELECT $1,{tx.Sql("unnest($2::uuid[])", "value FROM json_each($2)")}
                    """, [id, grants.Distinct().ToArray()], ct);
            if (credentials is { Count: > 0 })
                await PutSecretAsync(tx, user.Id, id, credentials, ct);
            await tx.AuditAsync(user.Id, previous is null ? "connection.created" : "connection.updated", id,
                J.Object(new { kind, visibility, grants }), ct);
            return await ReadAsync(tx, user.Id, id, ct);
        }, ct);
}
