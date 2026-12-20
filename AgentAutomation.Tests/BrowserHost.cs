using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;

namespace AgentAutomation.Tests;

// The synthetic provider is compiled only into the Playwright host, not into the published service.
internal sealed class BrowserHost : IProvider
{
    private sealed class StravaExchange : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.Method != HttpMethod.Post || request.RequestUri?.AbsoluteUri != "https://www.strava.com/oauth/token")
                throw new InvalidOperationException("Unexpected browser fixture request");
            var fields = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(await request.Content!.ReadAsStringAsync(ct));
            if (fields["code"] != "fixture-code" || fields["grant_type"] != "authorization_code" ||
                fields["client_secret"] != "synthetic-strava-client")
                throw new InvalidOperationException("Unexpected Strava exchange");
            return new HttpResponseMessage
            {
                Content = System.Net.Http.Json.JsonContent.Create(new
                {
                    access_token = "fixture-access",
                    refresh_token = "fixture-refresh",
                    expires_at = DateTimeOffset.UtcNow.AddHours(6).ToUnixTimeSeconds(),
                    scope = "read activity:read_all",
                    athlete = new { id = 12345 }
                })
            };
        }
    }

    public Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct)
    {
        if (connection.Kind != "ollama") return Task.FromResult(connection.Config.Arr("deployments"));
        return Task.FromResult(new JsonArray(J.Object(new
        {
            id = connection.Config.Str("defaultModel"),
            tools = true,
            structured = true,
            reasoning = Array.Empty<string>(),
            contextLength = connection.Config.Int("contextLength")
        })));
    }

    public async Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct)
    {
        await request.Delta("Browser ");
        await request.Delta("**response**");
        return new("Browser **response**", [], J.Object(new
        {
            providerId = request.Connection.Id,
            request.Model,
            inputTokens = 12,
            outputTokens = 3,
            toolCalls = 0,
            durationMs = 1
        }));
    }

    public static async Task<int> Main(string[] args)
    {
        if (args is not ["--browser"]) return 2;
        var config = new Configuration(new Microsoft.Extensions.Configuration.ConfigurationBuilder()
            .AddEnvironmentVariables().Build()).Load() with
        { SqlitePath = ":memory:", WorkerConcurrency = 1 };
        await using var storage = await TestDatabase.OpenAsync(config);
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var web = await Program.CreateAsync(builder, storage.Settings, true,
            config.AllowStravaApi ? new StravaExchange() : new TestApp.NoRemoteRequests());
        web.Services.GetRequiredService<App>().Providers = new BrowserHost();
        await web.StartAsync();
        Console.WriteLine($"READY {web.Urls.Single()}{config.BasePath}");
        await Console.In.ReadLineAsync();
        await web.StopAsync();
        return 0;
    }
}
