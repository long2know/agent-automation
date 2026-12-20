namespace AgentAutomation.Tests;

public sealed partial class AgentsTests
{
    private sealed class Provider(Func<ModelRequest, CancellationToken, Task<ModelAnswer>> generate) : IProvider
    {
        public List<ModelRequest> Requests { get; } = [];
        public Task<JsonArray> ModelsAsync(Connection connection, CancellationToken ct) =>
            throw new InvalidOperationException("Unexpected model discovery");

        public Task<ModelAnswer> GenerateAsync(ModelRequest request, CancellationToken ct)
        {
            Requests.Add(request);
            return generate(request, ct);
        }
    }

    private static Provider Mock(TestApp test, Func<ModelRequest, CancellationToken, Task<ModelAnswer>> generate)
    {
        var provider = new Provider(generate);
        test.App.Providers = provider;
        return provider;
    }

    private static ModelAnswer Answer(ModelRequest request, string text, params JsonObject[] calls) =>
        new(text, J.Array(calls), J.Object(new
        {
            providerId = request.Connection.Id,
            request.Model,
            inputTokens = 75,
            outputTokens = 15,
            cachedTokens = 10,
            toolCalls = calls.Length,
            durationMs = 25
        }));

    private static JsonObject Call(string id, string name, object input) => J.Object(new { id, name, input });

    private static async Task<JsonObject> SendAsync(TestApp test, HttpMethod method, string path,
        JsonObject? input = null, int status = 200, string uid = "alice")
    {
        using var response = await test.SendAsync(method, "/api" + path, input, uid);
        Assert.Equal(status, (int)response.StatusCode);
        if (status >= 400 || status == 204) return new JsonObject();
        return Assert.IsType<JsonObject>(JsonNode.Parse(await response.Content.ReadAsStringAsync()));
    }

    private static async Task<JsonObject> RowAsync(Db db, string sql, params object?[] args) =>
        Assert.Single(await db.QueryAsync(sql, args));

    private static Task StoreKeyAsync(Scenario f, string key)
    {
        var providerId = f.Model.Str("providerId");
        var sealedValue = f.Ctx.App.Vault.Seal($"connection:{f.Ctx.OwnerId}:{providerId}", J.Object(new { apiKey = key }));
        return f.Db.ExecuteAsync("INSERT INTO credentials(connection_id,ciphertext) VALUES($1,$2)", [providerId, sealedValue]);
    }

    private sealed record Scenario(RunContext Ctx, JsonObject Step, JsonObject Agent, JsonObject Model)
    {
        public string Id => Step.Str("agentId");
        public Db Db => Ctx.App.Db;
        public Task<JsonNode?> RunAsync(string key = "review", JsonObject? step = null) =>
            Ctx.App.Agents.RunAsync(Ctx with { Key = key }, step ?? Step);

        public Task ConfigureAsync(object changes) => Db.ExecuteAsync("UPDATE agents SET config=$2,version=version+1 WHERE id=$1",
            [Id, Agent.With(changes)]);
    }

    private static async Task<Scenario> LeaseAsync(TestApp test, object? overrides = null, int maxTokens = 64_000, int userLimit = 64_000)
    {
        var db = test.App.Db;
        var providerId = Guid.NewGuid().ToString();
        var model = J.Object(new { providerId, model = "member" });
        var settings = J.Object(new { model, tokenLimit = userLimit });
        var owner = await RowAsync(db, "INSERT INTO users(uid,name,settings) VALUES('alice','Test alice',$1) RETURNING id", settings);
        var ownerId = owner.Str("id");
        var connection = J.Object(new
        {
            apiMode = "responses",
            endpoint = "https://models.example.test",
            deployments = new[] { new { id = "member", tools = true }, new { id = "backup", tools = false } }
        });
        await db.ExecuteAsync("""
            INSERT INTO connections(id,owner_id,name,kind,status,config) VALUES($1,$2,'Model','azure','connected',$3)
            """, [providerId, ownerId, connection]);
        var config = J.Object(new { name = "Assistant", instructions = "Be precise." });
        var agent = Schema.Parse("agent", overrides is null ? config : config.With(overrides));
        var definition = await RowAsync(db, "INSERT INTO agents(owner_id,config) VALUES($1,$2) RETURNING id", ownerId, agent);
        var step = J.Object(new { id = "review", kind = "agent", agentId = definition.Str("id"), prompt = "Hello", session = "fresh" });
        var spec = Schema.Parse("automation", J.Object(new { name = "Review", type = "agent", maxTokens, steps = new[] { step } }));
        var leaseToken = Guid.NewGuid().ToString();
        var run = await RowAsync(db, """
            INSERT INTO executions(owner_id,spec,source,status,lease_token,lease_until)
            VALUES($1,$2,'manual','running',$3,$4) RETURNING id,name,owner_id AS "ownerId",source,status
            """, ownerId, spec, leaseToken, DateTimeOffset.UtcNow.AddMinutes(5));
        var ctx = new RunContext(test.App, run.With(new { spec, leaseToken, ancestry = Array.Empty<string>() }), "review", default);
        return new(ctx, step, agent, model);
    }

    [Fact]
    public async Task ReplayPreservesDeltasAndUnknownUsageWithoutCallingTheProviderTwice()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test);
        var mock = Mock(test, async (request, _) =>
        {
            await request.Delta("Hel");
            await request.Delta("lo");
            return new ModelAnswer("Hello", [], f.Model.With(new { durationMs = 25, toolCalls = 0 }));
        });
        Assert.Equal("Hello", (await f.RunAsync())?.ToString());
        Assert.Equal("Hello", (await f.RunAsync())?.ToString());
        var request = Assert.Single(mock.Requests);
        Assert.Equal("member", request.Model);
        Assert.Empty(request.Tools);
        var deltas = await f.Db.QueryAsync("SELECT message FROM execution_events WHERE type='delta' ORDER BY id");
        Assert.Equal(["Hel", "lo"], deltas.Select(d => d.Str("message")));
        var usage = await RowAsync(f.Db, "SELECT * FROM usage_records WHERE execution_id=$1", f.Ctx.Id);
        Assert.Equal("review:turn:1", usage.Str("key"));
        foreach (var key in new[] { "input_tokens", "output_tokens", "cached_tokens", "limits", "cost" }) Assert.Null(usage[key]);
        await f.Db.ExecuteAsync("UPDATE executions SET lease_token=gen_random_uuid()");
        Assert.Equal("conflict", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
    }

    [Fact]
    public async Task StepAndAgentModelsTakePriorityAndSystemRoutingRequiresASystemConnection()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test, new { reasoning = "low" });
        var mock = Mock(test, (request, _) => Task.FromResult(Answer(request, "Done")));
        await f.ConfigureAsync(new { model = f.Model.With(new { model = "agent" }) });
        var step = f.Step.With(new { model = f.Model.With(new { model = "step" }) });
        await f.RunAsync("explicit", step.With(new { reasoning = "high" }));
        await f.RunAsync("override", step);
        await f.RunAsync("inherited");
        await f.ConfigureAsync(new { });
        await f.Db.ExecuteAsync("UPDATE platform SET settings=$1", [J.Object(new { model = f.Model.With(new { model = "system" }) })]);
        await f.RunAsync("member");
        await f.Db.ExecuteAsync("UPDATE users SET settings='{}'");
        Assert.Equal("forbidden", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync("platform"))).Code);
        await f.Db.ExecuteAsync("UPDATE connections SET visibility='system'");
        await f.RunAsync("platform");
        Assert.Equal(["step", "step", "agent", "member", "system"], mock.Requests.Select(r => r.Model));
        Assert.Equal(["high", null, "low", "low", "low"], mock.Requests.Select(r => r.Reasoning));
    }

    [Theory]
    [InlineData("unavailable")]
    [InlineData("partial")]
    [InlineData("forbidden")]
    [InlineData("pinned")]
    public async Task FallbackRequiresAnExplicitPolicyAndNoPartialStream(string reason)
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test);
        await f.ConfigureAsync(new { fallback = f.Model.With(new { model = "backup" }), reasoning = "high" });
        var mock = Mock(test, async (request, _) =>
        {
            if (request.Model == "backup") return Answer(request, "Backup");
            if (reason == "partial") await request.Delta("Partial");
            if (reason == "forbidden") throw Errors.Forbidden();
            throw new AppError(503, "unavailable", "Try again");
        });
        if (reason == "unavailable")
        {
            Assert.Equal("Backup", (await f.RunAsync())?.ToString());
            Assert.Equal(["member", "backup"], mock.Requests.Select(r => r.Model));
            Assert.Null(mock.Requests[1].Reasoning);
            Assert.Single(await f.Db.QueryAsync("SELECT id FROM execution_events WHERE type='fallback'"));
        }
        else
        {
            if (reason == "pinned")
            {
                f.Ctx.Run["source"] = "chat";
                f.Step["model"] = f.Model.Copy();
            }
            await Assert.ThrowsAsync<AppError>(() => f.RunAsync());
            Assert.Single(mock.Requests);
            Assert.Empty(await f.Db.QueryAsync("SELECT id FROM execution_events WHERE type='fallback'"));
        }
    }

    [Fact]
    public async Task SplitCredentialsNeverReachTheEventLogOrCheckpoint()
    {
        await using var test = await TestApp.CreateAsync();
        var f = await LeaseAsync(test);
        const string secret = "synthetic-model-credential";
        await StoreKeyAsync(f, secret);
        Mock(test, async (request, _) =>
        {
            await request.Delta(secret[..12]);
            await request.Delta(secret[12..]);
            return Answer(request, "Done");
        });
        Assert.Equal("invalid", (await Assert.ThrowsAsync<AppError>(() => f.RunAsync())).Code);
        Assert.Empty(await f.Db.QueryAsync("SELECT id FROM execution_events WHERE type='delta'"));
        Assert.DoesNotContain(secret[..12], (await f.Ctx.LoadAsync("runtime:agent:review"))?.ToJsonString());
    }

    private sealed class Deadline : TimeProvider
    {
        public Action? Expire { get; private set; }
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            Expire = () => callback(state);
            return System.CreateTimer(callback, state, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancellationAndDeadlineStopUncooperativeProvidersBeforeFallbackOrTools(bool timeout)
    {
        var clock = new Deadline();
        await using var test = await TestApp.CreateAsync(clock: clock);
        var f = await LeaseAsync(test);
        using var cancel = new CancellationTokenSource();
        await f.ConfigureAsync(new { fallback = f.Model.With(new { model = "backup" }) });
        var stalled = new TaskCompletionSource<ModelAnswer>(TaskCreationOptions.RunContinuationsAsynchronously);
        var mock = Mock(test, (_, ct) =>
        {
            if (timeout) Assert.IsType<Action>(clock.Expire)();
            else cancel.Cancel();
            Assert.True(ct.IsCancellationRequested);
            return stalled.Task;
        });
        var run = test.App.Agents.RunAsync(f.Ctx with { Ct = cancel.Token }, f.Step).WaitAsync(TimeSpan.FromSeconds(2));
        if (timeout) Assert.Equal("agent_timeout", (await Assert.ThrowsAsync<AppError>(() => run)).Code);
        else await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run);
        Assert.Single(mock.Requests);
        Assert.Empty(await f.Db.QueryAsync("SELECT key FROM usage_records"));
    }
}
