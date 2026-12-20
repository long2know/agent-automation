namespace AgentAutomation.Tests;

public sealed class ValidationTests
{
    private const string Id = "AA669686-0A22-4B5A-A408-3307D66BAE71";
    private static JsonObject Object(string json) => JsonNode.Parse(json)!.AsObject();

    [Fact]
    public void AutomationAppliesNestedAndDiscriminatedDefaultsWithoutMutatingTheInput()
    {
        var input = J.Object(new
        {
            name = "  Review  ",
            type = "workflow",
            steps = new object[]
            {
                new { kind = "tool", id = "read", tool = "  history.list " },
                new { kind = "agent", id = "review", agentId = Id, prompt = "  Review results\n" },
                new { kind = "stop", id = "end" }
            }
        });

        var parsed = Schema.Parse("automation", input);
        Assert.Equal("Review", parsed.Str("name"));
        Assert.Equal("manual", parsed.Obj("trigger").Str("type"));
        Assert.Equal("America/Los_Angeles", parsed.Obj("trigger").Str("timezone"));
        Assert.Equal("once", parsed.Obj("trigger").Str("missed"));
        Assert.Equal("actionable", parsed.Obj("notification").Str("policy"));
        var steps = parsed.Arr("steps");
        Assert.Equal("history.list", steps[0].Str("tool"));
        Assert.False(steps[0]!["approval"]!.GetValue<bool>());
        Assert.Empty(steps[0].Obj("input"));
        Assert.Equal("fresh", steps[1].Str("session"));
        Assert.Equal(Id.ToLowerInvariant(), steps[1].Str("agentId"));
        Assert.Equal("Review results", steps[1].Str("prompt"));
        Assert.False(steps[2]!.AsObject().ContainsKey("session"));
        Assert.False(input.ContainsKey("trigger"));
        steps[0].Obj("input")["changed"] = true;
        Assert.Empty(Schema.Parse("automation", input).Arr("steps")[0].Obj("input"));
    }

    [Fact]
    public void DeclaredFieldsNormalizeRecursivelyButOpaqueDataIsPreserved()
    {
        var connection = Schema.Parse("connection", J.Object(new
        {
            name = " Account ",
            kind = "azure",
            grants = new[] { Id },
            config = new { apiVersion = "2026-01-PREVIEW", deployments = new[] { new { id = " Model " } } },
            credentials = new { apiKey = "  fixture  " }
        }));
        var deployment = connection.Obj("config").Arr("deployments")[0];
        Assert.Equal("Model", deployment.Str("id"));
        Assert.True(deployment.Bool("tools"));
        Assert.Empty(deployment!["reasoning"]!.AsArray());
        Assert.Equal("  fixture  ", connection.Obj("credentials").Str("apiKey"));
        Assert.Equal(Id.ToLowerInvariant(), Assert.Single(connection.Strings("grants")));

        var chat = Schema.Parse("chat", J.Object(new
        {
            agentId = Id,
            prompt = " Hello ",
            model = new { providerId = Id, model = " Local " },
            reasoning = (string?)null
        }));
        Assert.Equal("Local", chat.Obj("model").Str("model"));
        Assert.Equal(Id.ToLowerInvariant(), chat.Obj("model").Str("providerId"));
        Assert.True(chat.ContainsKey("reasoning"));
        Assert.Null(chat["reasoning"]);
        var step = Schema.Parse("step", Object("""{"kind":"tool","id":"a","tool":"example.echo","input":{"name":"  x  "}}"""));
        Assert.Equal("  x  ", step.Obj("input").Str("name"));
    }

    [Fact]
    public void NativeToolInputsUseIsolatedCatalogDefaultsAndExactTransforms()
    {
        static JsonObject LimitSchema() => Schema.Manifests().SelectMany(m => m.Arr("tools"))
            .Single(t => t.Str("name") == "automations.list").Obj("inputSchema").Obj("properties").Obj("limit");
        LimitSchema()["default"] = 99;
        Assert.Equal(20, LimitSchema().Int("default"));
        var list = Schema.ToolInput("automations.list", Object("""{"q":" report ","offset":1e1}"""));
        Assert.Equal("report", list.Str("q"));
        Assert.Equal(20, list.Int("limit"));
        Assert.Equal(10, list.Int("offset"));

        var sync = Schema.ToolInput("fitness.syncActivities", J.Object(new
        {
            destinationId = Id,
            include = new[] { " Run " },
            mappings = new JsonObject { [" Ride "] = " Bike " }
        }));
        Assert.Equal(Id.ToLowerInvariant(), sync.Str("destinationId"));
        Assert.Equal("Run", Assert.Single(sync.Strings("include")));
        Assert.Equal("Bike", sync.Obj("mappings").Str("Ride"));
        Assert.Equal(48, sync.Int("overlapHours"));
        Assert.Equal("  x  ", Schema.ToolInput("example.echo", J.Object(new { text = "  x  " })).Str("text"));
        Assert.Throws<AppError>(() => Schema.ToolInput("search.azure", J.Object(new { query = "invalid\n" })));
        Assert.Throws<AppError>(() => Schema.ToolInput("notifications.send", J.Object(new { message = "\u00a0" })));
        Assert.Throws<AppError>(() => Schema.ToolInput("automations.list", J.Object(new { limit = 101 })));
        Assert.Throws<AppError>(() => Schema.ToolInput("unknown", []));
    }

    [Theory]
    [InlineData("automation", """{"name":"a","type":"workflow","steps":[{"kind":"stop","id":"x"},{"kind":"stop","id":"x"}]}""")]
    [InlineData("automation", """{"name":"a","type":"workflow","trigger":null,"steps":[{"kind":"stop","id":"x"}]}""")]
    [InlineData("step", """{"kind":"script","id":"x"}""")]
    [InlineData("step", """{"kind":"stop","id":"x","prompt":"not an agent"}""")]
    [InlineData("step", """{"kind":"agent","id":"x","agentId":"10112233-4455-9677-8899-0123456789ab","prompt":"test"}""")]
    [InlineData("step", """{"kind":"wait","id":"x","seconds":"10"}""")]
    [InlineData("settings", """{"timezone":"Invalid/Zone"}""")]
    [InlineData("settings", """{"timezone":"localtime"}""")]
    [InlineData("trigger", """{"type":"once","at":"2025-02-29T01:00:00Z"}""")]
    [InlineData("memory", """{"text":" \uFEFF "}""")]
    [InlineData("agent", """{"name":"a","instructions":"b","ownerId":"no"}""")]
    [InlineData("config", """{"endpoint":"https://"}""")]
    [InlineData("config", """{"endpoint":"/not/an/absolute/url"}""")]
    [InlineData("config", """{"deployments":[{"id":"model","extra":true}]}""")]
    public void MalformedContractsReportClientErrors(string name, string json)
    {
        var error = Assert.Throws<AppError>(() => Schema.Parse(name, Object(json)));
        Assert.Equal(400, error.Status);
        Assert.Equal("invalid", error.Code);
    }

    [Theory]
    [InlineData("""{"properties":{"child":{"$ref":"https://example.invalid/schema"}}}""")]
    [InlineData("""{"items":{"pattern":"abc"}}""")]
    [InlineData("""{"additionalProperties":{"x-mcp-header":"data"}}""")]
    [InlineData("""{"format":"hostname"}""")]
    [InlineData("""{"type":"invalid"}""")]
    [InlineData("""{"required":["x","x"]}""")]
    [InlineData("""{"multipleOf":0}""")]
    [InlineData("""{"anyOf":[true,true,true,true,true,true,true,true,true]}""")]
    public void UntrustedSchemasAreInspectedBeforeCompilation(string json)
    {
        var schema = Object(json);
        Assert.Throws<AppError>(() => Schema.Validate(schema));
        Assert.Throws<AppError>(() => Schema.Matches(schema, null));
    }

    [Fact]
    public void ExternalSchemasAreBoundedAndNativeSchemasCannotResolveReferences()
    {
        var deep = new JsonObject();
        for (var index = 0; index < 11; index++) deep = new JsonObject { ["items"] = deep };
        Assert.Throws<AppError>(() => Schema.Validate(deep));
        Assert.Throws<AppError>(() => Schema.Validate(J.Object(new { title = new string('a', 16_384) })));
        var wide = Enumerable.Range(0, 128).ToDictionary(i => $"field{i}", _ => true);
        Assert.Throws<AppError>(() => Schema.Validate(J.Object(new { properties = wide })));
        Assert.Throws<AppError>(() => Schema.Matches(Object("""{"$ref":"#"}"""), null, native: true));
    }

    [Fact]
    public void MatchingUsesTheLocalFormatsAndDoesNotAlterExternalSchemas()
    {
        var schema = Object("""
            {"$schema":"https://json-schema.org/draft-07/schema#","type":"object","additionalProperties":false,
             "properties":{"id":{"format":"uuid"},"at":{"format":"time"},"mail":{"format":"email"}},
             "required":["id","at","mail"]}
            """);
        var input = J.Object(new { id = Id, at = "09:15", mail = "test@example.test" });
        Schema.Validate(schema);
        Assert.True(Schema.Matches(schema, input));
        Assert.False(Schema.Matches(schema, new JsonObject()));
        Assert.False(Schema.Matches(schema, input.With(new { id = "10112233-4455-9677-8899-0123456789ab" })));
        Assert.False(Schema.Matches(schema, input.With(new { at = "09:15:00Z" })));
        Assert.False(Schema.Matches(schema, input.With(new { mail = "local@host" })));
        Assert.True(schema.ContainsKey("$schema"));
    }

    [Fact]
    public void SafeDataChecksNestedKeysValuesTextAndComplexity()
    {
        Schema.Safe(J.Object(new { data = new[] { "ordinary text" }, maxTokens = 123 }));
        foreach (var key in new[] { "__proto__", "constructor", "prototype", "X-Api_Key", "Access_Token", "set-cookie" })
            Assert.Throws<AppError>(() => Schema.Safe(new JsonArray(new JsonObject { [key] = "fixture" })));
        foreach (var text in new[] { "Bearer synthetic-value", "https://user@example.test", "secret = value", "\0", "\uD800" })
            Assert.Throws<AppError>(() => Schema.Safe(text));
        Assert.Throws<AppError>(() => Schema.Safe(new JsonObject { ["prefix-value"] = 1 }, ["value"]));
        Assert.Throws<AppError>(() => Schema.Safe(JsonNode.Parse("1e9999")));
        JsonNode? deep = null;
        for (var i = 0; i < 32; i++) deep = new JsonArray(deep);
        Schema.Safe(deep);
        Assert.Throws<AppError>(() => Schema.Safe(new JsonArray(deep)));
    }
}
