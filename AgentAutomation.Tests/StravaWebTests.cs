using Microsoft.Playwright;
using System.Net.Http.Headers;
using System.Text.Json;

namespace AgentAutomation.Tests;

public sealed partial class FitnessTests
{
    [Fact]
    public async Task StravaWebsiteCredentialsAreOptInPrivateAndWriteOnly()
    {
        var input = J.Object(new
        {
            kind = "strava",
            name = "Website",
            config = new { auth = "web", accountId = LargeId },
            credentials = new { email = "athlete@example.test", password = "synthetic password" }
        });
        await using var disabled = await TestApp.CreateAsync();
        await ApiAsync(disabled, HttpMethod.Post, "/connections", input, 400);

        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { AllowStravaWeb = true });
        await ApiAsync(test, HttpMethod.Post, "/connections", input.With(new { visibility = "shared" }), 403);
        await ApiAsync(test, HttpMethod.Post, "/connections", input.With(new
        {
            credentials = new { email = "athlete@example.test" }
        }), 400);
        var source = await ApiAsync(test, HttpMethod.Post, "/connections", input, 201);
        Assert.Null(source.Obj("config").Text("accountId"));
        Assert.False(source.ContainsKey("credentials"));
        Assert.DoesNotContain("athlete@example.test", source.ToJsonString());
        Assert.DoesNotContain("synthetic password", source.ToJsonString());

        var connection = await test.App.Connections.GetAsync(source.Str("ownerId"), source.Str("id"));
        Assert.Equal("synthetic password", connection.Credentials.Str("password"));
        var route = "/connections/" + connection.Id;
        await ApiAsync(test, HttpMethod.Get, route, status: 404, uid: "bob");
        await ApiAsync(test, HttpMethod.Post, route + "/disconnect");
        var secrets = await test.App.Db.OneAsync("SELECT ciphertext FROM credentials WHERE connection_id=$1", [connection.Id]);
        Assert.Null(secrets);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("button")]
    [InlineData("link")]
    [InlineData("text")]
    public async Task BrowserSignsInThenReusesSessionAndReadsOnlyOwnedActivities(string? passwordChoice)
    {
        using var playwright = await Playwright.CreateAsync();
        await using var browser = await playwright.Chromium.LaunchAsync();
        var choiceMarkup = passwordChoice switch
        {
            "button" => """<button type="button" id="password-choice">Use password instead</button>""",
            "link" => """<a href="#password" id="password-choice">Use password instead</a>""",
            "text" => """<span id="password-choice">Use password instead</span>""",
            _ => ""
        };
        string state;
        var logins = 0;
        async Task Intercept(IRoute route)
        {
            var path = new Uri(route.Request.Url).AbsolutePath;
            if (route.Request.Url == "https://www.google.com/recaptcha/api.js")
            {
                await route.FulfillAsync(new() { ContentType = "text/javascript", Body = "window.fixtureVerificationLoaded = true;" });
                return;
            }
            var signedIn = (await route.Request.HeaderValueAsync("cookie"))?.Contains("signed_in=1") == true;
            var html = path switch
            {
                "/athlete/training" when !signedIn => """<script>location.replace('/login')</script>""",
                "/login" => $$"""
                    <script src="https://www.google.com/recaptcha/api.js"></script>
                    <form>
                      <input type="email" name="email" required>
                      <button type="submit">Log In</button>
                    </form>
                    <script>
                      document.querySelector('form').onsubmit = e => {
                        e.preventDefault();
                        if (!window.fixtureVerificationLoaded || e.target.email.value !== 'athlete@example.test') return;
                        const choosePassword = () => {
                          e.target.innerHTML = '<input type="password" name="password"><button type="button">Log in</button>';
                          const form = e.target;
                          form.querySelector('button').onclick = ev => {
                            ev.preventDefault();
                            if (form.password.value !== 'synthetic password') return;
                            fetch('/fixture/sign-in', {method:'POST'}).then(() => location.assign('/athlete/home'));
                          };
                        };
                        const choice = {{JsonSerializer.Serialize(choiceMarkup)}};
                        if (!choice) return choosePassword();
                        e.target.innerHTML = '<h1>Switch to one-time codes</h1>' +
                          '<button type="button">Email me a code</button>' + choice;
                        document.getElementById('password-choice').onclick = event => {
                          event.preventDefault();
                          choosePassword();
                        };
                      };
                    </script>
                    """,
                "/fixture/sign-in" => "",
                "/athlete/home" => "<h1>Dashboard</h1>",
                "/athlete/training" => $$"""
                    <script>window.currentAthlete = { id: '{{LargeId}}' };</script>
                    <table><tbody><tr class="training-activity-row">
                      <td class="col-title"><a href="/activities/1001">First workout</a></td>
                    </tr></tbody></table>
                    <nav class="pagination"><button class="next_page">Next</button></nav>
                    <script>
                      document.querySelector('button').onclick = e => {
                        document.querySelector('td a').href = '/activities/1002';
                        e.target.disabled = true;
                      };
                    </script>
                    """,
                "/activities/1001" => $$"""
                    <a href="/activities/1001/export_original">Export Original</a>
                    <script>
                      const fields = { name: 'Indoor run', sport_type: 'Run', trainer: true,
                        description: 'Official results: https://results.example.test/1001',
                        start_time: '2026-05-03T10:34:00-04:00', activityAthleteId: '{{LargeId}}' };
                      window.pageView = { isOwner: () => true, currentAthlete: () => ({ id: '{{LargeId}}' }),
                        activity: () => ({ id: '1001', get: name => fields[name] }) };
                      window.Strava = { Labs: { Activities: { TrainingActivity: class {
                        fetch({ success }) { success(); }
                        get(name) { return fields[name]; }
                      } } } };
                    </script>
                    """,
                "/activities/1002" => "<script>window.pageView = { isOwner: () => false };</script>",
                _ => throw new InvalidOperationException($"Unexpected fixture route: {path}")
            };
            var options = new RouteFulfillOptions { Body = html, ContentType = "text/html" };
            if (path == "/fixture/sign-in")
            {
                logins++;
                options.Headers = new Dictionary<string, string> { ["set-cookie"] = "signed_in=1; Path=/; Secure; HttpOnly" };
            }
            await route.FulfillAsync(options);
        }

        await using (var context = await browser.NewContextAsync())
        {
            context.SetDefaultTimeout(5000);
            await context.RouteAsync("**/*", route => Fitness.WebResource(route.Request.Url, route.Request.IsNavigationRequest)
                ? Intercept(route) : route.AbortAsync());
            var page = await context.NewPageAsync();
            Assert.Equal((LargeId, true),
                await Fitness.WebAuthenticateAsync(page, "athlete@example.test", "synthetic password", default));
            state = await context.StorageStateAsync();
        }
        await using var renewed = await browser.NewContextAsync(new() { StorageState = state });
        await renewed.RouteAsync("**/*", Intercept);
        var training = await renewed.NewPageAsync();
        Assert.Equal((LargeId, false),
            await Fitness.WebAuthenticateAsync(training, "unused@example.test", "unused", default));
        Assert.Equal(1, logins);

        Assert.Equal("1001", Assert.Single(await Fitness.WebTrainingPageAsync(training, default)));
        Assert.True(await Fitness.WebNextPageAsync(training, "1001", default));
        Assert.Equal("1002", Assert.Single(await Fitness.WebTrainingPageAsync(training, default)));
        Assert.False(await Fitness.WebNextPageAsync(training, "1002", default));
        var details = await renewed.NewPageAsync();
        var (activity, exportable) = await Fitness.WebActivityAsync(details, LargeId, "1001", default);
        Assert.Equal("1001", activity.Str("stravaId"));
        Assert.True(activity.Bool("trainer"));
        Assert.Equal(DateTimeOffset.Parse("2026-05-03T14:34:00Z"), activity.Date("start"));
        Assert.Contains("https://results.example.test/1001", activity.Str("description"));
        Assert.True(exportable);
        var unrelated = await Assert.ThrowsAsync<AppError>(() => Fitness.WebActivityAsync(details, LargeId, "1002", default));
        Assert.Equal("not_found", unrelated.Code);
    }

    [Theory]
    [InlineData("https://www.google.com/recaptcha/api2/anchor", true)]
    [InlineData("https://www.gstatic.com/recaptcha/releases/example/recaptcha__en.js", true)]
    [InlineData("https://www.recaptcha.net/recaptcha/api.js", true)]
    [InlineData("https://www.google.com/search", false)]
    [InlineData("https://www.google.com.example.test/recaptcha/api.js", false)]
    public void StravaAllowsVerificationFramesButNotUnrelatedGoogleRequests(string url, bool allowed) =>
        Assert.Equal(allowed, Fitness.WebResource(url, navigation: true));

    [Theory]
    [InlineData("missing", "did not send the email request")]
    [InlineData("accepted", "HTTP 200")]
    [InlineData("code", "requires a one-time code")]
    [InlineData("denied", "HTTP 403")]
    public async Task BrowserDistinguishesEmailRefusalFromAMissingPasswordChoiceOrVerification(string outcome, string message)
    {
        using var playwright = await Playwright.CreateAsync();
        await using var browser = await playwright.Chromium.LaunchAsync();
        await using var context = await browser.NewContextAsync();
        context.SetDefaultTimeout(3000);
        var next = outcome == "code" ? """<input autocomplete="one-time-code" aria-label="One-time code">"""
            : "<p>No recognized sign-in controls</p>";
        await context.RouteAsync("https://www.strava.com/**", route =>
        {
            var path = new Uri(route.Request.Url).AbsolutePath;
            if (path == "/login/request_otp")
                return route.FulfillAsync(new()
                {
                    Status = outcome == "denied" ? 403 : 200, ContentType = "application/json", Body = "{}"
                });
            return route.FulfillAsync(new()
            {
                ContentType = "text/html",
                Body = path == "/athlete/training" ? """<script>location.replace('/login')</script>""" : $$"""
                    <form>
                      <input type="email" name="email" required>
                      <button type="submit">Log In</button>
                    </form>
                    <script>
                      document.querySelector('form').onsubmit = e => {
                        e.preventDefault();
                        if (['denied', 'accepted'].includes({{JsonSerializer.Serialize(outcome)}})) {
                          fetch('/login/request_otp', {method: 'POST'});
                          return;
                        }
                        e.target.innerHTML = {{JsonSerializer.Serialize(next)}};
                      };
                    </script>
                    """
            });
        });
        var page = await context.NewPageAsync();
        var error = await Assert.ThrowsAsync<AppError>(() =>
            Fitness.WebAuthenticateAsync(page, "athlete@example.test", "synthetic password", default));
        Assert.Equal("authorization_required", error.Code);
        Assert.Contains(message, error.Message);
        Assert.DoesNotContain("synthetic password", error.Message);
    }

    [Fact]
    public async Task WebsiteOriginalDownloadKeepsSessionAtStravaAndChecksRecordingSize()
    {
        const string signedUrl = "https://strava-uploads.s3.us-east-1.amazonaws.com/recording?signature=fixture";
        var payload = new byte[] { 1, 2, 3, 4 };
        var calls = 0;
        using var http = new HttpClient(new Handler((request, _) =>
        {
            calls++;
            if (request.RequestUri?.Host == "www.strava.com")
            {
                Assert.Equal("/activities/1001/export_original", request.RequestUri.AbsolutePath);
                Assert.Equal("signed_in=1", Assert.Single(request.Headers.GetValues("Cookie")));
                var redirect = Reply("", 302);
                redirect.Headers.Location = new Uri(signedUrl);
                return Task.FromResult(redirect);
            }
            Assert.Equal(signedUrl, request.RequestUri?.AbsoluteUri);
            Assert.False(request.Headers.Contains("Cookie"));
            var original = new HttpResponseMessage
            {
                Content = new ByteArrayContent(payload)
            };
            original.Content.Headers.ContentDisposition = new ContentDispositionHeaderValue("attachment")
            { FileNameStar = "original.fit.gz" };
            return Task.FromResult(original);
        }));

        var (filename, bytes) = await Fitness.FetchWebOriginalAsync(http, "1001", "signed_in=1", payload.Length, default);
        Assert.Equal("original.fit.gz", filename);
        Assert.Equal(payload, bytes);
        var oversized = await Assert.ThrowsAsync<AppError>(() =>
            Fitness.FetchWebOriginalAsync(http, "1001", "signed_in=1", payload.Length - 1, default));
        Assert.Equal("file_too_large", oversized.Code);
        Assert.Equal(4, calls);
    }
}
