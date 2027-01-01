using System.Net;

namespace AgentAutomation.Tests;

public sealed partial class AzureTests
{
    private static readonly CreditOptions Billing = new("authentik:alice", 150m,
        "012d8b59-d25d-40f9-8825-f7972e37facc", Tenant, Client, "synthetic-billing-secret");

    private static HttpResponseMessage Costs(string[] names, object[][] rows, string? nextLink = null) =>
        Json(new { properties = new { columns = names.Select(name => new { name }), rows, nextLink } });

    [Fact]
    public async Task CreditRequiresTheEnabledViewerAndSharesOnlyTheBillingLookupForAnHour()
    {
        var clock = new Clock();
        var handler = new Handler(Grant(), Costs(["Currency", "PreTaxCost"], [["USD", 37.25]]),
            Grant(), Costs(["totalCost", "Currency"], [[165, "USD"]]));
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { AzureCredit = Billing }, handler, clock);
        Task<HttpResponseMessage> Get(string uid = "alice") => test.SendAsync(HttpMethod.Get, "/api/azure/credit", uid: uid);
        Assert.Equal(HttpStatusCode.NotFound, (await Get("admin")).StatusCode);
        Assert.Empty(handler.Requests);
        var results = await Task.WhenAll(Get(), Get());
        var expected = J.Object(new { monthlyUsd = 150, usedUsd = 37.25, remainingUsd = 112.75, checkedAt = clock.Now.Iso() });
        foreach (var response in results)
        {
            var text = await response.Content.ReadAsStringAsync();
            Assert.True(response.IsSuccessStatusCode, text);
            Assert.True(JsonNode.DeepEquals(expected, JsonNode.Parse(text)));
        }
        Assert.Equal(2, handler.Requests.Count);
        Assert.Contains("https://management.azure.com/.default", WebUtility.UrlDecode(handler.Requests[0].Body));
        var query = handler.Requests[1];
        Assert.Equal($"https://management.azure.com/subscriptions/{Billing.SubscriptionId}/providers/Microsoft.CostManagement/query?api-version=2026-06-01",
            query.Target.AbsoluteUri);
        Assert.Equal("Bearer " + Token, query.Bearer);
        Assert.Null(query.Key);
        Assert.Equal("AgentAutomation", query.ClientType);
        Assert.Equal("BillingMonthToDate", query.Json.Str("timeframe"));
        Assert.Equal("PreTaxCost", query.Json.Obj("dataset").Obj("aggregation").Obj("totalCost").Str("name"));
        Assert.Equal(HttpStatusCode.NotFound, (await Get("bob")).StatusCode);
        clock.Now = clock.Now.AddMinutes(59);
        Assert.True(JsonNode.DeepEquals(expected, JsonNode.Parse(await (await Get()).Content.ReadAsStringAsync())));
        clock.Now = clock.Now.AddMinutes(1);
        var refreshed = JsonNode.Parse(await (await Get()).Content.ReadAsStringAsync());
        Assert.Equal(165, refreshed.Int("usedUsd"));
        Assert.Equal(0, refreshed.Int("remainingUsd"));
        var owner = await test.App.Db.OneAsync("UPDATE users SET enabled=false WHERE uid='alice' RETURNING id");
        Assert.False(await test.App.Azure.CanViewCreditAsync(owner.Str("id"), default));
        Assert.Equal(4, handler.Requests.Count);
    }

    [Fact]
    public async Task CreditUsesTheLongestCostManagementDelayAndReportsOnlyTheRemainingWait()
    {
        var clock = new Clock();
        var limited = Json(new { message = "private" }, HttpStatusCode.TooManyRequests);
        limited.Headers.Add("Retry-After", "60");
        limited.Headers.Add("x-ms-ratelimit-microsoft.consumption-retry-after", "360");
        limited.Headers.Add("x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after", "720");
        limited.Headers.Add("x-ms-ratelimit-microsoft.costmanagement-tenant-retry-after", "480");
        var handler = new Handler(Grant(), limited, Grant(), Costs(["Currency", "Cost"], [["USD", 20]]));
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { AzureCredit = Billing }, handler, clock);
        Task<HttpResponseMessage> Get() => test.SendAsync(HttpMethod.Get, "/api/azure/credit");
        using var initial = await Get();
        Assert.Equal(HttpStatusCode.TooManyRequests, initial.StatusCode);
        Assert.Equal(TimeSpan.FromMinutes(12), initial.Headers.RetryAfter?.Delta);
        Assert.Contains("Azure Cost Management", await initial.Content.ReadAsStringAsync());
        clock.Now = clock.Now.AddMinutes(11);
        using var cached = await Get();
        Assert.Equal(TimeSpan.FromMinutes(1), cached.Headers.RetryAfter?.Delta);
        Assert.Equal(2, handler.Requests.Count);
        clock.Now = clock.Now.AddMinutes(1);
        using var refreshed = await Get();
        Assert.Equal(HttpStatusCode.OK, refreshed.StatusCode);
        Assert.Equal(4, handler.Requests.Count);
    }

    [Fact]
    public async Task CreditNeverTreatsMissingAmbiguousOrNonUsdDataAsUnusedAndHonorsRetryAfter()
    {
        var clock = new Clock();
        var limited = Json(new { message = "private" }, HttpStatusCode.TooManyRequests);
        limited.Headers.Add("Retry-After", "600");
        var handler = new Handler(Grant(), limited, Grant(), new HttpResponseMessage(HttpStatusCode.NoContent),
            Grant(), Costs(["Currency", "Cost"], [["USD", 1]], "https://private.test/page"),
            Grant(), Costs(["Currency", "Cost", "PreTaxCost"], [["USD", 10, 15]]),
            Grant(), Costs(["Currency", "Cost"], [["EUR", 10]]),
            Grant(), Costs(["Currency", "Cost"], [["USD", "40"]]),
            Grant(), Costs(["Currency", "Cost"], [["USD", 10]]));
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { AzureCredit = Billing }, handler, clock);
        Task<HttpResponseMessage> Get() => test.SendAsync(HttpMethod.Get, "/api/azure/credit");
        for (var i = 0; i < 7; i++)
        {
            var response = await Get();
            Assert.Equal(i < 2 ? HttpStatusCode.TooManyRequests : HttpStatusCode.BadGateway, response.StatusCode);
            var text = await response.Content.ReadAsStringAsync();
            Assert.DoesNotContain("private", text);
            Assert.DoesNotContain("remainingUsd", text);
            clock.Now = clock.Now.AddMinutes(5);
        }
        Assert.Equal(HttpStatusCode.OK, (await Get()).StatusCode);
        Assert.Equal(14, handler.Requests.Count);
    }

    [Fact]
    public async Task BillingDoesNotReuseAnAzureModelKeyOrExposeEntraFailures()
    {
        var handler = new Handler();
        var settings = TestApp.Settings() with
        {
            Azure = new AzureOptions(Request().Connection.Config, ModelKey, []),
            AzureCredit = Billing with { ClientSecret = ModelKey }
        };
        await using var test = await TestApp.CreateAsync(settings, handler);
        var response = await test.SendAsync(HttpMethod.Get, "/api/azure/credit");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Empty(handler.Requests);

        var failedGrant = new Handler(Json(new { error = "invalid_client", error_description = "private" }, HttpStatusCode.Unauthorized));
        await using var denied = await TestApp.CreateAsync(TestApp.Settings() with { AzureCredit = Billing }, failedGrant);
        var failure = await denied.SendAsync(HttpMethod.Get, "/api/azure/credit");
        Assert.Equal(HttpStatusCode.BadGateway, failure.StatusCode);
        var text = await failure.Content.ReadAsStringAsync();
        Assert.Contains("401", text);
        Assert.DoesNotContain("private", text);
        Assert.Single(failedGrant.Requests);
    }
}
