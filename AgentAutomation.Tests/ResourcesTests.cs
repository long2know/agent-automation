using System.Net;
using System.Security.Cryptography;

namespace AgentAutomation.Tests;

public sealed class ResourcesTests
{
    private sealed class Handler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            send(request, cancellationToken);
    }

    private static JsonObject Azure() => J.Object(new
    {
        name = "Reports",
        kind = "azure",
        config = new { endpoint = "https://models.example.test", deployments = new[] { new { id = "compact" } } },
        credentials = new { apiKey = "synthetic-model-key" }
    });

    private static async Task<JsonObject> Send(TestApp test, HttpMethod method, string path, JsonObject? body = null,
        int status = 200, string uid = "alice", int? version = null, int? etag = null)
    {
        using var response = await test.SendAsync(method, "/api" + path, body, uid, version);
        Assert.Equal(status, (int)response.StatusCode);
        if (etag.HasValue) Assert.Equal($"\"{etag}\"", response.Headers.ETag?.Tag);
        if (status == 204) return new JsonObject();
        return Assert.IsType<JsonObject>(JsonNode.Parse(await response.Content.ReadAsStringAsync()));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task EndurainWorksWithoutAnOriginListAndExplicitListsStillRestrictConnections(bool restricted)
    {
        const string origin = "https://training.example.test";
        var settings = TestApp.Settings() with { AllowedOrigins = restricted ? ["https://other.example.test"] : [] };
        var calls = 0;
        var handler = new Handler((request, _) =>
        {
            calls++;
            Assert.Equal($"{origin}/api/v1/activities", request.RequestUri?.GetLeftPart(UriPartial.Path));
            Assert.Equal("synthetic-endurain-key", Assert.Single(request.Headers.GetValues("X-API-Key")));
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("""{"items":[]}""") });
        });
        await using var test = await TestApp.CreateAsync(settings, handler);
        var connection = J.Object(new
        {
            name = "Endurain",
            kind = "endurain",
            config = new { auth = "key", endpoint = origin, accountId = "my-endurain" },
            credentials = new { token = "synthetic-endurain-key" }
        });
        var saved = await Send(test, HttpMethod.Post, "/connections", connection, restricted ? 403 : 201);
        Assert.Equal(0, calls);
        if (restricted)
        {
            Assert.Equal("origin_not_allowed", saved.Obj("error").Str("code"));
            Assert.Empty(await test.App.Db.QueryAsync("SELECT 1 FROM credentials"));
            return;
        }
        var result = await Send(test, HttpMethod.Post, $"/connections/{saved.Str("id")}/test");
        Assert.Equal("connected", result.Str("status"));
        Assert.Equal(1, calls);
        foreach (var endpoint in new[] { "http://training.example.test", "https://user@training.example.test",
            $"{origin}?key=value", $"{origin}#fragment" })
        {
            connection.Obj("config")["endpoint"] = endpoint;
            await Send(test, HttpMethod.Post, "/connections", connection, 400);
        }
        Assert.Equal(1, calls);
    }

    [Theory]
    [InlineData("webhook")]
    [InlineData("mcp")]
    public async Task PrivateEndpointsSurvivePublicEditsAndKeyRotationWithoutExposingSecrets(string kind)
    {
        await using var test = await TestApp.CreateAsync();
        const string origin = "https://notifications.example.test";
        const string endpoint = origin + "/hooks/synthetic-private-path";
        var input = J.Object(new { kind, name = "Watch", config = new { endpoint }, credentials = new { token = "synthetic-token" } });
        var saved = await Send(test, HttpMethod.Post, "/connections", input, 201);
        var id = saved.Str("id");
        var owner = saved.Str("ownerId");
        var path = $"/connections/{id.ToUpperInvariant()}";
        Assert.Equal(origin, saved.Obj("config").Str("endpoint"));
        Assert.False(saved.ContainsKey("credentials"));
        await Send(test, HttpMethod.Get, path, status: 404, uid: "admin");
        await Send(test, HttpMethod.Put, path, input.With(new { config = new { endpoint = origin + "/other" } }), 400);
        var edited = await Send(test, HttpMethod.Put, path, J.Object(new { kind, name = "Renamed", config = saved["config"] }));
        var resolved = await test.App.Connections.GetAsync(owner, id);
        Assert.Equal(endpoint, resolved.Config.Str("endpoint"));
        Assert.Equal("synthetic-token", resolved.Credentials.Str("token"));
        var key = RandomNumberGenerator.GetBytes(32);
        var rotated = new App(test.App.Config with { Keys = [key, .. test.App.Config.Keys] }, test.App.Db,
            test.App.Http, test.App.Log, test.App.Clock);
        await rotated.Connections.RotateAsync(default);
        var stored = await test.App.Db.OneAsync("""
            SELECT config,ciphertext FROM connections JOIN credentials ON connection_id=id WHERE id=$1
            """, [id]);
        var opened = new Vault([key]).Open($"connection:{owner}:{id}", stored.Str("ciphertext"));
        Assert.True(JsonNode.DeepEquals(resolved.Credentials, opened));
        var visible = J.Object(new { saved, edited, stored, audit = await test.App.Db.QueryAsync("SELECT details FROM audit_events") });
        Assert.DoesNotContain("synthetic-private-path", visible.ToJsonString());
        Assert.DoesNotContain("synthetic-token", visible.ToJsonString());
        await Send(test, HttpMethod.Delete, path, status: 204);
        await Send(test, HttpMethod.Get, path, status: 404);
        Assert.Null(await test.App.Db.OneAsync("SELECT 1 FROM credentials WHERE connection_id=$1", [id]));
        Assert.NotNull(await test.App.Db.OneAsync("SELECT 1 FROM connections WHERE id=$1 AND deleted_at IS NOT NULL", [id]));
    }

    [Theory]
    [InlineData("shared")]
    [InlineData("system")]
    public async Task GrantsAllowModelUseButNotManagementAndCanBeRevoked(string visibility)
    {
        var denied = false;
        var handler = new Handler((request, _) =>
        {
            Assert.Equal("https://models.example.test/openai/v1/models", request.RequestUri?.AbsoluteUri);
            Assert.Equal("synthetic-model-key", Assert.Single(request.Headers.GetValues("api-key")));
            return Task.FromResult(new HttpResponseMessage(denied ? HttpStatusCode.Unauthorized : HttpStatusCode.OK)
            {
                Content = new StringContent("""{"data":[{"id":"base"}]}""")
            });
        });
        await using var test = await TestApp.CreateAsync(handler: handler);
        var user = (await Send(test, HttpMethod.Get, "/session")).Obj("user").Str("id");
        var input = Azure().With(new { visibility, grants = new[] { user, user } });
        await Send(test, HttpMethod.Post, "/connections", input, 403);
        var saved = await Send(test, HttpMethod.Post, "/connections", input, 201, "admin");
        var id = saved.Str("id");
        var path = $"/connections/{id}";
        var store = test.App.Connections;
        Assert.Equal(user, Assert.Single(saved.Strings("grants")));
        Assert.Empty((await Send(test, HttpMethod.Get, path)).Arr("grants"));
        await Send(test, HttpMethod.Get, path + "/models", status: 404, uid: "bob");
        using var models = await test.SendAsync(HttpMethod.Get, "/api" + path + "/models");
        Assert.Equal(HttpStatusCode.OK, models.StatusCode);
        Assert.True(JsonNode.DeepEquals(saved.Obj("config")["deployments"], JsonNode.Parse(await models.Content.ReadAsStringAsync())));
        var verified = await Send(test, HttpMethod.Post, path + "/test");
        Assert.Equal("connected", verified.Str("status"));
        Assert.NotNull(verified["lastSuccess"]);
        denied = true;
        await Send(test, HttpMethod.Post, path + "/test", status: 403);
        Assert.Equal("authorization", (await Send(test, HttpMethod.Get, path)).Str("status"));
        await Send(test, HttpMethod.Put, path, input, 404);
        await Send(test, HttpMethod.Delete, path, status: 403);
        await Send(test, HttpMethod.Post, path + "/disconnect", status: 403);
        var model = J.Object(new { providerId = id, model = "compact" });
        await Assert.ThrowsAsync<AppError>(() => store.VerifyModelAsync(user, model, system: true));
        if (visibility == "system") await store.VerifyModelAsync(saved.Str("ownerId"), model, system: true);
        var profile = J.Object(new { name = "Report", instructions = "Review", model });
        var agent = await Send(test, HttpMethod.Post, "/agents", profile, 201);
        var update = input.With(new { grants = Array.Empty<string>() });
        update.Remove("credentials");
        await Send(test, HttpMethod.Put, path, update, uid: "admin");
        await Send(test, HttpMethod.Get, path, status: 404);
        await Send(test, HttpMethod.Post, "/agents", profile, 404);
        await Send(test, HttpMethod.Put, $"/agents/{agent.Str("id")}", profile.With(new { enabled = false }), version: 1);
    }

    [Fact]
    public async Task UpgradingExistingAzureConnectionsPreservesIdsAndCredentialsWhenOllamaIsAdded()
    {
        await using var store = await TestDatabase.OpenAsync(TestApp.Settings());
        await using var db = new Db(store.Settings);
        var dir = Path.Combine(AppContext.BaseDirectory, "migrations", db.IsSqlite ? "sqlite" : "");
        var upgrade = db.Sql("007_managed_providers.sql", "002_managed_providers.sql");
        foreach (var file in Directory.GetFiles(dir, "*.sql").Order(StringComparer.Ordinal))
        {
            if (Path.GetFileName(file) == upgrade) break;
            await db.ExecuteAsync(await File.ReadAllTextAsync(file));
        }
        var owner = Guid.NewGuid().ToString();
        var managed = Guid.NewGuid().ToString();
        var personal = Guid.NewGuid().ToString();
        await db.ExecuteAsync("INSERT INTO users(id,uid,name) VALUES($1,'test-member','Member')", [owner]);
        await db.ExecuteAsync("""
            INSERT INTO connections(owner_id,id,kind,name,config,managed)
            VALUES($1,$2,'azure','Managed','{}',true),($1,$3,'azure','Personal','{}',false)
            """, [owner, managed, personal]);
        var ciphertext = new Vault(store.Settings.Keys).Seal($"connection:{owner}:{personal}", Azure().Obj("credentials"));
        await db.ExecuteAsync("INSERT INTO credentials(connection_id,ciphertext) VALUES($1,$2)", [personal, ciphertext]);

        var sql = await File.ReadAllTextAsync(Path.Combine(dir, upgrade));
        await db.TransactionAsync(tx => tx.ExecuteAsync(sql));
        await db.ExecuteAsync("""
            INSERT INTO connections(owner_id,kind,name,config,managed) VALUES($1,'ollama','Local','{}',true)
            """, [owner]);
        var azure = await db.OneAsync("SELECT id FROM connections WHERE owner_id=$1 AND kind='azure' AND managed", [owner]);
        Assert.Equal(managed, azure.Str("id"));
        var saved = await db.OneAsync("SELECT ciphertext FROM credentials WHERE connection_id=$1", [personal]);
        Assert.Equal(ciphertext, saved.Str("ciphertext"));
    }

    [Fact]
    public async Task ManagedProvidersUseIndependentPrivateGrantsAndRecheckThemBeforeBackgroundUse()
    {
        var azure = new AzureOptions(Azure().Obj("config").With(new { auth = "key", defaultModel = "compact" }),
            "synthetic-managed-key", []);
        var ollama = new OllamaOptions("http://private-ollama.test:11434", "local:8b", 8192, ["authentik:admin", "authentik:alice"]);
        await using var test = await TestApp.CreateAsync(TestApp.Settings() with { Azure = azure, Ollama = ollama });
        var store = test.App.Connections;
        var all = await Send(test, HttpMethod.Get, "/connections", uid: "admin");
        var items = all.Arr("items");
        Assert.Equal(2, all.Int("total"));
        var managed = items.Single(item => item.Str("kind") == "azure");
        var owner = managed.Str("ownerId");
        var local = items.Single(item => item.Str("kind") == "ollama");
        var localId = local.Str("id");
        var other = Assert.Single((await Send(test, HttpMethod.Get, "/connections")).Arr("items"));
        Assert.Equal("ollama", other.Str("kind"));
        Assert.NotEqual(localId, other.Str("id"));
        Assert.Empty((await Send(test, HttpMethod.Get, "/connections", uid: "bob")).Arr("items"));
        foreach (var item in items)
        {
            Assert.True(item.Bool("managed"));
            Assert.Equal("private", item.Str("visibility"));
            var path = $"/connections/{item.Str("id")}";
            await Send(test, HttpMethod.Get, path, status: 404);
            await Send(test, HttpMethod.Put, path, Azure(), 403, "admin");
            await Send(test, HttpMethod.Delete, path, status: 403, uid: "admin");
            await Send(test, HttpMethod.Post, path + "/disconnect", status: 403, uid: "admin");
        }
        var stored = await test.App.Db.QueryAsync("SELECT * FROM connections WHERE managed");
        var visible = J.Object(new { all, stored }).ToJsonString();
        Assert.DoesNotContain(azure.ApiKey, visible);
        Assert.DoesNotContain(ollama.Endpoint, visible);
        Assert.Empty(await test.App.Db.QueryAsync("SELECT * FROM credentials"));
        var resolved = await store.GetAsync(owner, managed.Str("id"));
        Assert.Equal(azure.ApiKey, resolved.Credentials.Str("apiKey"));
        await Assert.ThrowsAsync<AppError>(() => store.UpdateAsync(resolved, new JsonObject()));
        var localModel = J.Object(new { providerId = localId, model = ollama.Model });
        await store.VerifyModelAsync(owner, localModel);
        await Assert.ThrowsAsync<AppError>(() => store.VerifyModelAsync(owner, localModel.With(new { model = "local:8B" })));
        await Assert.ThrowsAsync<AppError>(() => store.VerifyModelAsync(owner, J.Object(new { providerId = resolved.Id, model = "Compact" })));
        await Send(test, HttpMethod.Post, "/connections", J.Object(new { kind = "ollama", name = "Extra", config = new { } }), 403);

        azure.Config["apiMode"] = "responses";
        Assert.Equal(409, (await Assert.ThrowsAsync<AppError>(() => store.GetAsync(owner, resolved.Id))).Status);
        ollama.Users[0] = "authentik:bob";
        Assert.Equal(403, (await Assert.ThrowsAsync<AppError>(() => store.GetAsync(owner, localId))).Status);
        var remaining = Assert.Single((await Send(test, HttpMethod.Get, "/connections", uid: "admin")).Arr("items"));
        Assert.Equal(resolved.Id, remaining.Str("id"));
        Assert.Equal(resolved.AccessRevision + 1, (await store.GetAsync(owner, resolved.Id)).AccessRevision);
        Assert.Equal(404, (await Assert.ThrowsAsync<AppError>(() => store.GetAsync(owner, localId))).Status);
        ollama.Users[0] = "authentik:admin";
        await Send(test, HttpMethod.Get, "/connections", uid: "admin");
        Assert.Equal(3, (await store.GetAsync(owner, localId)).AccessRevision);
    }

    [Fact]
    public async Task DisconnectReservesTheRevisionAndRemovesCredentialsEvenWhenRevocationFails()
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new Handler(async (_, ct) =>
        {
            started.SetResult();
            await finish.Task.WaitAsync(ct);
            return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
        });
        var settings = TestApp.Settings() with { GitHubClientId = "synthetic-client", GitHubClientSecret = "synthetic-secret" };
        await using var test = await TestApp.CreateAsync(settings, handler);
        var input = J.Object(new { kind = "copilot", name = "Personal", config = new { } });
        var saved = await Send(test, HttpMethod.Post, "/connections", input, 201);
        var store = test.App.Connections;
        var current = await store.GetAsync(saved.Str("ownerId"), saved.Str("id"));
        var path = $"/connections/{current.Id}";
        var grant = J.Object(new
        {
            clientId = settings.GitHubClientId,
            accessToken = "ghu_syntheticfixture",
            expiresAt = test.App.Now.AddHours(1).ToUnixTimeMilliseconds().ToString()
        });
        await store.UpdateAsync(current, grant);
        Assert.Equal(2, current.AccessRevision);
        await store.UpdateAsync(current, grant.With(new { accessToken = "ghu_rotatedfixture" }));
        Assert.Equal(2, current.AccessRevision);
        await Send(test, HttpMethod.Delete, path, status: 409);
        var disconnect = test.SendAsync(HttpMethod.Post, "/api" + path + "/disconnect");
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Send(test, HttpMethod.Put, path, input, 409);
            await Send(test, HttpMethod.Delete, path, status: 409);
            await Send(test, HttpMethod.Post, path + "/disconnect", status: 409);
            Assert.Equal(409, (await Assert.ThrowsAsync<AppError>(() => store.GetAsync(current.OwnerId, current.Id))).Status);
            await Assert.ThrowsAsync<AppError>(() => store.UpdateAsync(current, grant));
            await Assert.ThrowsAsync<AppError>(() => store.StatusAsync(current, "connected"));
        }
        finally { finish.SetResult(); }
        using var result = await disconnect;
        Assert.Equal(HttpStatusCode.BadGateway, result.StatusCode);
        Assert.Contains("revocation_unconfirmed", await result.Content.ReadAsStringAsync());
        Assert.Equal("disconnected", (await Send(test, HttpMethod.Get, path)).Str("status"));
        Assert.Equal("authorization_required", (await Assert.ThrowsAsync<AppError>(() => store.GetAsync(current.OwnerId, current.Id))).Code);
        await Assert.ThrowsAsync<AppError>(() => store.LockAsync(test.App.Db, current.OwnerId, [current.Id]));
        Assert.Empty(await test.App.Db.QueryAsync("SELECT 1 FROM credentials"));
        await Send(test, HttpMethod.Delete, path, status: 204);
    }

    [Fact]
    public async Task FitnessAccountsAreStableAndUnresolvedImportsBlockDeletingEitherConnection()
    {
        await using var test = await TestApp.CreateAsync();
        var sourceInput = J.Object(new { kind = "strava", name = "Source", config = new { auth = "export", accountId = "source" } });
        var targetInput = J.Object(new
        {
            kind = "endurain",
            name = "Target",
            credentials = new { token = "synthetic-only" },
            config = new { endpoint = "https://fitness.example.test/api/v1/", accountId = "target" }
        });
        var source = await Send(test, HttpMethod.Post, "/connections", sourceInput, 201);
        var target = await Send(test, HttpMethod.Post, "/connections", targetInput, 201);
        var sourcePath = $"/connections/{source.Str("id")}";
        var targetPath = $"/connections/{target.Str("id")}";
        sourceInput.Obj("config")["accountId"] = "other";
        await Send(test, HttpMethod.Put, sourcePath, sourceInput, 400);
        targetInput.Obj("config")["auth"] = "key";
        await Send(test, HttpMethod.Put, targetPath, targetInput, 400);
        await test.App.Db.TransactionAsync(async tx =>
        {
            await test.App.Connections.LockAsync(tx, source.Str("ownerId"), [source.Str("id"), target.Str("id")]);
            await tx.ExecuteAsync("""
                INSERT INTO sync_records(owner_id,source_id,destination_id,source_account,destination_account,
                  strava_id,title,idempotency_key,status) VALUES($1,$2,$3,'source','target','15','Run','run-15','needs_reconciliation')
                """, [source.Str("ownerId"), source.Str("id"), target.Str("id")]);
        });
        await Send(test, HttpMethod.Delete, sourcePath, status: 409);
        await Send(test, HttpMethod.Delete, targetPath, status: 409);
        await Send(test, HttpMethod.Post, targetPath + "/disconnect");
        await test.App.Db.ExecuteAsync("UPDATE sync_records SET status='completed' WHERE idempotency_key='run-15'");
        await Send(test, HttpMethod.Delete, targetPath, status: 204);
        await Send(test, HttpMethod.Delete, sourcePath, status: 204);
        Assert.NotNull(await test.App.Db.OneAsync("SELECT 1 FROM sync_records WHERE idempotency_key='run-15'"));
    }

    [Fact]
    public async Task VersionChecksPreventRestoringRemovedPermissionsAndKeepScopedHistory()
    {
        await using var test = await TestApp.CreateAsync();
        var instructions = J.Object(new { name = "Style", instructions = "Be brief." });
        var skill = await Send(test, HttpMethod.Post, "/skills", instructions, 201, etag: 1);
        var skillId = skill.Str("id");
        var skillPath = $"/skills/{skillId}";
        await Send(test, HttpMethod.Put, skillPath, instructions.With(new { instructions = "Use plain language." }), version: 1, etag: 2);
        var skillVersions = await Send(test, HttpMethod.Get, skillPath + "/versions?limit=1&offset=1");
        Assert.Equal(2, skillVersions.Int("total"));
        Assert.Equal("Be brief.", Assert.Single(skillVersions.Arr("items")).Str("instructions"));
        var grant = new { name = "example.echo", mode = "read", constraints = new { text = "Hello" } };
        var input = J.Object(new { name = "Reporter", instructions = "Review", skillIds = new[] { skillId }, tools = new[] { grant } });
        await Send(test, HttpMethod.Post, "/agents", input.With(new { skillIds = new[] { skillId, skillId } }), 400);
        await Send(test, HttpMethod.Post, "/agents", input.With(new { tools = new[] { grant, grant } }), 400);
        await Send(test, HttpMethod.Post, "/agents", input, 409, "bob");
        var agent = await Send(test, HttpMethod.Post, "/agents", input, 201, etag: 1);
        var id = agent.Str("id");
        var path = $"/agents/{id}";
        await Send(test, HttpMethod.Get, path, status: 404, uid: "bob");
        await Send(test, HttpMethod.Delete, skillPath, status: 409);
        var attached = await test.App.Db.OneAsync("""
            SELECT constraints FROM agent_tools t JOIN agent_skills s ON t.agent_id=s.agent_id
            WHERE t.agent_id=$1 AND s.skill_id=$2
            """, [id, skillId]);
        Assert.Equal("Hello", attached.Obj("constraints").Str("text"));
        await Send(test, HttpMethod.Put, path, input, 428);
        await Send(test, HttpMethod.Put, path, input, 400, version: 0);
        var reduced = input.With(new { enabled = false, tools = Array.Empty<object>(), skillIds = Array.Empty<string>() });
        var saved = await Send(test, HttpMethod.Put, path, reduced, version: 1, etag: 2);
        await Send(test, HttpMethod.Put, path, input, 412, version: 1);
        Assert.True(JsonNode.DeepEquals(saved, await Send(test, HttpMethod.Get, path, etag: 2)));
        Assert.Null(await test.App.Db.OneAsync("SELECT 1 FROM agent_tools WHERE agent_id=$1", [id]));
        await Send(test, HttpMethod.Delete, skillPath, status: 204);
        var history = await Send(test, HttpMethod.Get, path + "/versions");
        Assert.Equal([2, 1], history.Arr("items").Select(row => row.Int("version")));
        Assert.Empty(history.Arr("items")[0].Arr("tools"));
        Assert.Single(history.Arr("items")[1].Arr("tools"));
        Assert.Empty((await Send(test, HttpMethod.Get, path + "/versions", uid: "bob")).Arr("items"));
        Assert.Equal(id, Assert.Single((await Send(test, HttpMethod.Get, "/agents?q=report")).Arr("items")).Str("id"));
    }

    [Fact]
    public async Task DelegationCyclesRollBackAndReferencesBlockDeletionUntilReleased()
    {
        await using var test = await TestApp.CreateAsync();
        var input = J.Object(new { name = "Assistant", instructions = "Review" });
        var child = await Send(test, HttpMethod.Post, "/agents", input, 201);
        var childId = child.Str("id");
        var childPath = $"/agents/{childId}";
        var parentInput = input.With(new { name = "Parent", delegates = new[] { childId } });
        await Send(test, HttpMethod.Post, "/agents", parentInput, 400, "bob");
        var parent = await Send(test, HttpMethod.Post, "/agents", parentInput, 201);
        var cycle = input.With(new { delegates = new[] { parent.Str("id") } });
        await Send(test, HttpMethod.Put, childPath, cycle, 400, version: 1);
        Assert.Empty((await Send(test, HttpMethod.Get, childPath, etag: 1)).Arr("delegates"));
        await Send(test, HttpMethod.Delete, childPath, status: 409);
        await Send(test, HttpMethod.Delete, $"/agents/{parent.Str("id")}", status: 204);

        var spec = J.Object(new { name = "Run", steps = new[] { new { kind = "agent", agentId = childId } } });
        var run = await test.App.Db.OneAsync("""
            INSERT INTO executions(owner_id,spec,source) VALUES($1,$2,'manual') RETURNING id
            """, [child.Str("ownerId"), spec]);
        await Send(test, HttpMethod.Delete, childPath, status: 409);
        await test.App.Db.ExecuteAsync("UPDATE executions SET status='succeeded' WHERE id=$1", [run.Str("id")]);
        await Send(test, HttpMethod.Delete, childPath, status: 204);
    }

    [Fact]
    public async Task MemoryScopesAreTenantBoundEditableAndRemovedWithTheirScope()
    {
        await using var test = await TestApp.CreateAsync();
        var agent = await Send(test, HttpMethod.Post, "/agents", J.Object(new { name = "Reports", instructions = "Review" }), 201);
        var job = await test.App.Db.OneAsync("INSERT INTO automations(owner_id,spec) VALUES($1,$2) RETURNING id",
            [agent.Str("ownerId"), J.Object(new { name = "Job", enabled = false })]);
        var agentScope = J.Object(new { text = " Prefer kilometers. ", agentId = agent.Str("id") });
        var jobScope = J.Object(new { text = "Report every week.", automationId = job.Str("id") });
        await Send(test, HttpMethod.Post, "/memory", agentScope, 409, "bob");
        await Send(test, HttpMethod.Post, "/memory", jobScope, 409, "bob");
        await Send(test, HttpMethod.Post, "/memory", J.Object(new { text = "password: synthetic-only" }), 400);
        var saved = await Send(test, HttpMethod.Post, "/memory", agentScope, 201);
        var path = $"/memory/{saved.Str("id")}";
        Assert.Equal("Prefer kilometers.", saved.Str("text"));
        Assert.Equal(agent.Str("id"), saved.Str("agentId"));
        await Send(test, HttpMethod.Get, path, status: 404, uid: "bob");
        await Send(test, HttpMethod.Put, path, jobScope, 404, "bob");
        await Send(test, HttpMethod.Delete, path, status: 404, uid: "bob");
        var updated = await Send(test, HttpMethod.Put, path, jobScope);
        Assert.Null(updated["agentId"]);
        Assert.Equal(job.Str("id"), updated.Str("automationId"));
        var preference = await Send(test, HttpMethod.Post, "/memory", J.Object(new { text = "Prefer miles." }), 201);
        Assert.Equal(saved.Str("id"), Assert.Single((await Send(test, HttpMethod.Get, "/memory?q=week")).Arr("items")).Str("id"));
        await test.App.Db.ExecuteAsync("DELETE FROM automations WHERE id=$1", [job.Str("id")]);
        await Send(test, HttpMethod.Get, path, status: 404);
        await Send(test, HttpMethod.Delete, $"/memory/{preference.Str("id")}", status: 204);
        Assert.Empty((await Send(test, HttpMethod.Get, "/memory")).Arr("items"));
    }
}
