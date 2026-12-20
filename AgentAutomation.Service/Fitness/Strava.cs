using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    private const string StravaOrigin = "https://www.strava.com";
    private sealed record Grant(string AccessToken, string RefreshToken, long ExpiresAt, string? Athlete);
    private static AppError Reauthorize() => Authorization("Reauthorize your Strava connection");
    private static AppError InvalidStrava() => new(502, "strava_response", "Strava returned an invalid response");

    private (string Id, string Secret) OAuth(Connection source)
    {
        if (source.Kind != "strava" || source.Config.Str("auth") != "oauth")
            throw Invalid("Select a Strava OAuth connection");
        if (!app.Config.AllowStravaApi || string.IsNullOrEmpty(app.Config.StravaClientId) ||
            string.IsNullOrEmpty(app.Config.StravaClientSecret))
            throw Unsupported("Strava API access is disabled; use your own exported files");
        return (app.Config.StravaClientId, app.Config.StravaClientSecret);
    }

    private void CheckSource(Connection source)
    {
        if (source.Kind != "strava") throw Invalid("Select a Strava connection");
        if (source.Config.Str("auth") == "export")
        {
            if (source.Config.Str("accountId").Length == 0) throw Invalid("Provide a stable source account identifier");
            return;
        }
        OAuth(source);
        if (source.Status == "authorization" || source.Config.Str("accountId").Length == 0 ||
            source.Credentials.Str("refreshToken").Length == 0) throw Reauthorize();
    }

    private async Task<JsonObject> AuthorizeAsync(HttpContext http, string id, CancellationToken ct)
    {
        var ownerId = http.OwnerId();
        var source = await app.Connections.GetAsync(ownerId, Api.Id(id), "strava", ct);
        if (source.OwnerId != ownerId) throw Forbidden();
        var client = OAuth(source);
        var state = $"{source.Id}.{WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32))}";
        var url = QueryHelpers.AddQueryString(StravaOrigin + "/oauth/authorize", new Dictionary<string, string?>
        {
            ["client_id"] = client.Id,
            ["response_type"] = "code",
            ["scope"] = "read,activity:read_all",
            ["state"] = state,
            ["redirect_uri"] = $"{http.PublicOrigin()}{app.Config.BasePath}/api{CallbackPath}"
        });
        await app.Connections.UpdateAsync(source, source.Credentials.With(new
        {
            oauthState = state,
            oauthExpiresAt = app.Now.AddMinutes(10).ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture)
        }), ct: ct);
        return J.Object(new { url });
    }

    private async Task CallbackAsync(HttpContext http, CancellationToken ct)
    {
        http.Response.Headers["Referrer-Policy"] = "no-referrer";
        var query = http.Request.Query;
        var state = QueryField(query, "state");
        var code = QueryField(query, "code");
        var scope = QueryField(query, "scope");
        var error = QueryField(query, "error");
        if (state == null || !Regex.IsMatch(state, @"\A[0-9a-fA-F-]{36}\.[a-zA-Z0-9_-]{43}\z") ||
            code is { Length: 0 or > 2048 } || scope is { Length: > 1024 } || error is { Length: > 1024 })
            throw Invalid("Invalid Strava callback");
        var ownerId = http.OwnerId();
        var source = await app.Connections.GetAsync(ownerId, Api.Id(state[..36]), "strava", ct);
        OAuth(source);
        var credentials = source.Credentials.Copy();
        if (source.OwnerId != ownerId || state != credentials.Text("oauthState") ||
            credentials.Long("oauthExpiresAt") <= app.Now.ToUnixTimeMilliseconds()) throw Forbidden();

        // Consume the owner-bound state by revision before exchanging the one-time code.
        credentials.Remove("oauthState");
        credentials.Remove("oauthExpiresAt");
        await app.Connections.UpdateAsync(source, credentials, ct: ct);
        if (code == null || !string.IsNullOrEmpty(error) || scope?.Split(',').Contains("activity:read_all") != true)
            throw Reauthorize();
        var grant = await ExchangeAsync(source, "authorization_code", "code", code, ct);
        if (grant.Athlete == null) throw InvalidStrava();
        if (source.Config.Text("accountId") is string athlete && athlete != grant.Athlete)
            throw Invalid("Use a new connection to authorize a different Strava athlete");
        await app.Connections.UpdateAsync(source, Credentials(grant), source.Config.With(new { accountId = grant.Athlete }));
        await app.Connections.StatusAsync(source, "connected");
        await app.Db.AuditAsync(ownerId, "strava.authorized", source.Id);
        http.Response.StatusCode = StatusCodes.Status303SeeOther;
        http.Response.Headers.Location = $"{app.Config.BasePath}/connections";
    }

    private static JsonObject Credentials(Grant grant) => J.Object(new
    {
        grant.AccessToken,
        grant.RefreshToken,
        expiresAt = grant.ExpiresAt.ToString(CultureInfo.InvariantCulture)
    });

    private async Task<JsonNode> ReadStravaAsync(HttpResponseMessage response, CancellationToken ct)
    {
        if (!response.IsSuccessStatusCode)
        {
            var wait = RetryAfter(response, app.Now);
            if (wait == 0) wait = null;
            // Without a Retry-After, Strava's short quota resets at the next quarter hour.
            throw (int)response.StatusCode switch
            {
                401 or 403 => Reauthorize(),
                404 => NotFound(),
                429 => new AppError(429, "rate_limited", "Strava's request limit was reached",
                    wait ?? 900 - (int)(app.Now.ToUnixTimeSeconds() % 900)),
                >= 500 or 408 => new AppError(503, "unavailable", "Strava is temporarily unavailable", wait),
                _ => Unsupported("Strava rejected the request")
            };
        }
        try
        {
            var bytes = await ProviderHttp.ReadBytesAsync(response, ct, ResponseLimit);
            return JsonNode.Parse(bytes, documentOptions: StrictJson) ?? throw InvalidStrava();
        }
        catch (Exception ex) when (ex is JsonException or IOException or HttpRequestException or AppError)
        {
            ct.ThrowIfCancellationRequested();
            throw InvalidStrava();
        }
    }

    private async Task<Grant> ExchangeAsync(Connection source, string type, string field, string value, CancellationToken ct)
    {
        var client = OAuth(source);
        using var request = new HttpRequestMessage(HttpMethod.Post, StravaOrigin + "/oauth/token")
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["client_id"] = client.Id,
                ["client_secret"] = client.Secret,
                ["grant_type"] = type,
                [field] = value
            })
        };
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        JsonNode payload;
        try
        {
            using var response = await app.SendAsync(request, timeout.Token);
            if (response.StatusCode == HttpStatusCode.BadRequest) throw Reauthorize();
            payload = await ReadStravaAsync(response, timeout.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "Strava authorization timed out");
        }
        if (payload is not JsonObject token ||
            StringValue(token["access_token"]) is not { Length: > 0 and <= 16384 } access ||
            StringValue(token["refresh_token"]) is not { Length: > 0 and <= 16384 } refresh ||
            token["expires_at"] is not JsonValue expiry || !expiry.TryGetValue<long>(out var expiresAt) ||
            expiresAt <= app.Now.ToUnixTimeSeconds()) throw InvalidStrava();
        var athlete = token["athlete"] is JsonObject info ? NumericId(info["id"]) : null;
        if (token.ContainsKey("athlete") && athlete == null) throw InvalidStrava();
        return new(access, refresh, expiresAt, athlete);
    }

    private async Task<string> AccessTokenAsync(Connection source, CancellationToken ct)
    {
        OAuth(source);
        var credentials = source.Credentials.Copy();
        var refreshUntil = credentials.Long("refreshUntil");
        credentials.Remove("refreshUntil");
        if (credentials.Text("accessToken") is { Length: > 0 } current &&
            credentials.Long("expiresAt") > app.Now.AddMinutes(1).ToUnixTimeSeconds()) return current;
        if (credentials.Text("refreshToken") is not { Length: > 0 } refresh) throw Reauthorize();
        if (refreshUntil > app.Now.ToUnixTimeMilliseconds())
            throw new AppError(503, "refresh_pending", "Strava authorization is being refreshed", 5);

        // Refresh can invalidate the old grant. Only the worker that claimed this revision may rotate it.
        await app.Connections.UpdateAsync(source, credentials.With(new
        {
            refreshUntil = app.Now.AddSeconds(35).ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture)
        }), ct: ct);
        Grant grant;
        try
        {
            grant = await ExchangeAsync(source, "refresh_token", "refresh_token", refresh, ct);
            if (grant.Athlete != null && grant.Athlete != source.Config.Str("accountId")) throw Reauthorize();
        }
        catch
        {
            await app.Connections.UpdateAsync(source, credentials);
            throw;
        }
        await app.Connections.UpdateAsync(source, credentials.With(Credentials(grant)));
        return grant.AccessToken;
    }

    private async Task<JsonNode> StravaGetAsync(Connection source, string path, CancellationToken ct)
    {
        try
        {
            CheckSource(source);
            var token = await AccessTokenAsync(source, ct);
            if (!Regex.IsMatch(token, @"\A[!-~]+\z")) throw InvalidStrava();
            using var request = new HttpRequestMessage(HttpMethod.Get, StravaOrigin + "/api/v3" + path);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var response = await app.SendAsync(request, ct);
            return await ReadStravaAsync(response, ct);
        }
        catch (AppError error) when (error.Code == "authorization_required")
        {
            await app.Connections.StatusAsync(source, "authorization");
            throw;
        }
    }

    private async Task TestStravaAsync(Connection source, CancellationToken ct)
    {
        CheckSource(source);
        if (source.Config.Str("auth") == "export") return;
        if (await StravaGetAsync(source, "/athlete", ct) is not JsonObject athlete ||
            NumericId(athlete["id"]) is not string id) throw InvalidStrava();
        if (id != source.Config.Str("accountId")) throw Reauthorize();
    }

    private async Task DisconnectStravaAsync(Connection source, CancellationToken ct)
    {
        if (source.Config.Str("auth") != "oauth" || source.Credentials.Str("refreshToken").Length == 0 ||
            !app.Config.AllowStravaApi) return;
        try
        {
            var token = await AccessTokenAsync(source, ct);
            using var request = new HttpRequestMessage(HttpMethod.Post, StravaOrigin + "/oauth/deauthorize")
            {
                Content = new FormUrlEncodedContent(new Dictionary<string, string> { ["access_token"] = token })
            };
            using var response = await app.SendAsync(request, ct);
            if (!response.IsSuccessStatusCode) await ReadStravaAsync(response, ct);
        }
        catch (AppError error) when (error.Code == "authorization_required")
        {
            // A previously revoked grant can still be removed locally.
            await app.Connections.StatusAsync(source, "authorization");
        }
    }

    private static JsonObject StravaActivity(JsonNode? value, string accountId, string? expected = null)
    {
        if (value is not JsonObject item || NumericId(item["id"]) is not string id ||
            expected != null && (id != expected || !item.ContainsKey("athlete")) ||
            item.ContainsKey("athlete") && (item["athlete"] is not JsonObject athlete || NumericId(athlete["id"]) != accountId))
            throw InvalidStrava();
        foreach (var key in new[] { "type", "sport_type" })
            if (item.ContainsKey(key) && StringValue(item[key])?.Trim() is not { Length: > 0 and <= 120 }) throw InvalidStrava();
        foreach (var key in new[] { "distance", "moving_time", "elapsed_time", "total_elevation_gain" })
            if (item[key] is { } metric && metric.GetValueKind() != JsonValueKind.Number) throw InvalidStrava();
        var activity = J.Object(new
        {
            stravaId = id,
            title = item["name"],
            type = item["sport_type"] ?? item["type"],
            start = item["start_date"],
            description = item["description"] ?? ""
        });
        if (item.ContainsKey("trainer")) activity["trainer"] = item["trainer"]?.DeepClone();
        if (item["distance"] is { } distance) activity["distance"] = distance.DeepClone();
        if ((item["moving_time"] ?? item["elapsed_time"]) is { } duration) activity["duration"] = duration.DeepClone();
        if (item["total_elevation_gain"] is { } elevation) activity["elevation"] = elevation.DeepClone();
        try { return Schema.Parse("activity", activity); }
        catch (AppError) { throw InvalidStrava(); }
    }

    private async Task<JsonObject> StravaDetailAsync(Connection source, string id, CancellationToken ct)
    {
        if (NumericId(id) == null) throw Invalid("Invalid Strava activity ID");
        var value = await StravaGetAsync(source, $"/activities/{id}?include_all_efforts=false", ct);
        return StravaActivity(value, source.Config.Str("accountId"), id);
    }

    private async Task<List<JsonObject>> StravaPageAsync(Connection source, int page, int limit, Bounds bounds, CancellationToken ct)
    {
        var path = $"/athlete/activities?page={page}&per_page={limit}";
        if (bounds.After is { } after) path += $"&after={after.ToUnixTimeSeconds() - 1}";
        if (bounds.Before is { } before) path += $"&before={(long)Math.Ceiling(before.ToUnixTimeMilliseconds() / 1000d)}";
        if (await StravaGetAsync(source, path, ct) is not JsonArray items || items.Count > limit) throw InvalidStrava();
        return items.Select(item => StravaActivity(item, source.Config.Str("accountId"))).ToList();
    }
}
