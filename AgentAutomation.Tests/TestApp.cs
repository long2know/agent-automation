using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Hosting;

namespace AgentAutomation.Tests;

internal sealed class TestApp : IAsyncDisposable
{
    public required App App { get; init; }
    public required HttpClient Client { get; init; }
    public static AppSettings Settings() => new()
    {
        SqlitePath = ":memory:",
        PublicOrigin = "https://portal.example.test",
        Keys = [System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)],
        AllowedOrigins = ["https://models.example.test", "https://notifications.example.test", "https://fitness.example.test"]
    };
    internal sealed class NoRemoteRequests : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            throw new InvalidOperationException("Unexpected external request from a test");
    }

    private WebApplication? web;
    private TestDatabase? database;

    public static async Task<TestApp> CreateAsync(AppSettings? settings = null, HttpMessageHandler? handler = null, TimeProvider? clock = null)
    {
        var database = await TestDatabase.OpenAsync(settings ?? Settings());
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = Environments.Development });
        builder.WebHost.UseTestServer();
        var web = await Program.CreateAsync(builder, database.Settings, false, handler ?? new NoRemoteRequests(), clock);
        await web.StartAsync();
        var client = new HttpClient(web.GetTestServer().CreateHandler(ctx => ctx.Connection.RemoteIpAddress = System.Net.IPAddress.Loopback))
        {
            BaseAddress = new Uri(database.Settings.PublicOrigin ?? "https://portal.example.test")
        };
        return new TestApp { App = web.Services.GetRequiredService<App>(), Client = client, web = web, database = database };
    }
    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        if (web != null) await web.DisposeAsync();
        if (database != null) await database.DisposeAsync();
    }
    public async Task<HttpResponseMessage> SendAsync(HttpMethod method, string path, JsonObject? body = null, string uid = "alice", int? version = null)
    {
        using var request = new HttpRequestMessage(method, path);
        request.Headers.Add("X-Authentik-Uid", uid);
        request.Headers.Add("X-Authentik-Name", $"Test {uid}");
        if (uid == "admin") request.Headers.Add("X-Authentik-Groups", App.Config.AdminGroup);
        request.Headers.Add("Origin", App.Config.PublicOrigin ?? "https://portal.example.test");
        request.Headers.Add("X-Agent-Automation", "1");
        if (version.HasValue) request.Headers.Add("If-Match", $"\"{version}\"");
        if (body != null) request.Content = new StringContent(body.ToJsonString(), System.Text.Encoding.UTF8, "application/json");
        return await Client.SendAsync(request);
    }
}
