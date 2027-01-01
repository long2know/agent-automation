using System.Net;
using System.Text;

namespace AgentAutomation;

internal sealed partial class AzureProvider
{
    private readonly object creditLock = new();
    private Task<JsonObject>? creditLookup;
    private DateTimeOffset creditExpires;

    public void Map(RouteGroupBuilder api) => api.MapGet("/azure/credit", CreditAsync);

    public async Task<bool> CanViewCreditAsync(string ownerId, CancellationToken ct)
    {
        var viewer = app.Config.AzureCredit?.Viewer;
        if (string.IsNullOrEmpty(viewer)) return false;
        var user = await app.Db.OneAsync("SELECT uid FROM users WHERE id=$1 AND enabled", [ownerId], ct);
        return user.Text("uid") is { Length: > 0 } uid && viewer == $"authentik:{uid}";
    }

    private async Task<JsonObject> CreditAsync(HttpContext context, CancellationToken ct)
    {
        if (!await CanViewCreditAsync(context.OwnerId(), ct)) throw NotFound();
        ct.ThrowIfCancellationRequested();
        Task<JsonObject> lookup;
        lock (creditLock)
        {
            if (creditLookup == null || app.Now >= creditExpires)
            {
                creditExpires = DateTimeOffset.MaxValue;
                creditLookup = RefreshAsync();
            }
            lookup = creditLookup;
        }
        // A closed tab must not cancel a subscription lookup shared by other tabs.
        try { return await lookup.WaitAsync(ct); }
        catch (AppError error) when (error.Status == 429)
        {
            // A cached rejection must not restart the original Retry-After delay on every click.
            DateTimeOffset until;
            lock (creditLock) until = creditLookup == lookup ? creditExpires : app.Now;
            var remaining = (int)Math.Clamp(Math.Ceiling((until - app.Now).TotalSeconds), 1, int.MaxValue);
            throw new AppError(429, error.Code, $"Azure Cost Management rate limit reached. Retry after {until:u}.", remaining);
        }
    }

    private async Task<JsonObject> RefreshAsync()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(12), app.Clock);
        var ttl = TimeSpan.FromMinutes(5);
        try
        {
            var result = await FetchCreditAsync(deadline.Token).WaitAsync(deadline.Token);
            ttl = TimeSpan.FromHours(1);
            return result;
        }
        catch (Exception ex)
        {
            if (deadline.IsCancellationRequested) throw new AppError(504, "timeout", "The Azure credit lookup timed out");
            if (ex is not AppError error) throw CreditUnavailable("Could not retrieve Azure Cost Management data");
            if (error.RetryAfter > ttl.TotalSeconds) ttl = TimeSpan.FromSeconds(error.RetryAfter.Value);
            throw;
        }
        finally
        {
            lock (creditLock) creditExpires = app.Now + ttl;
        }
    }

    private async Task<JsonObject> FetchCreditAsync(CancellationToken ct)
    {
        var settings = app.Config.AzureCredit;
        if (settings == null || settings.MonthlyUsd <= 0 || settings.MonthlyUsd % 0.01m != 0 ||
            !GuidId(settings.SubscriptionId) || !GuidId(settings.TenantId) || !GuidId(settings.ClientId) ||
            string.IsNullOrWhiteSpace(settings.ClientSecret) || settings.ClientSecret.Trim() == app.Config.Azure?.ApiKey)
            throw new AppError(503, "credit_configuration",
                "Check the monthly USD credit, subscription and separate billing service principal");

        var token = await AuthorizeAsync(settings.TenantId, settings.ClientId, settings.ClientSecret.Trim(), billing: true, ct);
        var body = J.Object(new
        {
            type = "ActualCost",
            timeframe = "BillingMonthToDate",
            dataset = new
            {
                granularity = "None",
                aggregation = new { totalCost = new { name = "PreTaxCost", function = "Sum" } }
            }
        });
        using var request = new HttpRequestMessage(HttpMethod.Post,
            $"https://management.azure.com/subscriptions/{settings.SubscriptionId}/providers/Microsoft.CostManagement/query?api-version=2026-06-01")
        {
            Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json")
        };
        request.Headers.Authorization = token;
        request.Headers.Add("ClientType", "AgentAutomation");
        ct.ThrowIfCancellationRequested();
        using var response = await app.SendAsync(request, ct);
        if (response.StatusCode == HttpStatusCode.NoContent) throw NoCosts();
        if (response.StatusCode == HttpStatusCode.TooManyRequests)
            throw new AppError(429, "rate_limited", "Azure Cost Management rate limit reached", RetrySeconds(response, app.Now));
        if (response.StatusCode != HttpStatusCode.OK)
            throw CreditUnavailable($"Azure Cost Management rejected the request (HTTP {(int)response.StatusCode})");
        var usedUsd = TotalUsd(await ProviderHttp.ReadJsonAsync(response, ct, 64 * 1024));
        return J.Object(new
        {
            settings.MonthlyUsd,
            usedUsd,
            remainingUsd = Math.Max(0, settings.MonthlyUsd - usedUsd),
            checkedAt = app.Now.Iso()
        });
    }

    private static AppError CreditUnavailable(string message) => new(502, "credit_unavailable", message);
    private static AppError NoCosts() => CreditUnavailable("Azure has not reported costs for this billing period yet");

    private static decimal TotalUsd(JsonObject document)
    {
        static AppError Incomplete() => CreditUnavailable("Azure Cost Management returned incomplete cost data");
        static AppError Ambiguous() => CreditUnavailable("Azure Cost Management did not report a single subscription total in USD");
        if (document["properties"] is not JsonObject properties || properties["nextLink"] != null ||
            properties["columns"] is not JsonArray columns || properties["rows"] is not JsonArray rows) throw Incomplete();
        if (rows.Count == 0) throw NoCosts();
        if (rows.Count != 1 || rows[0] is not JsonArray row || row.Count != columns.Count) throw Ambiguous();
        var values = new Dictionary<string, JsonNode?>(StringComparer.Ordinal);
        for (var index = 0; index < columns.Count; index++)
        {
            if (columns[index] is not JsonObject column || column["name"] is not JsonValue raw ||
                !raw.TryGetValue<string>(out var name) || name.Length == 0) throw Incomplete();
            if (name is "PreTaxCost" or "totalCost") name = "Cost";
            if (!values.TryAdd(name, row[index])) throw Ambiguous();
        }
        if (values.GetValueOrDefault("Currency") is not JsonValue currency || !currency.TryGetValue<string>(out var unit) ||
            unit != "USD" || values.GetValueOrDefault("Cost") is not JsonValue cost ||
            !cost.TryGetValue<decimal>(out var total) || total < 0) throw Ambiguous();
        return total;
    }
}
