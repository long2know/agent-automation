using System.Net;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.FileProviders;

namespace AgentAutomation;

internal static class Program
{
    public static async Task<int> Main(string[] args)
    {
        if (args is ["--copilot-runtime-probe"])
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            await CopilotRuntime.RunAsync("local-runtime-check", (client, _, _) =>
                client.PingAsync("ready", timeout.Token), timeout.Token);
            return 0;
        }
        if (args is ["--strava-browser-probe"])
        {
            await Fitness.ProbeStravaBrowserAsync();
            return 0;
        }
        var env = new ConfigurationBuilder().AddEnvironmentVariables().Build();
        var port = env["PORT"] ?? env["ASPNETCORE_HTTP_PORTS"] ?? "3000";
        if (args is ["--health-probe"])
        {
            using var http = new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false })
            { Timeout = TimeSpan.FromSeconds(3) };
            try
            {
                using var response = await http.GetAsync($"http://127.0.0.1:{port}/ready");
                return response.StatusCode == HttpStatusCode.OK ? 0 : 1;
            }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException)
            {
                Console.Error.WriteLine("Readiness probe failed");
                return 1;
            }
        }
        var settings = new Configuration(env).Load(args is ["--migrate"] or ["--worker-health"]);
        if (args is ["--migrate"] or ["--worker-health"])
        {
            await using var db = new Db(settings);
            if (args[0] == "--worker-health") return await Worker.ReadyAsync(db, CancellationToken.None) ? 0 : 1;
            await db.MigrateAsync();
            return 0;
        }
        if (args is ["--worker"] or ["--rotate-keys"])
        {
            var hostBuilder = Host.CreateApplicationBuilder();
            Services(hostBuilder.Services, hostBuilder.Logging, settings, args[0] == "--worker");
            using var host = hostBuilder.Build();
            if (args[0] == "--rotate-keys")
                await host.Services.GetRequiredService<App>().Connections.RotateAsync(CancellationToken.None);
            else await host.RunAsync();
            return 0;
        }
        var builder = WebApplication.CreateBuilder(args.Where(a => a != "--api-only").ToArray());
        if (builder.Configuration["urls"] == null)
            builder.WebHost.UseUrls($"http://{env["HOST"] ?? "0.0.0.0"}:{port}");
        await using var web = await CreateAsync(builder, settings, !args.Contains("--api-only"));
        await web.RunAsync();
        return 0;
    }

    private static void Services(IServiceCollection services, ILoggingBuilder logging, AppSettings settings,
        bool worker, HttpMessageHandler? handler = null, TimeProvider? clock = null)
    {
        logging.ClearProviders().AddJsonConsole().SetMinimumLevel(settings.LogLevel);
        logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
        services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromSeconds(25));
        services.AddSingleton(settings);
        services.AddSingleton(clock ?? TimeProvider.System);
        services.AddSingleton<Db>();
        services.AddSingleton(_ => new HttpClient(handler ?? new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            AutomaticDecompression = DecompressionMethods.All,
            ConnectTimeout = TimeSpan.FromSeconds(30),
            PooledConnectionLifetime = TimeSpan.FromMinutes(10)
        })
        { Timeout = Timeout.InfiniteTimeSpan });
        services.AddSingleton<App>();
        if (worker) services.AddHostedService<Worker>();
    }

    internal static async Task<WebApplication> CreateAsync(WebApplicationBuilder builder, AppSettings config, bool worker,
        HttpMessageHandler? handler = null, TimeProvider? clock = null)
    {
        builder.WebHost.ConfigureKestrel(options =>
        {
            options.AddServerHeader = false;
            options.Limits.MaxRequestBodySize = config.UploadBytes + 1024 * 1024;
        });
        builder.Services.Configure<FormOptions>(options =>
        {
            options.MultipartBodyLengthLimit = config.UploadBytes;
            options.ValueCountLimit = 6;
            options.ValueLengthLimit = 64000;
        });
        Services(builder.Services, builder.Logging, config, worker, handler, clock);
        var web = builder.Build();
        var app = web.Services.GetRequiredService<App>();
        await app.Db.MigrateAsync();
        var identity = new ProxyIdentity(app);
        web.Use(async (ctx, next) =>
        {
            var headers = ctx.Response.Headers;
            headers["X-Request-Id"] = ctx.TraceIdentifier;
            headers["X-Content-Type-Options"] = "nosniff";
            headers["Referrer-Policy"] = "same-origin";
            headers.ContentSecurityPolicy = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";
            try
            {
                var request = ctx.Request;
                if (request.Path != "/health" && request.Path != "/ready" && config.BasePath != "")
                {
                    if (!request.Path.StartsWithSegments(config.BasePath, StringComparison.Ordinal, out var remainder))
                        throw NotFound();
                    if (!remainder.HasValue)
                    {
                        ctx.Response.Redirect(config.BasePath + "/" + request.QueryString, permanent: true, preserveMethod: true);
                        return;
                    }
                    request.PathBase = config.BasePath;
                    request.Path = remainder;
                }
                if (request.Path.StartsWithSegments("/api"))
                {
                    headers.CacheControl = "private, no-store";
                    if (request.ContentLength > 1024 * 1024 && !request.HasFormContentType)
                        throw new AppError(413, "body_too_large", "Request too large");
                    await identity.AuthenticateAsync(ctx);
                }
                await next(ctx);
            }
            catch (OperationCanceledException) when (ctx.RequestAborted.IsCancellationRequested) { ctx.Abort(); }
            catch (Exception error)
            {
                var safe = error switch
                {
                    AppError e => e,
                    JsonException or InvalidDataException or FormatException => Invalid("Check the request fields"),
                    BadHttpRequestException e => new AppError(e.StatusCode, "bad_request", "Invalid request"),
                    OperationCanceledException => new AppError(504, "timeout", "Operation timed out"),
                    _ => new AppError(500, "internal", "An internal error occurred")
                };
                if (safe.Status >= 500)
                    app.Log.LogError("Request {RequestId} failed: {Code} ({Type})", ctx.TraceIdentifier, safe.Code, error.GetType().Name);
                if (ctx.Response.HasStarted) { ctx.Abort(); return; }
                ctx.Response.StatusCode = safe.Status;
                if (safe.RetryAfter is { } seconds) headers.RetryAfter = seconds.ToString(CultureInfo.InvariantCulture);
                await ctx.Response.WriteAsJsonAsync(new { error = new { safe.Code, safe.Message, requestId = ctx.TraceIdentifier } });
            }
        });
        web.UseRouting();
        web.MapGet("/health", () => new { status = "ok" });
        web.MapGet("/ready", async (CancellationToken ct) =>
        {
            var row = await app.Db.OneAsync("SELECT settings FROM platform WHERE id=1", ct: ct);
            var unavailable = new AppError(503, "not_ready", "Platform configuration or worker is unavailable");
            if (row == null || worker && !await Worker.ReadyAsync(app.Db, ct)) throw unavailable;
            try { Schema.Parse("platform", row.Obj("settings")); }
            catch (AppError) { throw unavailable; }
            return new { status = "ready" };
        });
        var api = web.MapGroup("/api");
        foreach (var module in new IRoutes[] { new Platform(app), new History(app), app.Connections, app.Azure, app.Copilot,
                     app.Scheduler, app.Agents, app.Workflows, app.Notifications, app.Tools, app.Fitness })
            module.Map(api);
        api.MapFallback(() => { throw NotFound(); });
        var root = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        var html = (await File.ReadAllTextAsync(Path.Combine(root, "index.html")))
            .Replace("<base href=\"/\"", $"<base href=\"{config.BasePath}/\"", StringComparison.Ordinal);
        IResult Entry(HttpContext ctx)
        {
            ctx.Response.Headers.CacheControl = "no-store";
            return Results.Content(html, "text/html; charset=utf-8");
        }
        web.MapGet("/index.html", Entry);
        web.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(root) });
        web.MapFallback("{*path:nonfile}", (HttpContext ctx) =>
        {
            if (!(HttpMethods.IsGet(ctx.Request.Method) || HttpMethods.IsHead(ctx.Request.Method)) ||
                ctx.Request.Path != "/" && !ctx.Request.Headers.Accept.ToString().Contains("text/html", StringComparison.OrdinalIgnoreCase))
                throw NotFound();
            return Entry(ctx);
        });
        return web;
    }
}
