using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class AzureProvider(App app) : IAzure
{
    // A missing mode predates automatic routing and must keep using Chat Completions.
    public bool UsesResponses(string? mode, string model) =>
        mode == "responses" || mode == "auto" &&
        Regex.IsMatch(model, @"^gpt-(?:6|5\.6)(?:$|[.-])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private sealed record Resource(Uri Origin, string Version, bool Dated, string? Mode, JsonObject[] Deployments)
    {
        public JsonObject? Model(string name) => Deployments.FirstOrDefault(m => m.Str("id") == name);

        public Uri Target(bool responses, string? deployment = null)
        {
            if (responses) return new Uri(Origin, deployment == null ? "/openai/v1/models" : "/openai/v1/responses");
            var path = Dated ? "/openai" : "/openai/v1";
            if (Dated && deployment != null) path += "/deployments/" + Uri.EscapeDataString(deployment);
            path += deployment == null ? "/models" : "/chat/completions";
            if (Version != "v1") path += "?api-version=" + Version;
            return new Uri(Origin, path);
        }
    }

    private Uri Endpoint(Connection connection, string value)
    {
        if (!connection.Managed) return app.Endpoint(value);
        // Operator-managed origins and user-configurable outbound grants are separate.
        if (app.Config.Azure == null || !Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            uri.Scheme != "https" || uri.UserInfo.Length != 0 || uri.Query.Length != 0 ||
            uri.Fragment.Length != 0 || value.Contains('\\') ||
            !Uri.TryCreate(app.Config.Azure.Config.Str("endpoint"), UriKind.Absolute, out var approved) ||
            !approved.GetLeftPart(UriPartial.Authority).Equals(uri.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase))
            throw new AppError(403, "origin_not_allowed", "This service origin has not been approved by the operator");
        return uri;
    }

    private Resource Resolve(Connection connection)
    {
        if (connection.Kind != "azure") throw Invalid("Choose an Azure connection");
        var config = Schema.Parse("config", connection.Config);
        var uri = Endpoint(connection, config.Str("endpoint"));
        var mode = config.Text("apiMode");
        var version = config.Str("apiVersion", "v1");
        var dated = Regex.IsMatch(version, @"^[0-9]{4}-[0-9]{2}-[0-9]{2}(-preview)?\z");
        if (!dated && version is not ("v1" or "preview"))
            throw Invalid("Choose v1, preview or a dated Azure API version");
        var deployments = config.Arr("deployments").OfType<JsonObject>().ToArray();
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var model in deployments)
        {
            var id = model.Str("id");
            if (!Regex.IsMatch(id, @"^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\z") || !names.Add(id))
                throw Invalid("Configure distinct Azure deployment names");
            if (mode == "chat-only") model["tools"] = false;
        }
        if (deployments.Length == 0) throw Invalid("Configure distinct Azure deployment names");
        foreach (var key in new[] { "defaultModel", "memoryModel" })
            if (config.Text(key) is { } selected && !names.Contains(selected))
                throw Invalid("Choose a configured Azure deployment");
        if (uri.AbsolutePath != "/" && (uri.AbsolutePath is not ("/openai/v1" or "/openai/v1/") ||
            dated && names.Any(name => !UsesResponses(mode, name))))
            throw Invalid("Use the Azure resource origin, not a deployment URL");
        return new Resource(uri, version, dated, mode, deployments);
    }

    public async Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct)
    {
        var resource = Resolve(connection);
        var responsesOnly = resource.Deployments.All(m => UsesResponses(resource.Mode, m.Str("id")));
        using var request = new HttpRequestMessage(HttpMethod.Get, resource.Target(responsesOnly));
        await AuthenticateAsync(request, connection, ct);
        using var response = await app.SendAsync(request, ct);
        CheckStatus(response);
        var document = await ProviderHttp.ReadJsonAsync(response, ct);
        // This endpoint lists base models, not deployment aliases. It only verifies access.
        if (document["data"] is not JsonArray models || models.Any(item =>
            item is not JsonObject model || model["id"] is not JsonValue id ||
            !id.TryGetValue<string>(out var name) || name.Length == 0)) throw BadResponse();
        return J.Array(resource.Deployments);
    }

    public async Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct)
    {
        var resource = Resolve(request.Connection);
        var model = resource.Model(request.Model) ?? throw Unsupported("The selected model is not available on this connection");
        if (request.Reasoning != null && !model.Strings("reasoning").Contains(request.Reasoning))
            throw Unsupported("The selected model does not offer this reasoning effort");
        if (!model.Bool("tools"))
        {
            if (request.Tools.Count > 0) throw Unsupported("The selected model does not support tools");
            if (request.Messages.Any(m => m.Str("role") == "tool" || m.Arr("calls").Count != 0))
                throw Unsupported("The selected deployment does not support tool history");
        }
        if (request.OutputSchema != null && !model.Bool("structured"))
            throw Unsupported("The selected model does not support structured output");
        var limit = TokenLimit(model, request.MaxTokens);
        var responses = UsesResponses(resource.Mode, request.Model);
        var (body, names) = AzureRequests.Generate(request, limit, responses);
        var (answer, usage) = await StreamAsync(resource.Target(responses, request.Model), request.Connection, model,
            limit, body, stream => stream.ReadAnswerAsync(request, names, responses), ct);
        return new ModelAnswer(answer.Text, answer.Calls, usage);
    }

    public async Task<(JsonObject Output, JsonObject Usage)> SearchAsync(Connection connection, string model,
        string query, int maxTokens, CancellationToken ct)
    {
        var resource = Resolve(connection);
        var deployment = resource.Model(model);
        if (deployment == null || !deployment.Bool("tools") || !UsesResponses(resource.Mode, model))
            throw Unsupported("Azure web search requires a configured Responses deployment with tools enabled");
        var limit = TokenLimit(deployment, maxTokens);
        var secrets = Search.Secrets(connection, app.Config.Search);
        var term = Search.Query(query, secrets);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(180));
        try
        {
            return await StreamAsync(resource.Target(true, model), connection, deployment, limit,
                AzureRequests.Search(model, term, limit), stream => stream.ReadSearchAsync(term, secrets), timeout.Token);
        }
        catch (ModelFailure failure) when (timeout.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            throw new ModelFailure(new AppError(504, "timeout", "Provider timed out"), failure.Usage);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new AppError(504, "timeout", "Provider timed out");
        }
    }

    private static int TokenLimit(JsonObject model, int budget)
    {
        if (budget < 1) throw Invalid("Invalid token budget");
        return (int)Math.Min(budget, model.Long("maxTokens", budget));
    }

    private async Task<(T Answer, JsonObject Usage)> StreamAsync<T>(Uri target, Connection connection,
        JsonObject model, int maxTokens, JsonObject body, Func<AzureStream, Task<T>> read, CancellationToken ct)
    {
        var started = app.Clock.GetTimestamp();
        using var request = new HttpRequestMessage(HttpMethod.Post, target)
        {
            Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json")
        };
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        await AuthenticateAsync(request, connection, ct);
        using var response = await app.SendAsync(request, ct);
        await CheckModelStatusAsync(response, ct);
        var stream = new AzureStream(response, ct);
        JsonObject Meter(int calls) => stream.Usage(connection.Id, model, calls, app.Clock.GetElapsedTime(started));
        try
        {
            var answer = await read(stream);
            ct.ThrowIfCancellationRequested();
            if (stream.OutputTokens > maxTokens) throw Unsupported("Azure exceeded the requested output budget");
            return (answer, Meter(stream.ToolCalls));
        }
        catch (Exception ex)
        {
            // Preserve billable counts even when the terminal proposal cannot be trusted.
            if (stream.HasUsage)
            {
                var error = ct.IsCancellationRequested ? new AppError(409, "cancelled", "Model request cancelled")
                    : ex as AppError ?? BadResponse();
                throw new ModelFailure(error, Meter(0));
            }
            ct.ThrowIfCancellationRequested();
            if (ex is AppError) throw;
            throw BadResponse();
        }
    }

    private static async Task CheckModelStatusAsync(HttpResponseMessage response, CancellationToken ct)
    {
        try { CheckStatus(response); }
        catch (AppError error) when (error.Code == "unsupported")
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(2));
            JsonObject? body;
            try
            {
                var bytes = await ProviderHttp.ReadBytesAsync(response, deadline.Token, 16 * 1024);
                body = JsonNode.Parse(bytes, documentOptions: new() { MaxDepth = 16, AllowDuplicateProperties = false }) as JsonObject;
            }
            catch (Exception ex) when (ex is JsonException or IOException or HttpRequestException or
                OperationCanceledException or AppError { Code: "provider_response" })
            {
                ct.ThrowIfCancellationRequested();
                throw Rejection(null, (int)response.StatusCode);
            }
            throw Rejection(body?["error"] as JsonObject ?? body, (int)response.StatusCode);
        }
    }

    // Never forward the provider's message, which can echo prompts, tool arguments or credentials.
    internal static AppError Rejection(JsonObject? error, int? status = null)
    {
        var code = (error?["code"] ?? error?["type"])?.ToString().ToLowerInvariant();
        var parameter = error?["param"]?.ToString();
        var hint = code switch
        {
            "invalid_function_parameters" => "Azure could not validate the tool's input schema.",
            "deploymentnotfound" or "model_not_found" => "Check the deployment name and Azure endpoint.",
            "context_length_exceeded" => "The conversation exceeds the model's context limit.",
            "content_filter" or "content_policy_violation" => "Azure's content filter declined the request.",
            "invalid_json_schema" => "Check the structured output schema.",
            _ when parameter is "tools" or "tool_choice" or "parallel_tool_calls" ||
                parameter?.StartsWith("tools[", StringComparison.Ordinal) == true ||
                parameter?.StartsWith("tools.", StringComparison.Ordinal) == true =>
                "Check the tool definition and the deployment's function calling support.",
            _ => "Check the deployment and its supported capabilities."
        };
        var detail = status == null ? "" : $" (HTTP {status})";
        return Unsupported($"Azure OpenAI rejected the request{detail}. {hint}");
    }

    private static int RetrySeconds(HttpResponseMessage response, DateTimeOffset now)
    {
        // Multiple Azure quotas can be exhausted at once. Respect the longest delay.
        var seconds = response.Headers.RetryAfter?.Delta?.TotalSeconds ??
            (response.Headers.RetryAfter?.Date - now)?.TotalSeconds ?? 0;
        foreach (var (name, values) in response.Headers.NonValidated)
        {
            const StringComparison comparison = StringComparison.OrdinalIgnoreCase;
            var milliseconds = name.Equals("retry-after-ms", comparison) || name.Equals("x-ms-retry-after-ms", comparison);
            if (!milliseconds && !name.Equals("Retry-After", comparison) &&
                !name.Equals("x-ms-ratelimit-microsoft.consumption-retry-after", comparison) &&
                !(name.StartsWith("x-ms-ratelimit-microsoft.costmanagement-", comparison) && name.EndsWith("-retry-after", comparison)))
                continue;
            foreach (var value in values)
                if (double.TryParse(value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var delay) && double.IsFinite(delay))
                    seconds = Math.Max(seconds, milliseconds ? delay / 1000 : delay);
        }
        return (int)Math.Clamp(Math.Ceiling(seconds), 0, int.MaxValue);
    }

    internal static void CheckStatus(HttpResponseMessage response)
    {
        if (response.IsSuccessStatusCode) return;
        var now = DateTimeOffset.UtcNow;
        var seconds = RetrySeconds(response, now);
        if (response.Headers.TryGetValues("x-ratelimit-remaining", out var remaining) && remaining.FirstOrDefault() == "0")
        {
            if (response.Headers.TryGetValues("x-ratelimit-reset", out var reset) &&
                long.TryParse(reset.FirstOrDefault(), NumberStyles.None, CultureInfo.InvariantCulture, out var timestamp))
                seconds = (int)Math.Clamp(timestamp - now.ToUnixTimeSeconds(), seconds, int.MaxValue);
            if (response.StatusCode == System.Net.HttpStatusCode.Forbidden && seconds <= 0)
                throw new AppError(429, "rate_limited", "Provider rate limit reached");
        }
        if (seconds > 0)
            response.Headers.RetryAfter = new RetryConditionHeaderValue(TimeSpan.FromSeconds(seconds));
        ProviderHttp.Check(response);
    }
}
