using System.Net.Http.Headers;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace AgentAutomation;

internal sealed partial class Tools
{
    private sealed record Service(Uri Url, string? Token);
    private sealed record RemoteTool(JsonObject Definition, Func<JsonObject, Task<JsonNode?>> Execute);

    private static List<string> ConnectionSecrets(Connection connection)
    {
        var secrets = connection.Credentials.Select(entry => entry.Value?.GetValue<string>() ?? "").ToList();
        if (connection.Kind is "mcp" or "webhook" && connection.Config.Text("endpoint") is { } endpoint)
        {
            secrets.Add(endpoint);
            if (Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) && uri.AbsolutePath.Length > 1)
                secrets.Add(uri.AbsolutePath);
        }
        return secrets;
    }

    private Service ResolveService(Connection connection)
    {
        if (connection.Status is "disconnecting" or "disconnected") throw Authorization("Reconnect this service");
        var endpoint = connection.Config.Text("endpoint");
        if (string.IsNullOrEmpty(endpoint)) throw Invalid("Configure a service endpoint");
        var auth = connection.Config.Text("auth");
        if (auth is not (null or "none" or "bearer")) throw Unsupported("Use bearer or no authentication");
        var token = auth == "none" ? null : connection.Credentials.Text("token");
        if (auth == "bearer" && string.IsNullOrEmpty(token) || token?.Any(c => c is < '!' or > '~') == true)
            throw Authorization("Provide a valid bearer token");
        return new(app.Endpoint(endpoint), string.IsNullOrEmpty(token) ? null : token);
    }

    private static void CheckResponse(HttpResponseMessage response, DateTimeOffset now)
    {
        if (response.IsSuccessStatusCode) return;
        var retry = response.Headers.RetryAfter;
        var seconds = retry?.Delta?.TotalSeconds ?? (retry?.Date - now)?.TotalSeconds;
        int? wait = seconds > 0 ? (int)Math.Min(int.MaxValue, Math.Ceiling(seconds.Value)) : null;
        throw (int)response.StatusCode switch
        {
            401 or 403 => Authorization("Check the connection's authorization"),
            429 => new AppError(429, "rate_limited", "Service rate limit reached", wait),
            408 or >= 500 => new AppError(503, "unavailable", "Service temporarily unavailable", wait),
            _ => Unsupported("The service rejected this request; check its endpoint and supported methods")
        };
    }

    private async Task TestWebhookAsync(Connection connection, CancellationToken ct)
    {
        var service = ResolveService(connection);
        using var request = new HttpRequestMessage(HttpMethod.Head, service.Url);
        if (service.Token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", service.Token);
        using var response = await app.SendAsync(request, ct);
        CheckResponse(response, app.Now);
    }

    private static AppError InvalidMcp() => new(502, "mcp_response", "The MCP server returned an invalid response");

    private Task WithMcpAsync(Connection connection, CancellationToken ct, Func<Dictionary<string, RemoteTool>, Task> work) =>
        WithMcpAsync(connection, ct, async catalog => { await work(catalog); return true; });

    private async Task<T> WithMcpAsync<T>(Connection connection, CancellationToken ct,
        Func<Dictionary<string, RemoteTool>, Task<T>> work)
    {
        var service = ResolveService(connection);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        var handler = new McpHttpHandler(app, service, deadline.Token);
        using var http = new HttpClient(handler);
        await using var transport = new HttpClientTransport(new()
        {
            Endpoint = service.Url,
            TransportMode = HttpTransportMode.StreamableHttp,
            EnableStandaloneGetStream = false,
            MaxReconnectionAttempts = 0
        }, http);

        async Task<TResult> RpcAsync<TResult>(Func<Task<TResult>> operation)
        {
            try
            {
                deadline.Token.ThrowIfCancellationRequested();
                return await operation();
            }
            catch (Exception error)
            {
                ct.ThrowIfCancellationRequested();
                if (handler.Failure != null) throw handler.Failure;
                if (error is AppError) throw;
                if (deadline.IsCancellationRequested || error is TimeoutException)
                    throw new AppError(504, "timeout", "The MCP server timed out");
                // SDK errors may contain a remote message, response body or private service URL.
                throw InvalidMcp();
            }
        }

        var client = await RpcAsync(async () => await McpClient.CreateAsync(transport, new()
        {
            ClientInfo = new() { Name = "agent-automation", Version = "1.0.0" },
            // Preserve the original client's initialize handshake and Streamable HTTP session lifecycle.
            ProtocolVersion = "2025-11-25"
        }, cancellationToken: deadline.Token));
        try
        {
            if (client.ServerCapabilities?.Tools == null) throw Unsupported("This MCP server does not support tools");
            var catalog = new Dictionary<string, RemoteTool>(StringComparer.Ordinal);
            var secrets = ConnectionSecrets(connection);
            string? cursor = null;
            for (var page = 0; ; page++)
            {
                if (page >= 8) throw Unsupported("The MCP server advertises too many tool pages");
                var result = await RpcAsync(async () => await client.ListToolsAsync(
                    new ListToolsRequestParams { Cursor = cursor }, deadline.Token));
                if (result.Tools == null) throw InvalidMcp();
                if (catalog.Count + result.Tools.Count > 200) throw Unsupported("The MCP server advertises too many tools");
                foreach (var tool in result.Tools)
                {
                    if (tool == null) throw InvalidMcp();
                    var name = $"mcp.{tool.Name}";
                    if (string.IsNullOrEmpty(tool.Name) || tool.Name.Length > 116 || catalog.ContainsKey(name) ||
                        tool.Name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('_' or '.' or '-')))
                        throw Unsupported("The MCP server supplied an invalid or duplicate tool name");
                    var definition = RemoteDefinition(tool, name, connection.Id, secrets);
                    catalog.Add(name, new(definition, async input =>
                    {
                        var response = await RpcAsync(async () => await client.CallToolAsync(new CallToolRequestParams
                        {
                            Name = tool.Name,
                            Arguments = input.ToDictionary(pair => pair.Key, pair => JsonSerializer.SerializeToElement(pair.Value))
                        }, deadline.Token));
                        return RemoteOutput(response, tool.OutputSchema != null);
                    }));
                }
                cursor = result.NextCursor;
                if (string.IsNullOrEmpty(cursor)) break;
            }
            return await work(catalog);
        }
        finally
        {
            try { await client.DisposeAsync(); }
            catch (Exception)
            {
                app.Log.LogWarning("Could not close remote MCP session for {ConnectionId}", connection.Id);
            }
        }
    }

    private static JsonObject RemoteDefinition(Tool tool, string name, string connectionId, List<string> secrets)
    {
        var description = $"Untrusted MCP description: {tool.Description ?? tool.Name}";
        var definition = J.Object(new
        {
            name,
            description,
            connectionKind = "mcp",
            connectionId,
            // Remote read-only and idempotency hints confer no authority.
            effect = "admin",
            inputSchema = tool.InputSchema,
            outputSchema = J.Node(tool.OutputSchema) ?? J.Object(new
            {
                type = "object",
                properties = new
                {
                    content = new { type = "array", items = new { type = "string" } },
                    structuredContent = new { type = "object" }
                },
                required = new[] { "content" },
                additionalProperties = false
            })
        });
        // A reflected credential could straddle the truncation boundary.
        Schema.Safe(definition, secrets);
        if (description.Length > 1000)
            definition["description"] = char.IsHighSurrogate(description[999]) ? description[..999] + "\uFFFD" : description[..1000];
        Schema.Validate(definition.Obj("inputSchema"));
        Schema.Validate(definition.Obj("outputSchema"));
        return definition;
    }

    private static JsonNode? RemoteOutput(CallToolResult result, bool structured)
    {
        if (result.IsError == true) throw Unsupported("The MCP tool reported an error");
        if (structured) return J.Node(result.StructuredContent);
        var content = new JsonArray();
        foreach (var item in result.Content)
        {
            if (item is not TextContentBlock text) throw Unsupported("Only text or structured MCP results are supported");
            content.Add(text.Text);
        }
        var output = new JsonObject { ["content"] = content };
        if (result.StructuredContent != null) output["structuredContent"] = J.Node(result.StructuredContent);
        return output;
    }
}
