using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using Microsoft.Extensions.Configuration;

namespace AgentAutomation.Tests;

public sealed class HostingTests
{
    [Theory]
    [InlineData(false, 504)]
    [InlineData(true, 409)]
    public async Task ProviderDeadlinePreservesUsageWithoutTurningCallerCancellationIntoARetry(bool caller, int status)
    {
        var usage = J.Object(new { inputTokens = 64, outputTokens = 12 });
        using var cancel = new CancellationTokenSource();
        if (caller) cancel.Cancel();
        var error = await Assert.ThrowsAsync<ModelFailure>(() => Providers.Deadline<int>(async ct =>
        {
            try { await Task.Delay(Timeout.InfiniteTimeSpan, ct); }
            catch (OperationCanceledException) { throw new ModelFailure(new AppError(409, "cancelled", "Cancelled"), usage); }
            return 0;
        }, caller ? 30 : 0, cancel.Token));
        Assert.Equal(status, error.Status);
        Assert.Equal(!caller, error.Retryable);
        Assert.Equal(12, error.Usage.Int("outputTokens"));
    }

    private static AppSettings Load(params (string Name, string Value)[] overrides)
    {
        var values = new Dictionary<string, string?>
        {
            ["AgentAutomation:EncryptionKey"] = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)),
            ["BASE_URL"] = "/agent-automation",
            ["AgentAutomation:Azure:Credit:MonthlyUsd"] = "150"
        };
        foreach (var (name, value) in overrides) values[name] = value;
        return new Configuration(new ConfigurationBuilder().AddInMemoryCollection(values).Build()).Load();
    }

    [Fact]
    public async Task StravaWebsiteTimeoutOverridesReachTheServerAndPortal()
    {
        var settings = Load(("STRAVA_BROWSER_LAUNCH_TIMEOUT_SECONDS", "55"),
            ("AgentAutomation:Strava:WebNavigationTimeoutSeconds", "80"),
            ("STRAVA_WEB_TEST_TIMEOUT_SECONDS", "220"));
        Assert.Equal(55, settings.StravaBrowserLaunchTimeoutSeconds);
        Assert.Equal(80, settings.StravaWebNavigationTimeoutSeconds);
        await using var fixture = await TestApp.CreateAsync(settings with { SqlitePath = ":memory:" });
        using var session = await fixture.SendAsync(HttpMethod.Get, "/agent-automation/api/session");
        session.EnsureSuccessStatusCode();
        var payload = await session.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal(220, payload.Int("stravaWebTestTimeoutSeconds"));
        Assert.Throws<InvalidOperationException>(() =>
            Load(("STRAVA_WEB_TEST_TIMEOUT_SECONDS", "601")));
    }

    [Fact]
    public void RenamingTheEncryptionKeyKeepsExistingCredentialsReadable()
    {
        var key = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        var legacy = Load(("AgentAutomation:EncryptionKey", ""), ("AgentAutomation:Copilot:EncryptionKey", key));
        var saved = new Vault(legacy.Keys).Seal("connection:example", new JsonObject { ["token"] = "synthetic" });
        var current = Load(("AgentAutomation:EncryptionKey", key));
        Assert.Equal("synthetic", new Vault(current.Keys).Open("connection:example", saved).Str("token"));
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:Copilot:EncryptionKey", key)));
    }

    [Fact]
    public void KeyValidationRejectsWrongSizesAndReuseAcrossEncodings()
    {
        var bytes = RandomNumberGenerator.GetBytes(32);
        var hex = Convert.ToHexString(bytes);
        var base64 = Convert.ToBase64String(bytes);
        foreach (var invalid in new[] { hex[..^2], hex + "00", new string('z', 64), base64[..^1], $"{hex},{base64}" })
        {
            var error = Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:EncryptionKey", invalid)));
            Assert.DoesNotContain(invalid, error.Message);
        }
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:EncryptionKey", base64),
            ("AgentAutomation:Auth:ProxySecret", hex)));
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:EncryptionKey", hex),
            ("AgentAutomation:Auth:ProxySecret", base64)));
    }

    [Fact]
    public void AnEmptyComposeSettingDoesNotEraseAnExplicitLegacyOriginRestriction()
    {
        var settings = Load(("AgentAutomation:AllowedOrigins", ""), ("ALLOWED_ORIGINS", "https://fitness.example.test/"));
        Assert.Equal("https://fitness.example.test", Assert.Single(settings.AllowedOrigins));
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:AllowedOrigins", " , ")));
    }

    [Fact]
    public void DeploymentNamesSelectBothRolesWithoutDuplicateSettingsOrARequiredOrigin()
    {
        var settings = Load(("AgentAutomation:Azure:ResourceName", "example"),
            ("AgentAutomation:Azure:ApiKey", "synthetic"),
            ("AgentAutomation:Azure:Deployment", "primary,small"),
            ("AgentAutomation:Azure:DefaultModels", "chat:primary,memory:small"),
            ("AgentAutomation:Ollama:Endpoint", "http://ollama:11434"));
        Assert.Equal("/agent-automation", settings.BasePath);
        Assert.Null(settings.PublicOrigin);
        Assert.Null(settings.AzureCredit);
        Assert.Equal("primary", settings.Azure?.Config.Str("defaultModel"));
        Assert.Equal("small", settings.Azure?.Config.Str("memoryModel"));
        Assert.Equal(8192, settings.Ollama?.ContextLength);
        Assert.Empty(settings.AllowedOrigins);
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:Ollama:Endpoint", "http://user@host/")));
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:Ollama:Endpoint", "http://ollama"),
            ("AgentAutomation:Ollama:Model", "example:cloud")));
        Assert.Throws<InvalidOperationException>(() => Load(("BASE_URL", "/x/../admin")));
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:Auth:RequireProxySecret", "true")));
        Assert.Throws<InvalidOperationException>(() => Load(("AgentAutomation:Auth:TrustedProxies", "0.0.0.0/0")));
    }

    [Fact]
    public async Task HostSetsTheOriginOnlyAfterAuthentikTrustAndAWriteNeedsTheSameOrigin()
    {
        var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var settings = Load(("AgentAutomation:Auth:RequireProxySecret", "true"),
            ("AgentAutomation:Auth:ProxySecret", key)) with
        { SqlitePath = ":memory:" };
        await using var fixture = await TestApp.CreateAsync(settings);
        const string api = "/agent-automation/api";
        Assert.Contains("<base href=\"/agent-automation/\"", await fixture.Client.GetStringAsync("/agent-automation/"));
        Assert.Equal(HttpStatusCode.NotFound, (await fixture.Client.GetAsync("/api/session")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await fixture.SendAsync(HttpMethod.Get, $"{api}/session")).StatusCode);
        fixture.Client.DefaultRequestHeaders.Add("X-Agent-Automation-Proxy-Secret", key);
        fixture.Client.DefaultRequestHeaders.Add("X-Forwarded-Host", "wrong.example.test");
        Assert.Equal(HttpStatusCode.Unauthorized, (await fixture.Client.GetAsync($"{api}/session")).StatusCode);
        var session = await fixture.SendAsync(HttpMethod.Get, $"{api}/session", uid: "admin");
        var actor = await session.Content.ReadFromJsonAsync<JsonObject>();
        Assert.True(actor.Obj("user").Bool("admin"));
        Assert.Equal("https://portal.example.test/outpost.goauthentik.io/sign_out", actor.Str("logoutUrl"));
        using var invalid = new HttpRequestMessage(HttpMethod.Put, $"{api}/settings");
        invalid.Headers.Add("X-Authentik-Uid", "admin");
        invalid.Headers.Add("X-Agent-Automation", "1");
        invalid.Headers.Add("Origin", "https://wrong.example.test");
        invalid.Content = JsonContent.Create(new { timezone = "UTC" });
        Assert.Equal(HttpStatusCode.Forbidden, (await fixture.Client.SendAsync(invalid)).StatusCode);
        var valid = await fixture.SendAsync(HttpMethod.Put, $"{api}/settings", new() { ["timezone"] = "UTC" });
        Assert.Equal(HttpStatusCode.OK, valid.StatusCode);
    }

    [Fact]
    public async Task AccountStatusAndGroupsAreRefreshedOnEveryRequestWithoutSharingSettings()
    {
        await using var host = await TestApp.CreateAsync();
        var alice = (await host.SendAsync(HttpMethod.Get, "/api/session")).Content;
        var id = (await alice.ReadFromJsonAsync<JsonObject>()).Obj("user").Str("id");
        Assert.Equal(HttpStatusCode.Forbidden, (await host.SendAsync(HttpMethod.Get, "/api/admin/users")).StatusCode);
        using var change = await host.SendAsync(HttpMethod.Put, $"/api/admin/users/{id}", new() { ["enabled"] = false }, "admin");
        Assert.Equal(HttpStatusCode.OK, change.StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.SendAsync(HttpMethod.Get, "/api/session")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.SendAsync(HttpMethod.Get, "/api/session", uid: "bob")).StatusCode);
        var audit = await host.SendAsync(HttpMethod.Get, "/api/admin/audit", uid: "admin");
        Assert.Contains("user.disabled", await audit.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task ReadinessDetectsInvalidSettingsAndNeverDisclosesThem()
    {
        await using var fixture = await TestApp.CreateAsync();
        Assert.Equal(HttpStatusCode.OK, (await fixture.Client.GetAsync("/ready")).StatusCode);
        await fixture.App.Db.ExecuteAsync("UPDATE platform SET settings=$1", [J.Object(new { concurrency = 0 })]);
        using var failed = await fixture.Client.GetAsync("/ready");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, failed.StatusCode);
        Assert.DoesNotContain("concurrency", await failed.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.OK, (await fixture.Client.GetAsync("/health")).StatusCode);
    }

    [Fact]
    public async Task ReopeningAFileKeepsTheOwnerCredentialsAndPendingWorkAcrossKeyRotation()
    {
        var path = Path.Combine(Path.GetTempPath(), $"automation-{Guid.NewGuid():N}.sqlite");
        var settings = TestApp.Settings() with { SqlitePath = path };
        try
        {
            string connectionId, ownerId, runId;
            await using (var host = await TestApp.CreateAsync(settings))
            {
                var created = await host.SendAsync(HttpMethod.Post, "/api/connections", J.Object(new
                {
                    kind = "azure",
                    name = "Provider",
                    credentials = new { apiKey = "synthetic-value" },
                    config = new { endpoint = "https://models.example.test", deployments = new[] { new { id = "primary" } } }
                }));
                var provider = await created.Content.ReadFromJsonAsync<JsonObject>();
                ownerId = provider.Str("ownerId");
                connectionId = provider.Str("id");
                var queued = await host.SendAsync(HttpMethod.Post, "/api/tools/run",
                    J.Object(new { name = "example.echo", input = new { text = "resume" } }));
                runId = (await queued.Content.ReadFromJsonAsync<JsonObject>()).Str("id");
            }
            var next = RandomNumberGenerator.GetBytes(32);
            var rotation = Load(("AgentAutomation:EncryptionKey",
                $"{Convert.ToHexStringLower(next)},{Convert.ToBase64String(settings.Keys[0])}"));
            await using (var host = await TestApp.CreateAsync(settings with { Keys = rotation.Keys }))
                await host.App.Connections.RotateAsync(default);
            await using (var host = await TestApp.CreateAsync(settings with { Keys = [next] }))
            {
                var saved = await host.App.Connections.GetAsync(ownerId, connectionId);
                Assert.Equal("synthetic-value", saved.Credentials.Str("apiKey"));
                Assert.True(await host.App.Scheduler.RunNextAsync("replacement", default));
                var result = await host.SendAsync(HttpMethod.Get, $"/api/executions/{runId}");
                Assert.Equal("succeeded", (await result.Content.ReadFromJsonAsync<JsonObject>()).Str("status"));
                var events = await host.SendAsync(HttpMethod.Get, $"/api/executions/{runId}/stream");
                Assert.Contains("event: end", await events.Content.ReadAsStringAsync());
                Assert.Equal(HttpStatusCode.NotFound, (await host.SendAsync(HttpMethod.Get, $"/api/executions/{runId}", uid: "bob")).StatusCode);
            }
        }
        finally
        {
            File.Delete(path);
            File.Delete(path + "-wal");
            File.Delete(path + "-shm");
        }
    }
}
