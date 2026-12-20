using System.Globalization;
using System.Net;
using System.Net.Http.Headers;

namespace AgentAutomation.Tests;

public sealed class CopilotGrantsTests
{
    private const string Client = "Iv1.test";
    private const string DeviceUrl = "https://github.com/login/device";
    private static readonly string Device = new('f', 40);
    private static readonly AppSettings Config = TestApp.Settings() with { GitHubClientId = Client, GitHubClientSecret = "synthetic-secret" };

    private sealed class Clock : TimeProvider
    {
        private DateTimeOffset time = new(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => time;
        public void Advance(int seconds) => time = time.AddSeconds(seconds);
        public string After(int seconds) => time.AddSeconds(seconds).ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture);
    }

    private sealed record Sent(HttpMethod Method, string? Url, string? Authorization, string? Body);
    private sealed class GitHub(params HttpResponseMessage[] responses) : HttpMessageHandler
    {
        private readonly Queue<HttpResponseMessage> replies = new(responses);
        public List<Sent> Requests { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content == null ? null : await request.Content.ReadAsStringAsync(ct);
            Requests.Add(new(request.Method, request.RequestUri?.AbsoluteUri, request.Headers.Authorization?.ToString(), body));
            return replies.Dequeue();
        }
    }

    private static HttpResponseMessage Json(object data, int status = 200) => new((HttpStatusCode)status)
    {
        Content = new StringContent(J.Object(data).ToJsonString())
    };

    private static HttpResponseMessage Challenge(string url = DeviceUrl) => Json(new
    {
        verification_uri = url,
        device_code = Device,
        user_code = "ABCD-1234",
        expires_in = 900,
        interval = 5
    });

    private static HttpResponseMessage Approved(string access = "ghu_synthetic", string refresh = "ghr_synthetic") => Json(new
    {
        token_type = "bearer",
        access_token = access,
        refresh_token = refresh,
        expires_in = 28_800,
        refresh_token_expires_in = 15_897_600
    });

    private static async Task<JsonObject> Post(TestApp test, string path, int status = 200, string uid = "alice", JsonObject? body = null)
    {
        using var response = await test.SendAsync(HttpMethod.Post, $"/api/connections{path}", body, uid);
        Assert.Equal(status, (int)response.StatusCode);
        var content = await response.Content.ReadAsStringAsync();
        foreach (var secret in new[] { "ghu_", "ghr_", "gho_", "synthetic-secret", "private-login", Device })
            Assert.DoesNotContain(secret, content);
        return Assert.IsType<JsonObject>(JsonNode.Parse(content));
    }

    private static Task<JsonObject> Create(TestApp test) =>
        Post(test, "", 201, body: J.Object(new { kind = "copilot", name = "Private", config = new { } }));

    [Fact]
    public async Task PrivateDeviceFlowHonorsSlowDownRotatesAndRevokesOnlyTheBoundToken()
    {
        var clock = new Clock();
        var github = new GitHub(Challenge(), Json(new { error = "slow_down", interval = 12 }),
            Json(new { error = "authorization_pending" }, 400), Approved(), Json(new { login = "private-login" }),
            Approved("ghu_rotated", "ghr_rotated"), new(HttpStatusCode.NoContent));
        await using var test = await TestApp.CreateAsync(Config, github, clock);
        var saved = await Create(test);
        var id = saved.Str("id");
        var owner = saved.Str("ownerId");
        var path = $"/{id}";
        var store = test.App.Connections;
        await Post(test, path + "/device", 404, "admin");
        await Post(test, path + "/poll", 404, "bob");
        var device = await Post(test, path + "/device");
        Assert.True(JsonNode.DeepEquals(device, J.Object(new
        {
            verificationUri = DeviceUrl,
            userCode = "ABCD-1234",
            interval = 5,
            expiresAt = "2026-12-01T00:15:00.000Z"
        })));
        Assert.Equal(5, (await Post(test, path + "/poll")).Int("interval"));
        Assert.Equal(new Sent(HttpMethod.Post, DeviceUrl + "/code", null, "client_id=Iv1.test&scope=offline_access"),
            Assert.Single(github.Requests));
        clock.Advance(5);
        Assert.Equal(12, (await Post(test, path + "/poll")).Int("interval"));
        Assert.Equal("https://github.com/login/oauth/access_token", github.Requests[1].Url);
        Assert.Contains("device_code=" + Device, github.Requests[1].Body);
        clock.Advance(11);
        Assert.Equal(1, (await Post(test, path + "/poll")).Int("interval"));
        Assert.Equal(2, github.Requests.Count);
        clock.Advance(1);
        Assert.Equal(12, (await Post(test, path + "/poll")).Int("interval"));
        clock.Advance(12);
        Assert.Equal("authorized", (await Post(test, path + "/poll")).Str("status"));
        Assert.Equal(new Sent(HttpMethod.Get, "https://api.github.com/user", "Bearer ghu_synthetic", null), github.Requests[4]);
        await Post(test, path + "/device", 409);
        var connection = await store.GetAsync(owner, id);
        Assert.Equal("connected", connection.Status);
        Assert.False(connection.Credentials.ContainsKey("deviceCode"));
        var receipt = await test.App.Db.OneAsync("SELECT details FROM audit_events WHERE owner_id=$1 AND resource_id=$2 AND action='copilot.authorized'", [owner, id]);
        Assert.NotNull(receipt);
        var encrypted = await test.App.Db.OneAsync("SELECT ciphertext FROM credentials WHERE connection_id=$1", [id]);
        Assert.DoesNotContain("ghu_", encrypted.Str("ciphertext"));
        var grants = new GitHubGrants(test.App);
        var stale = await store.GetAsync(owner, id);
        clock.Advance(28_760);
        Assert.Equal("ghu_rotated", await grants.TokenAsync(connection, default));
        var retired = await Assert.ThrowsAsync<AppError>(() => grants.VerifyCurrentAsync(stale, "ghu_synthetic", default));
        Assert.Equal("refresh_pending", retired.Code);
        Assert.Equal("ghu_rotated", await grants.TokenAsync(stale, default));
        await grants.VerifyCurrentAsync(stale, "ghu_rotated", default);
        Assert.Equal("ghr_rotated", stale.Credentials.Str("refreshToken"));
        Assert.Equal(connection.Revision, stale.Revision);
        Assert.Equal("client_id=Iv1.test&grant_type=refresh_token&refresh_token=ghr_synthetic", github.Requests[5].Body);
        Assert.Equal("disconnected", (await Post(test, path + "/disconnect")).Str("status"));
        Assert.Equal(7, github.Requests.Count);
        var revoke = github.Requests[^1];
        Assert.Equal(HttpMethod.Delete, revoke.Method);
        Assert.Equal("https://api.github.com/applications/Iv1.test/token", revoke.Url);
        Assert.StartsWith("Basic ", revoke.Authorization);
        Assert.Equal("ghu_rotated", JsonNode.Parse(Assert.IsType<string>(revoke.Body)).Str("access_token"));
        Assert.Null(await test.App.Db.OneAsync("SELECT ciphertext FROM credentials WHERE connection_id=$1", [id]));
    }

    [Fact]
    public async Task WithoutAnAppSecretDisconnectErasesLocalCredentialsWithoutAnOutboundRequest()
    {
        var clock = new Clock();
        var github = new GitHub();
        await using var test = await TestApp.CreateAsync(Config with { GitHubClientSecret = null }, github, clock);
        var saved = await Create(test);
        var connection = await test.App.Connections.GetAsync(saved.Str("ownerId"), saved.Str("id"));
        await test.App.Connections.UpdateAsync(connection, J.Object(new
        {
            clientId = Client,
            accessToken = "ghu_synthetic",
            expiresAt = clock.After(900)
        }));
        Assert.Equal("disconnected", (await Post(test, $"/{connection.Id}/disconnect")).Str("status"));
        Assert.Empty(github.Requests);
        Assert.Null(await test.App.Db.OneAsync("SELECT ciphertext FROM credentials WHERE connection_id=$1", [connection.Id]));
    }

    [Fact]
    public async Task ChallengesCannotRedirectOrConnectWithExpiredOrNonAppCredentials()
    {
        var clock = new Clock();
        var github = new GitHub(Challenge("https://elsewhere.invalid"), Challenge(), Challenge(), Approved("gho_wrong"));
        await using var test = await TestApp.CreateAsync(Config, github, clock);
        var saved = await Create(test);
        var id = saved.Str("id");
        await Post(test, $"/{id}/device", 502);
        await Post(test, $"/{id}/device");
        clock.Advance(901);
        var expired = await Post(test, $"/{id}/poll", 403);
        Assert.Equal("authorization_required", expired.Obj("error").Str("code"));
        Assert.Empty((await test.App.Connections.GetAsync(saved.Str("ownerId"), id)).Credentials);
        await Post(test, $"/{id}/device");
        clock.Advance(5);
        await Post(test, $"/{id}/poll", 403);
        var connection = await test.App.Connections.GetAsync(saved.Str("ownerId"), id);
        Assert.Equal("authorization", connection.Status);
        Assert.False(connection.Credentials.ContainsKey("accessToken"));
        Assert.Equal(4, github.Requests.Count);
    }

    [Fact]
    public async Task RateLimitReservationOutlivesThePollRequest()
    {
        var clock = new Clock();
        var limited = new HttpResponseMessage(HttpStatusCode.Forbidden);
        limited.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromMinutes(1));
        var github = new GitHub(Challenge(), limited);
        await using var test = await TestApp.CreateAsync(Config, github, clock);
        var id = (await Create(test)).Str("id");
        await Post(test, $"/{id}/device");
        clock.Advance(5);
        await Post(test, $"/{id}/poll", 429);
        clock.Advance(30);
        var pending = await Post(test, $"/{id}/poll");
        Assert.Equal("pending", pending.Str("status"));
        Assert.Equal(30, pending.Int("interval"));
        Assert.Equal(2, github.Requests.Count);
    }

    [Fact]
    public async Task StaleWorkersCannotConsumeReservedCodesOrAdoptAReplacedGrant()
    {
        var clock = new Clock();
        var github = new GitHub(Json(new { error = "bad_refresh_token" }));
        await using var test = await TestApp.CreateAsync(Config, github, clock);
        var saved = await Create(test);
        var store = test.App.Connections;
        var owner = saved.Str("ownerId");
        var id = saved.Str("id");
        var current = await store.GetAsync(owner, id);
        var original = J.Object(new
        {
            clientId = Client,
            accessToken = "ghu_old",
            refreshToken = "ghr_old",
            expiresAt = "0",
            refreshExpiresAt = clock.After(120)
        });
        await store.UpdateAsync(current, original);
        await store.StatusAsync(current, "connected");
        var stale = await store.GetAsync(owner, id);
        await store.UpdateAsync(current, original.With(new { refreshAfter = clock.After(7) }));
        var grants = new GitHubGrants(test.App);
        var pending = await Assert.ThrowsAsync<AppError>(() => grants.TokenAsync(stale, default));
        Assert.Equal("refresh_pending", pending.Code);
        Assert.Equal(7, pending.RetryAfter);
        Assert.True(pending.Retryable);
        await store.UpdateAsync(current, new JsonObject());
        await store.UpdateAsync(current, original.With(new { accessToken = "ghu_new", expiresAt = clock.After(90) }));
        clock.Advance(8);
        var conflict = await Assert.ThrowsAsync<AppError>(() => grants.TokenAsync(stale, default));
        Assert.Equal("conflict", conflict.Code);
        Assert.Equal("ghu_old", stale.Credentials.Str("accessToken"));
        Assert.Empty(github.Requests);

        clock.Advance(30);
        var revoked = await Assert.ThrowsAsync<AppError>(() => grants.TokenAsync(current, default));
        Assert.Equal("authorization_required", revoked.Code);
        Assert.Equal("authorization", (await store.GetAsync(owner, id)).Status);
        Assert.Empty(current.Credentials);
        await Assert.ThrowsAsync<AppError>(() => grants.TokenAsync(current, default));
        Assert.Single(github.Requests);
    }
}
