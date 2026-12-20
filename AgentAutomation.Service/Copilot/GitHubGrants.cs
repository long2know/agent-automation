using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed class GitHubGrants(App app)
{
    private const string DeviceUrl = "https://github.com/login/device";
    private const string TokenUrl = "https://github.com/login/oauth/access_token";
    private const int TimeoutSeconds = 12;
    private const int LeaseSeconds = TimeoutSeconds + 5;
    private const int RefreshMarginMs = 60_000;

    private long Now => app.Now.ToUnixTimeMilliseconds();
    private static AppError Reconnect() => Authorization("Connect GitHub Copilot again using device authorization");
    private static string Number(long n) => n.ToString(CultureInfo.InvariantCulture);
    private static string Field(JsonObject obj, string key) =>
        obj[key] is JsonValue v && v.TryGetValue<string>(out var value) ? value : "";
    private static long Time(JsonObject obj, string key) =>
        long.TryParse(Field(obj, key), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : 0;
    private static int Seconds(JsonObject obj, string key, int max) =>
        obj[key] is JsonValue v && v.TryGetValue<int>(out var n) && n > 0 && n <= max ? n : 0;
    private static int Delay(long milliseconds) => (int)Math.Clamp(Math.Ceiling(milliseconds / 1000d), 1, int.MaxValue);
    private static bool IsAccessToken(string value) =>
        value.Length <= 4096 && Regex.IsMatch(value, @"\Aghu_[a-zA-Z0-9_.~+/-]+=*\z");
    private static bool IsRefreshToken(string value) =>
        value.Length <= 4096 && Regex.IsMatch(value, @"\Aghr_[a-zA-Z0-9_.~+/-]+=*\z");

    private string ClientId(Connection connection)
    {
        if (connection.Kind != "copilot" || connection.Visibility != "private" || connection.Managed) throw Forbidden();
        return app.Config.GitHubClientId is { } id && Regex.IsMatch(id, @"\A[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\z")
            ? id : throw Invalid("GitHub App device authorization is not configured");
    }

    private static async Task<T> TimedAsync<T>(Func<CancellationToken, Task<T>> action, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(TimeoutSeconds));
        try { return await action(deadline.Token); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "GitHub authorization timed out");
        }
    }

    internal async Task<JsonObject> DeviceAsync(HttpContext context, string id, bool poll, CancellationToken ct)
    {
        var owner = context.OwnerId();
        var connection = await app.Connections.GetAsync(owner, Api.Id(id), "copilot", ct);
        if (connection.OwnerId != owner) throw Forbidden();
        var clientId = ClientId(connection);
        return await TimedAsync(token => poll
            ? PollAsync(connection, clientId, token)
            : StartAsync(connection, clientId, token), ct);
    }

    private static HttpRequestMessage GitHubRequest(HttpMethod method, string url, AuthenticationHeaderValue authorization)
    {
        var request = new HttpRequestMessage(method, url);
        request.Headers.Authorization = authorization;
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.UserAgent.ParseAdd("Agent-Automation");
        request.Headers.Add("X-GitHub-Api-Version", "2026-03-10");
        return request;
    }

    private void Check(HttpResponseMessage response)
    {
        if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
        {
            var exhausted = response.Headers.TryGetValues("X-RateLimit-Remaining", out var remaining) && remaining.Contains("0");
            var wait = response.Headers.RetryAfter?.Delta ?? response.Headers.RetryAfter?.Date - app.Now;
            var seconds = wait?.TotalSeconds ?? 0;
            if (exhausted && response.Headers.TryGetValues("X-RateLimit-Reset", out var reset) && long.TryParse(reset.FirstOrDefault(), out var epoch))
                seconds = Math.Max(seconds, epoch - Now / 1000d);
            if (exhausted || seconds > 0)
                throw new AppError(429, "rate_limited", "GitHub rate limit reached",
                    seconds > 0 ? (int)Math.Min(int.MaxValue, Math.Ceiling(seconds)) : null);
        }
        ProviderHttp.Check(response);
    }

    private async Task<JsonObject> ExchangeAsync(string url, Dictionary<string, string> fields, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = new FormUrlEncodedContent(fields) };
        request.Headers.Accept.ParseAdd("application/json");
        using var response = await app.SendAsync(request, ct, TimeoutSeconds);
        // GitHub reports OAuth protocol errors with HTTP 200, 400 or 401.
        if (response.StatusCode is not (HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized)) Check(response);
        var doc = await ProviderHttp.ReadJsonAsync(response, ct, 64 * 1024);
        if (!doc.ContainsKey("error")) Check(response);
        else if (Field(doc, "error") is "incorrect_client_credentials" or "device_flow_disabled" or "unsupported_grant_type")
            throw Invalid("Check the GitHub App client ID and enable Device Flow");
        else if (Field(doc, "error").Length == 0 || doc.ContainsKey("interval") && Seconds(doc, "interval", 1800) == 0)
            throw BadResponse();
        return doc;
    }

    private async Task<JsonObject> StartAsync(Connection connection, string clientId, CancellationToken ct)
    {
        var previous = connection.Credentials;
        if (previous.Text("clientId") == clientId && previous.Text("accessToken") != null &&
            Time(previous, "refreshExpiresAt") > Now && connection.Status != "authorization")
            throw Conflict("Disconnect the current GitHub account before starting device authorization");
        var started = Now;
        var doc = await ExchangeAsync($"{DeviceUrl}/code", new() { ["client_id"] = clientId, ["scope"] = "offline_access" }, ct);
        var userCode = Field(doc, "user_code");
        var deviceCode = Field(doc, "device_code");
        var interval = doc.ContainsKey("interval") ? Seconds(doc, "interval", 900) : 5;
        var expires = Seconds(doc, "expires_in", 900);
        if (doc.ContainsKey("error") || Field(doc, "verification_uri") != DeviceUrl ||
            !Regex.IsMatch(userCode, @"\A[A-Z0-9]{4}-[A-Z0-9]{4}\z") ||
            !Regex.IsMatch(deviceCode, @"\A[a-zA-Z0-9]{40}\z") || interval == 0 || expires == 0)
            throw BadResponse();
        var expiresAt = started + expires * 1000L;
        if (expiresAt <= Now) throw Reconnect();
        await app.Connections.UpdateAsync(connection, J.Object(new
        {
            clientId,
            deviceCode,
            expiresAt = Number(expiresAt),
            interval = Number(interval),
            pollAfter = Number(Now + interval * 1000L)
        }), ct: ct);
        await app.Connections.StatusAsync(connection, "authorization", ct);
        return J.Object(new { verificationUri = DeviceUrl, userCode, interval, expiresAt = DateTimeOffset.FromUnixTimeMilliseconds(expiresAt).Iso() });
    }

    private JsonObject ParseGrant(string clientId, JsonObject doc, long started)
    {
        var accessToken = Field(doc, "access_token");
        var refreshToken = Field(doc, "refresh_token");
        var expires = Seconds(doc, "expires_in", 86_400);
        var refreshExpires = Seconds(doc, "refresh_token_expires_in", 31_536_000);
        if (!string.Equals(Field(doc, "token_type"), "bearer", StringComparison.OrdinalIgnoreCase) ||
            !IsAccessToken(accessToken) || !IsRefreshToken(refreshToken) || expires == 0 || refreshExpires == 0)
            throw Authorization("Use a GitHub App with expiring user access tokens enabled");
        var expiresAt = started + expires * 1000L;
        if (expiresAt <= Now) throw Reconnect();
        return J.Object(new
        {
            clientId,
            accessToken,
            refreshToken,
            expiresAt = Number(expiresAt),
            refreshExpiresAt = Number(started + refreshExpires * 1000L)
        });
    }

    private async Task ExpireAsync(Connection connection, CancellationToken ct)
    {
        await app.Connections.UpdateAsync(connection, new JsonObject(), ct: ct);
        await app.Connections.StatusAsync(connection, "authorization", ct);
        throw Reconnect();
    }

    private async Task<JsonObject> ReservedExchangeAsync(Connection connection, int interval,
        Dictionary<string, string> fields, CancellationToken ct)
    {
        // CAS the lease before sending a single-use code. Do not keep a DB transaction open during I/O.
        var state = connection.Credentials.Copy();
        var key = interval > 0 ? "pollAfter" : "refreshAfter";
        var until = Now + (LeaseSeconds + interval) * 1000L;
        state[key] = Number(until);
        await app.Connections.UpdateAsync(connection, state, ct: ct);
        try { return await ExchangeAsync(TokenUrl, fields, ct); }
        catch (AppError error) when (error.RetryAfter is > 0)
        {
            var retry = Now + error.RetryAfter.Value * 1000L;
            if (retry > until)
            {
                var extended = state.Copy();
                extended[key] = Number(retry);
                await app.Connections.UpdateAsync(connection, extended, ct: ct);
            }
            throw;
        }
    }

    private async Task<JsonObject> PollAsync(Connection connection, string clientId, CancellationToken ct)
    {
        var state = connection.Credentials;
        var started = Now;
        if (state.Text("clientId") != clientId || state.Text("deviceCode") is not { Length: 40 } device) throw Reconnect();
        var expires = Time(state, "expiresAt");
        if (expires <= started) await ExpireAsync(connection, ct);
        var delay = Time(state, "pollAfter") - started;
        if (delay > 0) return J.Object(new { status = "pending", interval = Delay(delay) });
        var seconds = Time(state, "interval");
        if (seconds is < 1 or > 1800) throw Reconnect();
        var interval = (int)seconds;
        var doc = await ReservedExchangeAsync(connection, interval, new()
        {
            ["grant_type"] = "urn:ietf:params:oauth:grant-type:device_code",
            ["client_id"] = clientId,
            ["device_code"] = device
        }, ct);
        if (expires <= Now) await ExpireAsync(connection, ct);
        if (doc.Text("error") is { } error)
        {
            if (error is "expired_token" or "token_expired" or "access_denied" or "incorrect_device_code")
                await ExpireAsync(connection, ct);
            if (error == "slow_down") interval = Math.Min(1800, Math.Max(interval + 5, Seconds(doc, "interval", 1800)));
            else if (error != "authorization_pending") throw BadResponse();
            await app.Connections.UpdateAsync(connection, state.With(new
            {
                interval = Number(interval),
                pollAfter = Number(Now + interval * 1000L)
            }), ct: ct);
            return J.Object(new { status = "pending", interval });
        }
        var grant = ParseGrant(clientId, doc, started);
        using var request = GitHubRequest(HttpMethod.Get, "https://api.github.com/user", new("Bearer", grant.Str("accessToken")));
        using var account = await app.SendAsync(request, ct, TimeoutSeconds);
        Check(account);
        if (account.StatusCode != HttpStatusCode.OK) throw BadResponse();
        if (expires <= Now || Time(grant, "expiresAt") <= Now) await ExpireAsync(connection, ct);
        // The single-use authorization is consumed. Complete local persistence if the browser closes.
        await app.Connections.UpdateAsync(connection, grant);
        await app.Connections.StatusAsync(connection, "connected");
        await app.Db.AuditAsync(connection.OwnerId, "copilot.authorized", connection.Id);
        return J.Object(new { status = "authorized" });
    }

    private AppError RefreshPending(JsonObject state) => new(503, "refresh_pending", "GitHub authorization is refreshing",
        Time(state, "refreshAfter") > Now ? Delay(Time(state, "refreshAfter") - Now) : 5);

    private async Task<Connection> SameGrantAsync(Connection expected, CancellationToken ct)
    {
        var current = await app.Connections.GetAsync(expected.OwnerId, expected.Id, "copilot", ct);
        if (current.AccessRevision != expected.AccessRevision || current.Id != expected.Id || current.OwnerId != expected.OwnerId ||
            current.Kind != "copilot" || current.Managed || current.Visibility != "private" ||
            current.Credentials.Text("clientId") != expected.Credentials.Text("clientId") ||
            current.Status is "authorization" or "disconnecting" or "disconnected" ||
            !IsAccessToken(current.Credentials.Str("accessToken")))
            throw Conflict("Copilot authorization changed; reload before continuing");
        return current;
    }

    internal async Task VerifyCurrentAsync(Connection connection, string boundToken, CancellationToken ct)
    {
        var current = await SameGrantAsync(connection, ct);
        if (current.Revision != connection.Revision || current.Credentials.Text("accessToken") != boundToken ||
            Time(current.Credentials, "expiresAt") <= Now)
            throw RefreshPending(current.Credentials);
    }

    private async Task<string> RefreshAsync(Connection connection, string clientId, CancellationToken ct)
    {
        var state = connection.Credentials;
        var started = Now;
        var refreshToken = state.Str("refreshToken");
        if (Time(state, "refreshExpiresAt") <= started || !IsRefreshToken(refreshToken)) await ExpireAsync(connection, ct);
        if (Time(state, "refreshAfter") > started) throw RefreshPending(state);
        var doc = await ReservedExchangeAsync(connection, 0, new()
        {
            ["client_id"] = clientId,
            ["grant_type"] = "refresh_token",
            ["refresh_token"] = refreshToken
        }, ct);
        if (doc.Text("error") is "bad_refresh_token" or "invalid_grant" or "expired_token" or "token_expired" or "access_denied")
            await ExpireAsync(connection, ct);
        if (doc.ContainsKey("error")) throw BadResponse();
        var rotated = ParseGrant(clientId, doc, started);
        // GitHub already consumed the old refresh token; finish the CAS even if the caller left.
        await app.Connections.UpdateAsync(connection, rotated, ct: CancellationToken.None);
        return rotated.Str("accessToken");
    }

    internal async Task<string> TokenAsync(Connection connection, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var clientId = ClientId(connection);
        var state = connection.Credentials;
        if (state.Text("clientId") != clientId || !IsAccessToken(state.Str("accessToken"))) throw Reconnect();
        if (Time(state, "expiresAt") > Now + RefreshMarginMs) return state.Str("accessToken");
        try { return await TimedAsync(token => RefreshAsync(connection, clientId, token), ct); }
        catch (AppError error) when (error.Code == "conflict")
        {
            // A concurrent rotation changes only revision. Never adopt a user-replaced authorization.
            var current = await SameGrantAsync(connection, ct);
            connection.Revision = current.Revision;
            connection.Credentials = current.Credentials;
            if (Time(current.Credentials, "expiresAt") > Now + RefreshMarginMs) return current.Credentials.Str("accessToken");
            throw RefreshPending(current.Credentials);
        }
    }

    internal async Task DisconnectAsync(Connection connection, CancellationToken ct)
    {
        // Local teardown is owned by Connections, including when remote revocation isn't configured.
        var state = connection.Credentials;
        if (app.Config.GitHubClientSecret is not { Length: > 0 } secret || app.Config.GitHubClientId is not { } id ||
            state.Text("clientId") != id || !state.ContainsKey("accessToken") ||
            Time(state, "expiresAt") <= Now && Time(state, "refreshExpiresAt") <= Now) return;
        await TimedAsync(async token =>
        {
            var accessToken = await TokenAsync(connection, token);
            var basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{id}:{secret}"));
            using var request = GitHubRequest(HttpMethod.Delete,
                $"https://api.github.com/applications/{Uri.EscapeDataString(id)}/token", new("Basic", basic));
            request.Content = JsonContent.Create(new { access_token = accessToken });
            using var response = await app.SendAsync(request, token, TimeoutSeconds);
            if (response.StatusCode != HttpStatusCode.NotFound) Check(response);
            return true;
        }, ct);
    }
}
