using System.Text.RegularExpressions;
using Microsoft.Playwright;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    private const string StravaTraining = StravaOrigin + "/athlete/training";
    private static readonly Regex PasswordChoice = new(
        @"^(?:Use (?:a |your )?password(?: instead)?|(?:Log in|Sign in) with (?:a |your )?password)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex LogInButton = new(@"^Log in$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static AppError WebReauthorize(string message) => Authorization(message);
    private static AppError WebLayout() =>
        new(502, "strava_web_response", "Strava's website did not return the expected activity information");

    private void CheckWebCredentials(Connection source)
    {
        if (!app.Config.AllowStravaWeb) throw Unsupported("Strava website sign-in is disabled");
        if (source.Credentials.Text("email") is null || source.Credentials.Text("password") is null)
            throw WebReauthorize("Reconnect Strava with your email and password");
    }

    private static bool StravaPage(string url, string path) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.GetLeftPart(UriPartial.Authority) == StravaOrigin &&
        uri.AbsolutePath == path;

    private static bool IsStravaUrl(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.GetLeftPart(UriPartial.Authority) == StravaOrigin;

    private static bool IsWebLogin(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.GetLeftPart(UriPartial.Authority) == StravaOrigin &&
        uri.AbsolutePath.Split('/', 3) is [_, "login" or "session", ..];

    private static async Task ClickLoginAsync(IPage page, ILocator input, CancellationToken ct)
    {
        var submit = input.Locator("xpath=ancestor::form[1]")
            .Locator("button[type=submit]:visible, input[type=submit]:visible, button:not([type]):visible").First;
        if (await submit.CountAsync().WaitAsync(ct) == 0)
            submit = page.GetByRole(AriaRole.Button, new() { NameRegex = LogInButton })
                .Filter(new() { Visible = true }).First;
        await submit.ClickAsync().WaitAsync(ct);
    }

    private static async Task WaitForWebEmailAsync(IPage page, ILocator email, ILocator next, CancellationToken ct)
    {
        var sent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var received = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var rejection = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        static bool IsEmailRequest(IRequest request) =>
            request.Method == "POST" && StravaPage(request.Url, "/login/request_otp");
        void ObserveRequest(object? sender, IRequest request)
        {
            if (IsEmailRequest(request)) sent.TrySetResult();
        }
        void ObserveResponse(object? sender, IResponse response)
        {
            if (!IsEmailRequest(response.Request)) return;
            received.TrySetResult(response.Status);
            if (response.Status >= 400) rejection.TrySetResult(response.Status);
        }
        async Task AdvanceAsync()
        {
            await ClickLoginAsync(page, email, ct);
            try { await next.WaitForAsync().WaitAsync(ct); }
            catch (TimeoutException)
            {
                ct.ThrowIfCancellationRequested();
                if (received.Task.IsCompletedSuccessfully)
                    throw WebReauthorize($"Strava answered the worker's email submission (HTTP {await received.Task}), but the sign-in page did not show a password or verification option");
                if (sent.Task.IsCompletedSuccessfully)
                    throw new AppError(504, "timeout", "The worker sent the email submission, but Strava did not respond in time");
                throw WebReauthorize("Strava's sign-in page did not send the email request after the worker clicked Log In");
            }
        }

        page.Request += ObserveRequest;
        page.Response += ObserveResponse;
        try
        {
            var advance = AdvanceAsync();
            // A pending locator may fault after the caller cancels or a refusal closes the browser.
            _ = advance.ContinueWith(failed => _ = failed.Exception, CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            await Task.WhenAny(advance, rejection.Task).WaitAsync(ct);
            if (!rejection.Task.IsCompletedSuccessfully)
            {
                await advance;
                return;
            }
            var status = await rejection.Task;
            if (status is 400 or 401 or 403)
                throw WebReauthorize($"Strava refused the worker's email submission (HTTP {status}) before it could send a password");
            CheckWebResponse(status);
        }
        finally
        {
            page.Response -= ObserveResponse;
            page.Request -= ObserveRequest;
        }
    }

    private static void CheckWebResponse(int? status, bool activity = false)
    {
        if (status == 429) throw new AppError(429, "rate_limited", "Strava is limiting website requests", 60);
        if (status is >= 500 or 408 or null) throw new AppError(503, "unavailable", "Strava's website is unavailable");
        if (activity && status == 404) throw NotFound();
        if (status >= 400) throw WebLayout();
    }

    internal static async Task<(string Athlete, bool SignedIn)> WebAuthenticateAsync(
        IPage page, string email, string password, CancellationToken ct)
    {
        var response = await page.GotoAsync(StravaTraining, new() { WaitUntil = WaitUntilState.DOMContentLoaded }).WaitAsync(ct);
        var signedIn = IsWebLogin(page.Url);
        if (signedIn)
        {
            var step = "find the email field";
            var codeInput = page.Locator("input[autocomplete=one-time-code]:visible").First;
            try
            {
                var emailInput = page.Locator("input[type=email][name=email]:visible").First;
                var passwordInput = page.Locator("input[type=password]:visible").First;
                if (!await passwordInput.IsVisibleAsync().WaitAsync(ct))
                {
                    await emailInput.FillAsync(email).WaitAsync(ct);
                    var usePassword = page.GetByText(PasswordChoice).Filter(new() { Visible = true }).First;
                    step = "find the password form or the Use password instead option after submitting the email";
                    await WaitForWebEmailAsync(page, emailInput, passwordInput.Or(usePassword).Or(codeInput).First, ct);
                    if (!IsWebLogin(page.Url)) throw WebLayout();
                    if (!await passwordInput.IsVisibleAsync().WaitAsync(ct))
                    {
                        if (!await usePassword.IsVisibleAsync().WaitAsync(ct) &&
                            await codeInput.IsVisibleAsync().WaitAsync(ct))
                            throw WebReauthorize("Strava requires a one-time code and did not offer password sign-in");
                        step = "select Use password instead";
                        await usePassword.ClickAsync().WaitAsync(ct);
                    }
                }
                if (!IsWebLogin(page.Url)) throw WebLayout();
                step = "fill the password form";
                if (await emailInput.IsVisibleAsync().WaitAsync(ct)) await emailInput.FillAsync(email).WaitAsync(ct);
                await passwordInput.FillAsync(password).WaitAsync(ct);
                step = "submit the password form";
                await ClickLoginAsync(page, passwordInput, ct);
                step = "confirm sign-in after submitting the password form";
                await page.WaitForURLAsync(url => IsStravaUrl(url) && !IsWebLogin(url),
                    new() { WaitUntil = WaitUntilState.DOMContentLoaded }).WaitAsync(ct);
            }
            catch (TimeoutException)
            {
                ct.ThrowIfCancellationRequested();
                if (IsWebLogin(page.Url) && await codeInput.IsVisibleAsync().WaitAsync(ct))
                    throw WebReauthorize("Strava requires a one-time code to complete sign-in");
                throw WebReauthorize($"The Strava browser could not {step} before the timeout");
            }
            catch (PlaywrightException)
            {
                ct.ThrowIfCancellationRequested();
                throw new AppError(503, "unavailable", $"The Strava browser could not {step}");
            }
            if (!StravaPage(page.Url, "/athlete/training"))
                response = await page.GotoAsync(StravaTraining, new() { WaitUntil = WaitUntilState.DOMContentLoaded }).WaitAsync(ct);
        }
        if (IsWebLogin(page.Url)) throw WebReauthorize("Strava requires you to sign in again");
        CheckWebResponse(response?.Status);
        if (!StravaPage(page.Url, "/athlete/training")) throw WebLayout();
        var athlete = await page.EvaluateAsync<string?>("""
            () => {
                const id = window.currentAthlete?.id ?? window.currentAthleteId;
                if (typeof id === 'string' || Number.isSafeInteger(id)) return String(id);
                return document.querySelector('header .nav-user a[href^="/athletes/"], #global-header .nav-user a[href^="/athletes/"]')
                    ?.getAttribute('href')?.match(/^\/athletes\/(\d+)\/?$/)?.[1] ?? null;
            }
            """).WaitAsync(ct);
        return (NumericId(athlete) ?? throw WebLayout(), signedIn);
    }

    internal static bool WebResource(string requestUrl, bool navigation)
    {
        if (!Uri.TryCreate(requestUrl, UriKind.Absolute, out var url) || url.Scheme != "https" ||
            !url.IsDefaultPort || url.UserInfo.Length != 0) return false;
        if (url.Host == "www.strava.com") return true;
        // Strava's sign-in form loads reCAPTCHA scripts and their verification frames.
        if (url.Host is "www.google.com" or "www.recaptcha.net" or "www.gstatic.com")
            return url.AbsolutePath.StartsWith("/recaptcha/", StringComparison.Ordinal);
        return !navigation && url.Host is
            "web-assets.strava.com" or "d21y75miwcfqoq.cloudfront.net" or "d3nn82uaxijpm6.cloudfront.net" or
            "dgalywyr863hv.cloudfront.net" or "consent.cookiebot.com";
    }

    private static Task<IBrowser> OpenStravaBrowserAsync(IPlaywright playwright, int timeoutSeconds) =>
        playwright.Chromium.LaunchAsync(new()
        {
            Timeout = timeoutSeconds * 1000,
            // The browser does not need app settings or environment-provided provider credentials.
            Env = new Dictionary<string, string> { ["HOME"] = Path.GetTempPath(), ["LANG"] = "en_US.UTF-8" }
        });

    internal static async Task ProbeStravaBrowserAsync()
    {
        using var playwright = await Playwright.CreateAsync();
        await using var browser = await OpenStravaBrowserAsync(playwright, AppSettings.DefaultStravaBrowserLaunchTimeoutSeconds);
        await browser.NewPageAsync();
    }

    private async Task<T> WithStravaWebAsync<T>(Connection source,
        Func<IPage, CancellationToken, Task<T>> work, CancellationToken ct)
    {
        CheckWebCredentials(source);
        try
        {
            using var playwright = await Playwright.CreateAsync().WaitAsync(ct);
            await using var browser = await OpenStravaBrowserAsync(playwright, app.Config.StravaBrowserLaunchTimeoutSeconds).WaitAsync(ct);
            await using var context = await browser.NewContextAsync(new()
            {
                Locale = "en-US",
                StorageState = source.Credentials.Text("browserState"),
                ServiceWorkers = ServiceWorkerPolicy.Block,
                AcceptDownloads = false
            }).WaitAsync(ct);
            context.SetDefaultTimeout(app.Config.StravaWebNavigationTimeoutSeconds * 1000);
            await context.RouteAsync("**/*", route => WebResource(route.Request.Url, route.Request.IsNavigationRequest)
                ? route.ContinueAsync() : route.AbortAsync());
            var page = await context.NewPageAsync().WaitAsync(ct);
            var (athlete, signedIn) = await WebAuthenticateAsync(
                page, source.Credentials.Str("email"), source.Credentials.Str("password"), ct);
            var bound = source.Config.Text("accountId");
            if (bound != null && bound != athlete)
                throw WebReauthorize("These credentials belong to a different Strava account; add a new connection for it");
            if (bound == null || signedIn)
            {
                var state = JsonNode.Parse(await context.StorageStateAsync().WaitAsync(ct)) as JsonObject ?? throw WebLayout();
                var stravaCookies = state.Arr("cookies").Where(cookie =>
                    cookie.Text("domain") is "www.strava.com" or ".www.strava.com" or "strava.com" or ".strava.com");
                var browserState = J.Object(new { cookies = stravaCookies, origins = Array.Empty<object>() }).ToJsonString();
                if (browserState.Length > 128 * 1024) throw WebLayout();
                await app.Connections.UpdateAsync(source, source.Credentials.With(new { browserState }),
                    source.Config.With(new { accountId = athlete }), ct);
            }
            if (source.Status != "connected") await app.Connections.StatusAsync(source, "connected", ct);
            return await work(page, ct);
        }
        catch (AppError error) when (error.Code == "authorization_required")
        {
            await app.Connections.StatusAsync(source, "authorization", ct);
            throw;
        }
        catch (TimeoutException)
        {
            ct.ThrowIfCancellationRequested();
            throw new AppError(504, "timeout", "Strava's website did not respond in time");
        }
        catch (PlaywrightException)
        {
            ct.ThrowIfCancellationRequested();
            throw new AppError(503, "unavailable", "The Strava browser could not complete the request");
        }
    }

    private const string TrainingLinks = ".training-activity-row .col-title a[href*='/activities/']";
    private const string NextTrainingPage = ".pagination .next_page";

    internal static async Task<List<string>> WebTrainingPageAsync(IPage page, CancellationToken ct)
    {
        await page.Locator(TrainingLinks + ", " + NextTrainingPage).First.WaitForAsync().WaitAsync(ct);
        var hrefs = await page.Locator(TrainingLinks).EvaluateAllAsync<string[]>(
            "links => links.map(link => link.getAttribute('href'))").WaitAsync(ct);
        var matches = hrefs.Select(href => Regex.Match(href, @"\A(?:https://www\.strava\.com)?/activities/([0-9]{1,24})(?:[?#].*)?\z")).ToArray();
        if (matches.Any(match => !match.Success) || matches.Length > PageSize) throw WebLayout();
        return matches.Select(match => match.Groups[1].Value).Distinct().ToList();
    }

    internal static async Task<bool> WebNextPageAsync(IPage page, string previous, CancellationToken ct)
    {
        var next = page.Locator(NextTrainingPage);
        if (await next.CountAsync().WaitAsync(ct) != 1) throw WebLayout();
        if (await next.EvaluateAsync<bool>(
            "e => e.disabled || e.classList.contains('disabled') || e.getAttribute('aria-disabled') === 'true'").WaitAsync(ct))
            return false;
        await next.ClickAsync().WaitAsync(ct);
        await page.WaitForFunctionAsync("""
            ([selector, id]) => {
                const link = document.querySelector(selector);
                return link && link.pathname !== `/activities/${id}`;
            }
            """, new[] { TrainingLinks, previous }).WaitAsync(ct);
        return true;
    }

    internal static async Task<(JsonObject Activity, bool Exportable)> WebActivityAsync(
        IPage page, string accountId, string id, CancellationToken ct)
    {
        if (NumericId(id) == null) throw Invalid("Invalid Strava activity ID");
        var path = $"/activities/{id}";
        var response = await page.GotoAsync(StravaOrigin + path, new() { WaitUntil = WaitUntilState.DOMContentLoaded }).WaitAsync(ct);
        if (IsWebLogin(page.Url)) throw WebReauthorize("Strava requires you to sign in again");
        CheckWebResponse(response?.Status, activity: true);
        if (!StravaPage(page.Url, path)) throw NotFound();
        await page.WaitForFunctionAsync("() => typeof window.pageView?.isOwner === 'function'").WaitAsync(ct);
        var payload = await page.EvaluateAsync<string?>("""
            async ([id, athlete]) => {
                const view = window.pageView;
                if (!view?.isOwner?.() || String(view.activity()?.id) !== id ||
                    String(view.currentAthlete()?.id) !== athlete) return null;
                const model = new window.Strava.Labs.Activities.TrainingActivity({ id });
                await new Promise((resolve, reject) => model.fetch({ success: resolve, error: reject }));
                return JSON.stringify({
                    owner: String(view.activity().get('activityAthleteId') ?? athlete),
                    title: model.get('name') ?? document.querySelector('h1.activity-name')?.textContent?.trim(),
                    type: model.get('sport_type') ?? model.get('type'),
                    start: model.get('start_time') ?? model.get('start_date'),
                    description: model.get('description') ?? '',
                    trainer: model.get('trainer') ?? view.activity().get('trainer') ?? false,
                    distance: view.activity().get('distance'),
                    duration: view.activity().get('moving_time'),
                    elevation: view.activity().get('elev_gain'),
                    exportable: !!document.querySelector(`a[href="/activities/${id}/export_original"]`)
                });
            }
            """, new[] { id, accountId }).WaitAsync(TimeSpan.FromSeconds(15), ct);
        if (payload == null) throw NotFound();
        return ParseWebActivity(payload, accountId, id);
    }

    private static (JsonObject Activity, bool Exportable) ParseWebActivity(string payload, string accountId, string id)
    {
        var metadata = JsonNode.Parse(payload) as JsonObject ?? throw WebLayout();
        if (metadata.Text("owner") != accountId) throw NotFound();
        metadata.Remove("owner");
        var exportable = metadata.Bool("exportable");
        metadata.Remove("exportable");
        metadata["stravaId"] = id;
        foreach (var metric in new[] { "distance", "duration", "elevation" })
            if (metadata[metric] == null) metadata.Remove(metric);
        if (metadata["start"] is JsonValue start && start.TryGetValue<long>(out var epoch))
        {
            try { metadata["start"] = DateTimeOffset.FromUnixTimeSeconds(epoch).Iso(); }
            catch (ArgumentOutOfRangeException) { throw WebLayout(); }
        }
        if (!IsInstant(metadata["start"])) throw WebLayout();
        try { return (Schema.Parse("activity", metadata), exportable); }
        catch (AppError) { throw WebLayout(); }
    }

    private Task<JsonObject> WebDetailAsync(Connection source, string id, CancellationToken ct) =>
        WithStravaWebAsync(source, async (page, token) =>
            (await WebActivityAsync(page, source.Config.Str("accountId"), id, token)).Activity, ct);

    private Task<bool> DownloadWebOriginalAsync(Connection source, string id, CancellationToken ct) =>
        WithStravaWebAsync(source, async (page, token) =>
        {
            var (activity, exportable) = await WebActivityAsync(page, source.Config.Str("accountId"), id, token);
            if (!exportable) throw NoWebOriginal();
            var url = new Uri($"{StravaOrigin}/activities/{id}/export_original");
            var cookies = await page.Context.CookiesAsync([url.AbsoluteUri]).WaitAsync(token);
            var cookieHeader = string.Join("; ", cookies.Select(cookie => $"{cookie.Name}={cookie.Value}"));
            var (filename, bytes) = await FetchWebOriginalAsync(app.Http, id, cookieHeader, app.Config.UploadBytes, token);
            var format = ActivityFiles.Prepare(filename, bytes, activity, app.Config.UploadBytes).Format;
            await StoreOriginalAsync(source, activity, filename, bytes, format, replace: false, token);
            return true;
        }, ct);

    internal static async Task<(string Filename, byte[] Bytes)> FetchWebOriginalAsync(HttpClient http, string id,
        string cookieHeader, int limit, CancellationToken ct)
    {
        if (NumericId(id) == null) throw Invalid("Invalid Strava activity ID");
        if (cookieHeader.Length == 0) throw WebReauthorize("Strava requires you to sign in again");
        var url = new Uri($"{StravaOrigin}/activities/{id}/export_original");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            for (var redirect = 0; redirect < 5; redirect++)
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, url);
                if (redirect == 0) request.Headers.Add("Cookie", cookieHeader);
                using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
                var status = (int)response.StatusCode;
                if (status is 301 or 302 or 303 or 307 or 308)
                {
                    if (response.Headers.Location is not { } location) throw WebLayout();
                    url = new Uri(url, location);
                    if (IsWebLogin(url.AbsoluteUri)) throw WebReauthorize("Strava requires you to sign in again");
                    if (!WebDownloadHost(url)) throw WebLayout();
                    continue;
                }
                if (status is 403 or 404 or 410) throw NoWebOriginal();
                if (status == 401) throw WebReauthorize("Strava requires you to sign in again");
                CheckWebResponse(status);
                var disposition = response.Content.Headers.ContentDisposition;
                if (disposition?.DispositionType != "attachment" ||
                    (disposition.FileNameStar ?? disposition.FileName)?.Trim('"') is not { Length: > 0 } filename)
                    throw NoWebOriginal();
                if (response.Content.Headers.ContentLength > limit) throw ActivityFiles.TooLarge();
                await using var stream = await response.Content.ReadAsStreamAsync(timeout.Token);
                return (filename, await PartBytesAsync(stream, limit, timeout.Token, ActivityFiles.TooLarge));
            }
            throw WebLayout();
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "Strava's original recording download timed out");
        }
        catch (Exception error) when (error is HttpRequestException or IOException)
        {
            ct.ThrowIfCancellationRequested();
            throw new AppError(503, "unavailable", "Strava's original recording download failed");
        }
    }

    private static AppError NoWebOriginal() =>
        new(422, "needs_file", "Strava does not offer an original recording for this activity");

    private static bool WebDownloadHost(Uri url) =>
        url.Scheme == "https" && url.IsDefaultPort && url.UserInfo.Length == 0 &&
        (url.Host == "www.strava.com" ||
         Regex.IsMatch(url.Host, @"\Astrava-[a-z0-9-]+\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com\z") ||
         url.Host == "s3.amazonaws.com" && Regex.IsMatch(url.AbsolutePath, @"\A/strava-[a-z0-9-]+/"));

    private Task<List<JsonObject>> WebDiscoverAsync(Connection source, JsonObject input, Bounds bounds,
        CancellationToken ct, int? count, int offset) =>
        WithStravaWebAsync(source, async (page, token) =>
        {
            var accept = ActivityFilter(input, bounds);
            var account = source.Config.Str("accountId");
            var result = new List<JsonObject>();
            var seen = new HashSet<string>();
            var details = await page.Context.NewPageAsync().WaitAsync(token);
            while (true)
            {
                var ids = await WebTrainingPageAsync(page, token);
                if (ids.Count == 0) return result;
                var previous = seen.Count;
                var allOlder = bounds.After != null;
                foreach (var id in ids)
                {
                    if (!seen.Add(id)) { allOlder = false; continue; }
                    if (seen.Count > MaxScan) throw Invalid("Narrow the date range to at most 10,000 source activities");
                    var activity = (await WebActivityAsync(details, account, id, token)).Activity;
                    allOlder &= activity.Date("start") < bounds.After;
                    if (!accept(activity)) continue;
                    if (offset > 0) { offset--; continue; }
                    result.Add(activity);
                    if (result.Count == count) return result;
                }
                if (previous == seen.Count) throw WebLayout();
                if (allOlder || !await WebNextPageAsync(page, ids[0], token)) return result;
            }
        }, ct);

}
