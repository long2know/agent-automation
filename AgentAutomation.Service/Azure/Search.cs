using System.Net;
using System.Net.Http.Headers;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed class Search(App app) : ISearch
{
    internal static string[] Secrets(Connection? connection, SearchOptions settings)
    {
        var values = connection?.Credentials.Select(entry => entry.Value?.GetValue<string>()).OfType<string>() ?? [];
        if (settings.BraveApiKey is { Length: > 0 } key) values = values.Append(key);
        return values.ToArray();
    }

    internal static string Query(string query, string[] secrets)
    {
        if (query.Length > 300 || string.IsNullOrWhiteSpace(query) ||
            query.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029'))
            throw Invalid("Web search needs one short, single-line query");
        var term = query.Trim();
        Schema.Safe(term, secrets);
        return term;
    }

    public async Task<JsonNode?> ExecuteAsync(RunContext ctx, JsonObject call, Connection? connection)
    {
        ctx.Ct.ThrowIfCancellationRequested();
        var settings = app.Config.Search;
        if (!settings.Enabled) throw Forbidden();
        var provider = call.Str("name") switch
        {
            "search.azure" when connection?.Kind == "azure" && connection.Id == call.Text("connectionId") => "azure",
            "search.brave" when !string.IsNullOrEmpty(settings.BraveApiKey) => "brave",
            "search.searxng" when !string.IsNullOrEmpty(settings.Endpoint) => "searxng",
            _ => throw Forbidden()
        };
        if (provider != "azure" && (connection != null || call["connectionId"] != null)) throw Forbidden();
        if (call["input"] is not JsonObject { Count: 1 } input || input["query"] is not JsonValue raw ||
            !raw.TryGetValue<string>(out var term)) throw Invalid("Web search needs one short, single-line query");
        var secrets = Secrets(connection, settings);
        var query = Query(term, secrets);
        try
        {
            JsonObject output;
            if (connection != null)
                output = await HostedAsync(ctx, connection, query, secrets);
            else
            {
                var links = new SearchResults(provider, secrets);
                links.Add(await ExternalAsync(provider == "brave", query, ctx.Ct));
                output = J.Object(new { provider, query, results = links.Items });
            }
            ctx.Ct.ThrowIfCancellationRequested();
            Schema.Safe(output, secrets);
            return output;
        }
        catch (Exception ex)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            // A dispatched search may already have been billed. Never schedule a replay.
            if (ex is not AppError error) throw new AppError(502, "search_failed", "Web search failed", retryable: false);
            Schema.Safe(new JsonArray(error.Code, error.Message), secrets);
            if (!error.Retryable) throw;
            throw new AppError(error.Status, error.Code, error.Message, error.RetryAfter, retryable: false);
        }
    }

    private static async Task<T> AccountingAsync<T>(Func<Task<T>> action)
    {
        try { return await action(); }
        catch (Exception ex) when (ex is not (AppError or OperationCanceledException))
        {
            throw new AppError(500, "search_usage_unavailable", "Could not check or record Azure Web IQ usage");
        }
    }

    private async Task<JsonObject> HostedAsync(RunContext ctx, Connection connection, string query, string[] secrets)
    {
        if (ctx.ActiveModel != null && ctx.ActiveModel.Str("providerId") != connection.Id) throw Forbidden();
        if (connection.Status is "authorization" or "disconnected" or "disconnecting")
            throw Authorization("Reconnect the selected Azure account");
        var config = Schema.Parse("config", connection.Config);
        var deployments = config.Arr("deployments");
        var model = ctx.ActiveModel.Text("model") ?? config.Text("defaultModel") ?? deployments.FirstOrDefault().Text("id");
        if (string.IsNullOrEmpty(model) || !app.Azure.UsesResponses(config.Text("apiMode"), model) ||
            !deployments.Any(item => item.Str("id") == model && item.Bool("tools")))
            throw Unsupported("Azure Web IQ requires a configured, tool-enabled Azure Responses deployment");

        var target = J.Object(new { providerId = connection.Id, model });
        var budget = ctx.ModelBudget ?? await AccountingAsync(() => app.Agents.DirectSearchBudgetAsync(ctx, target));
        // Reserve room for the query and hosted instructions before allocating output tokens.
        var maxTokens = Math.Min(4096, budget.Tokens - AgentBudget.Estimate(query) - 96);
        if (maxTokens < 16) throw AgentBudget.Exhausted("token");
        Task ChargeAsync(JsonObject usage) => AccountingAsync(async () =>
        {
            await budget.ChargeAsync(AgentBudget.Metering(usage, target, secrets));
            return true;
        });
        (JsonObject Output, JsonObject Usage) result;
        try
        {
            result = await app.Azure.SearchAsync(connection, model, query, maxTokens, ctx.Ct);
        }
        catch (ModelFailure failure)
        {
            await ChargeAsync(failure.Usage);
            throw;
        }
        await ChargeAsync(result.Usage);
        return result.Output;
    }

    private async Task ReserveBraveAsync(int limit, CancellationToken ct)
    {
        static AppError Quota() => new(429, "quota", "The monthly Brave Search limit has been reached");
        if (limit < 1) throw Quota();
        var period = app.Now.UtcDateTime.ToString("yyyy-MM", CultureInfo.InvariantCulture);
        JsonObject? reservation;
        try
        {
            // Commit the shared UTC-month attempt before dispatch, including requests that fail.
            reservation = await app.Db.OneAsync("""
                INSERT INTO search_usage(provider,period,attempts) VALUES($1,$2,1)
                ON CONFLICT(provider,period) DO UPDATE SET attempts=search_usage.attempts+1
                WHERE search_usage.attempts < $3 RETURNING attempts
                """, ["brave", period, limit], ct);
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            throw new AppError(503, "search_usage_unavailable", "Cannot check the Brave Search limit; no request sent");
        }
        if (reservation == null) throw Quota();
    }

    private static string Searxng(string endpoint)
    {
        // This origin is configured only by the operator and may be a local Docker service.
        if (!Regex.IsMatch(endpoint, @"\Ahttps?://[^/?#@\\\s]+/?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) ||
            !Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Host.Length == 0)
            throw Invalid("Configure a SearXNG HTTP(S) origin without credentials, path, query or fragment");
        return uri.GetLeftPart(UriPartial.Authority) + "/search?format=json";
    }

    private async Task<JsonArray> ExternalAsync(bool brave, string query, CancellationToken ct)
    {
        var settings = app.Config.Search;
        var endpoint = brave
            ? "https://api.search.brave.com/res/v1/web/search?count=5&result_filter=web&text_decorations=false"
            : Searxng(settings.Endpoint ?? "");
        using var request = new HttpRequestMessage(HttpMethod.Get, endpoint + "&q=" + WebUtility.UrlEncode(query));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (brave)
        {
            if (!AzureProvider.HeaderToken(settings.BraveApiKey)) throw Authorization("Configure a valid Brave Search API key");
            request.Headers.Add("X-Subscription-Token", settings.BraveApiKey);
            await ReserveBraveAsync(settings.BraveMonthlyLimit, ct);
        }
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(12));
        try
        {
            using var response = await app.SendAsync(request, deadline.Token);
            try { AzureProvider.CheckStatus(response); }
            catch (AppError error)
            {
                var service = brave ? "Brave Search" : "SearXNG";
                var hint = error.Code switch
                {
                    "authorization_required" when brave => " Check the Brave API key and Web Search plan access.",
                    "quota" or "rate_limited" => " Check the search quota and request limits.",
                    "unsupported" when brave => " Check the query and Brave Web Search plan access.",
                    _ => ""
                };
                throw new AppError(error.Status, error.Code,
                    $"{service} rejected the search request (HTTP {(int)response.StatusCode}).{hint}", error.RetryAfter, retryable: false);
            }
            var document = await ProviderHttp.ReadJsonAsync(response, deadline.Token, 1024 * 1024);
            var group = brave ? document["web"] as JsonObject : document;
            if (group?["results"] is not JsonArray { Count: <= 1000 } items)
                throw new AppError(502, "search_response",
                    brave ? "Brave Search did not return web results" : "Enable the JSON search format in SearXNG");
            return items;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "Provider timed out");
        }
    }
}
