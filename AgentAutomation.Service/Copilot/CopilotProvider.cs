using System.Text.RegularExpressions;
using Microsoft.Copilot;
using Microsoft.Copilot.Rpc;

#pragma warning disable MCPSDK001 // Pinned SDK model catalog, history import and selection APIs.
namespace AgentAutomation;

internal sealed class CopilotProvider(App app) : ICopilot
{
    private readonly GitHubGrants grants = new(app);

    public void Map(RouteGroupBuilder api)
    {
        api.MapPost("/connections/{id}/device", (HttpContext ctx, string id, CancellationToken ct) =>
            grants.DeviceAsync(ctx, id, false, ct));
        api.MapPost("/connections/{id}/poll", (HttpContext ctx, string id, CancellationToken ct) =>
            grants.DeviceAsync(ctx, id, true, ct));
    }

    public Task DisconnectAsync(Connection connection, CancellationToken ct) => grants.DisconnectAsync(connection, ct);

    private async Task<T> WithClientAsync<T>(Connection connection,
        Func<CopilotClient, string, string, CopilotJournal, Task<T>> work, CancellationToken ct)
    {
        if (connection.Status is "authorization" or "disconnecting" or "disconnected")
            throw Authorization("Reauthorize GitHub Copilot");
        var token = await grants.TokenAsync(connection, ct);
        try
        {
            return await CopilotRuntime.RunAsync(connection.Credentials.Str("clientId"),
                (client, home, journal) => work(client, token, home, journal), ct);
        }
        catch (Exception error)
        {
            ct.ThrowIfCancellationRequested();
            var failure = CopilotRuntime.Failure(error);
            if (failure.Code == "authorization_required") await app.Connections.StatusAsync(connection, "authorization", ct);
            throw failure;
        }
    }

    internal static JsonArray Catalog(IEnumerable<Model> models)
    {
        JsonArray result = [];
        foreach (var group in models.GroupBy(m => m.Id))
        {
            if (group.Count() != 1) continue;
            var model = group.First();
            var id = model.Id;
            if (string.IsNullOrEmpty(id) || !Regex.IsMatch(id, @"\A[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,119}\z") ||
                id.ToLowerInvariant() is "auto" or "fusion" or "balance" or "hydrafusion" or "hydrafusion-max" ||
                model.Utility == true || model.CustomModel != null || model.Provider != null && model.Provider.Kind != ModelProviderKind.Copilot ||
                model.WarningText != null || model.WarningMessages?.Count > 0 || model.Policy != null && model.Policy.State != ModelPolicyState.Enabled ||
                model.Capabilities?.Limits is not { MaxContextWindowTokens: > 0, MaxOutputTokens: > 0 and <= int.MaxValue } limits)
                continue;
            var supports = model.Capabilities.Supports;
            var efforts = supports?.ReasoningEffort == true ? model.SupportedReasoningEfforts ?? [] : [];
            var item = J.Object(new
            {
                id,
                name = model.Name is { Length: > 0 and <= 120 } label && !label.Any(c => char.IsControl(c) || c is '<' or '>') ? label : id,
                reasoning = efforts.Where(e => e is "minimal" or "low" or "medium" or "high" or "xhigh").Distinct(),
                maxTokens = limits.MaxOutputTokens,
                tools = supports?.ToolCalls == true,
                structured = false
            });
            if (model.Billing?.Multiplier is >= 0 and var multiplier && double.IsFinite(multiplier))
                item["multiplier"] = multiplier;
            result.Add(item);
        }
        if (result.Count == 0) throw Unsupported("No eligible Copilot models. Check your plan and organization policy");
        return result;
    }

    private static async Task<JsonArray> ModelsAsync(CopilotClient client, string token, CancellationToken ct) =>
        Catalog((await client.Rpc.Models.ListAsync(new() { GitHubToken = token, IncludeUtilityModels = false }, ct)).Models);

    public Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct) =>
        WithClientAsync(connection, async (client, token, _, _) =>
        {
            var catalog = await ModelsAsync(client, token, ct);
            await grants.VerifyCurrentAsync(connection, token, ct);
            return catalog;
        }, ct);

    internal static int Select(JsonArray catalog, ModelRequest request, CopilotProposals proposals)
    {
        var model = catalog.FirstOrDefault(item => item.Text("id") == request.Model)
            ?? throw Unsupported("The selected model is not available on this connection");
        if (request.Reasoning != null && !model.Strings("reasoning").Contains(request.Reasoning))
            throw Unsupported("The selected model does not offer this reasoning effort");
        if (proposals.RequiresTools && !model.Bool("tools")) throw Unsupported("The selected model does not support tools");
        return Math.Min(request.MaxTokens, model.Int("maxTokens"));
    }

    public async Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct)
    {
        if (request.OutputSchema != null) throw Unsupported("Use a structured-output Azure deployment for JSON Schema responses");
        if (request.MaxTokens < 1) throw Invalid("Invalid token budget");
        var turn = new CopilotTurn(request, app.Clock);
        var proposals = turn.Proposals;
        try
        {
            return await WithClientAsync(request.Connection, async (client, token, home, journal) =>
            {
                var maxTokens = Select(await ModelsAsync(client, token, ct), request, proposals);
                await CopilotRuntime.VerifyPolicyAsync(client, token, ct);
                var options = CopilotRuntime.SessionOptions(request, token, home, journal, maxTokens, proposals);
                await using var session = await client.CreateSessionAsync(options, ct);
                await CopilotRuntime.RestrictAsync(session, request, ct);
                if (proposals.History.Count > 0)
                    await session.Rpc.History.ImportConversationAsync(proposals.History, ct);
                await grants.VerifyCurrentAsync(request.Connection, token, ct);

                // An empty batch continues the imported exchange without inventing a new instruction.
                Task Send(CancellationToken cancel) => proposals.Prompt is { } prompt
                    ? session.SendAsync(new MessageOptions
                    {
                        Prompt = prompt,
                        MaxToolTurns = 1,
                        Source = MessageSource.Automation(Guid.NewGuid().ToString())
                    }, cancel)
                    : session.Rpc.SendMessagesAsync(new SendMessagesRequest { Messages = [], Wait = true, MaxToolTurns = 1 }, cancel);
                async Task Confirm(CancellationToken cancel) =>
                    CopilotRuntime.Exact(await session.Rpc.Model.GetCurrentAsync(cancel), request);
                using var subscription = session.On<SessionEvent>(turn.Observe);
                return await turn.RunAsync(session.SessionId, maxTokens, Send, Confirm, ct);
            }, ct);
        }
        catch (Exception error) when (turn.HasUsage)
        {
            var safe = ct.IsCancellationRequested ? new AppError(409, "cancelled", "Model request cancelled") : CopilotRuntime.Failure(error);
            throw new ModelFailure(safe, turn.Usage(0));
        }
    }
}
