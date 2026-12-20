namespace AgentAutomation;

internal sealed class Agents(App app) : IAgents
{
    public void Map(RouteGroupBuilder api) => new AgentChat(app).Map(api);
    public Task<JsonNode?> RunAsync(RunContext ctx, JsonObject step) => ExecuteAsync(ctx, step, []);
    public Task<ModelBudget> DirectSearchBudgetAsync(RunContext ctx, JsonObject model) => AgentBudget.DirectSearchAsync(ctx, model);

    private static AppError Timeout() => new(422, "agent_timeout", "Agent execution time limit reached");

    private async Task<JsonNode?> ExecuteAsync(RunContext ctx, JsonObject step, AgentProfile[] parents,
        AgentBudget? parentBudget = null, AgentProfile? selected = null)
    {
        ctx.Ct.ThrowIfCancellationRequested();
        var started = app.Clock.GetTimestamp();
        var key = AgentState.Key(ctx.Key);
        var profile = selected ?? await AgentProfile.LoadAsync(ctx, step);
        var raw = await ctx.LoadAsync(key);
        var restored = raw is null ? null : AgentState.Restore(raw, profile);
        var previous = restored?.ElapsedMs ?? 0;
        long Elapsed() => previous + (long)Math.Round(app.Clock.GetElapsedTime(started).TotalMilliseconds);
        var remaining = profile.Agent.Int("timeoutSeconds") * 1000L - Elapsed();
        if (remaining <= 0) throw Timeout();
        using var deadline = new CancellationTokenSource(TimeSpan.FromMilliseconds(remaining), app.Clock);
        using var combined = CancellationTokenSource.CreateLinkedTokenSource(ctx.Ct, deadline.Token);
        var active = ctx with { Ct = combined.Token };
        try
        {
            var budget = await AgentBudget.ForAsync(active, profile, parentBudget);
            var policy = await AgentPolicy.DiscoverAsync(active, profile, parents, step.Text("webSearch")).WaitAsync(active.Ct);
            active.Ct.ThrowIfCancellationRequested();
            var state = restored ?? await AgentState.InitializeAsync(active, step, profile, parents);
            Task SaveAsync()
            {
                active.Ct.ThrowIfCancellationRequested();
                state.ElapsedMs = checked((int)Elapsed());
                var snapshot = J.Object(state);
                Schema.Safe(snapshot);
                return AgentBudget.PersistAsync(active, () => active.SaveAsync(key, snapshot));
            }
            if (restored is null)
            {
                await SaveAsync();
                await active.EventAsync("agent", "Agent initialized", profile.Versions().With(new { state.Model, ctx.Key }));
            }
            try
            {
                return await LoopAsync(active, step, [.. parents, profile], budget, policy, state, SaveAsync);
            }
            catch (Exception error) when (error is Suspension or AppError { Retryable: true })
            {
                // Charge active work, not time spent waiting for approval or another retry.
                await SaveAsync();
                throw;
            }
        }
        catch
        {
            ctx.Ct.ThrowIfCancellationRequested();
            if (deadline.IsCancellationRequested) throw Timeout();
            throw;
        }
    }

    private async Task<JsonNode?> LoopAsync(RunContext ctx, JsonObject step, AgentProfile[] lineage,
        AgentBudget budget, AgentPolicy policy, AgentState state, Func<Task> save)
    {
        var profile = lineage[^1];
        var reasoning = step.Text("reasoning") ?? (step["model"] is null ? profile.Agent.Text("reasoning") : null);
        while (true)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            if (state.Pending is not { } batch)
            {
                await AgentTurn.GenerateAsync(ctx, state, profile, policy, reasoning, budget, lineage.Length == 1, save);
                continue;
            }
            var turn = $"{ctx.Key}:turn:{state.Turn}";
            await budget.RecordAsync(ctx, turn, batch.Usage, batch.Tokens);
            var left = budget.Remaining();
            if (left.Tokens < 0) throw AgentBudget.Exhausted("token");
            if (left.Tools < 0) throw AgentBudget.Exhausted("tool call");
            if (batch.Calls.Count == 0)
            {
                var answer = profile.ParseOutput(batch.Text);
                ctx.Ct.ThrowIfCancellationRequested();
                if (state.ConversationId is not null) await AgentChat.FinishAsync(ctx, state.ConversationId, batch.Text);
                return answer;
            }
            if (left.Turns < 1) throw AgentBudget.Exhausted("turn");
            if (left.Tokens == 0) throw AgentBudget.Exhausted("token");
            var calls = batch.Calls.OfType<JsonObject>().Select(c => policy.Bind(c, state.Model)).ToArray();
            if (calls.Count(call => AgentPolicy.IsSearch(call.Str("name"))) > 1) throw AgentBudget.Exhausted("web search");
            for (var index = batch.Results.Count; index < calls.Length; index++)
            {
                ctx.Ct.ThrowIfCancellationRequested();
                var available = budget.Remaining();
                if (available.Turns < 1) throw AgentBudget.Exhausted("turn");
                if (available.Tokens < 1) throw AgentBudget.Exhausted("token");
                var child = ctx with { Key = $"{turn}:call:{index}" };
                var result = await DispatchAsync(child, calls[index], lineage, budget, policy, state.Model);
                ctx.Ct.ThrowIfCancellationRequested();
                batch.Results.Add(J.Object(new
                {
                    role = "tool",
                    callId = batch.Calls[index].Str("id"),
                    content = AgentInput.ToolText(result)
                }));
                await save();
            }
            state.CompleteTurn();
            await save();
        }
    }

    private async Task<JsonNode?> DispatchAsync(RunContext ctx, JsonObject call, AgentProfile[] lineage,
        AgentBudget budget, AgentPolicy policy, JsonObject model)
    {
        await AgentProfile.AssertCurrentAsync(ctx, lineage);
        var name = call.Str("name");
        if (name == AgentPolicy.Delegate) return await DelegateAsync(ctx, call, lineage, budget, policy.WebSearch);
        if (AgentPolicy.IsSearch(name))
            ctx = ctx with { ActiveModel = model.Copy(), ModelBudget = await budget.SearchAsync(ctx, model) };
        return await app.Tools.InvokeAsync(ctx, call, policy.Grants).WaitAsync(ctx.Ct);
    }

    private async Task<JsonNode?> DelegateAsync(RunContext ctx, JsonObject call, AgentProfile[] lineage,
        AgentBudget budget, string webSearch)
    {
        var input = call.Obj("input");
        var agentId = input.Str("agentId");
        if (lineage.Any(p => p.Id == agentId || !p.Agent.Strings("delegates").Contains(agentId))) throw Forbidden();
        var step = input.With(new { kind = "agent", id = "delegate", session = "fresh", webSearch });
        var child = await AgentProfile.LoadAsync(ctx, step);
        if (child.Model is null) throw Invalid("Select an AI provider and model for the delegated agent");
        if (call.Bool("approval"))
        {
            var details = child.Versions().With(new
            {
                effect = "communicate",
                input,
                name = child.Agent.Str("name"),
                child.Model,
                child.Fallback,
                parents = lineage.Select(p => p.Versions())
            });
            if (webSearch != "off") details["webSearch"] = webSearch;
            await ctx.ApproveAsync($"delegate:{ctx.Key}", AgentPolicy.Delegate, details);
        }
        await AgentProfile.AssertCurrentAsync(ctx, [.. lineage, child]);
        await ctx.EventAsync("delegate", "Invoking an authorized agent", J.Object(new { agentId, ctx.Key }));
        return await ExecuteAsync(ctx, step, lineage, budget, child);
    }
}
