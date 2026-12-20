using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed class AgentChat(App app)
{
    private const string ChatKey = "chat";
    private const int HistoryLimit = 50;

    public void Map(RouteGroupBuilder api)
    {
        api.MapPost("/chat", (Delegate)EnqueueAsync);
        api.MapGet("/conversations", (Delegate)ConversationsAsync);
        api.MapGet("/conversations/{id}/messages", MessagesAsync);
        api.MapDelete("/conversations/{id}", DeleteAsync);
    }

    // SQLite timestamps can tie within a millisecond. Keep the order in which messages were inserted.
    private static string MessageOrder(Db db) => $"created_at DESC,{db.Sql("id", "rowid")} DESC";

    private Task<JsonObject> ConversationsAsync(HttpContext http)
    {
        var page = http.Page();
        return app.Db.PageAsync($"""
            SELECT id,owner_id AS "ownerId",agent_id AS "agentId",title,model,reasoning,
                created_at AS "createdAt",updated_at AS "updatedAt"
            FROM conversations WHERE owner_id=$1 AND title {app.Db.Like} $2 ORDER BY updated_at DESC,id
            """, [http.OwnerId(), $"%{page.Q}%"], page, http.RequestAborted);
    }

    private async Task<JsonObject> MessagesAsync(HttpContext http, string id)
    {
        var ownerId = http.OwnerId();
        var conversationId = Api.Id(id);
        var page = http.Page();
        var ct = http.RequestAborted;
        if (await app.Db.OneAsync("SELECT id FROM conversations WHERE owner_id=$1 AND id=$2", [ownerId, conversationId], ct) is null)
            throw NotFound();
        return await app.Db.PageAsync($"""
            SELECT id,conversation_id AS "conversationId",execution_id AS "executionId",role,content,created_at AS "createdAt"
            FROM messages WHERE owner_id=$1 AND conversation_id=$2 AND content {app.Db.Like} $3
            ORDER BY {MessageOrder(app.Db)}
            """, [ownerId, conversationId, $"%{page.Q}%"], page, ct);
    }

    private async Task<IResult> DeleteAsync(HttpContext http, string id)
    {
        var ownerId = http.OwnerId();
        var conversationId = Api.Id(id);
        var ct = http.RequestAborted;
        await app.Db.TransactionAsync(async tx =>
        {
            await LockAsync(tx, ownerId, conversationId, null, ct);
            await AssertIdleAsync(tx, ownerId, conversationId, null, ct);
            await tx.ExecuteAsync("DELETE FROM conversations WHERE owner_id=$1 AND id=$2", [ownerId, conversationId], ct);
            await tx.AuditAsync(ownerId, "conversation.deleted", conversationId, ct: ct);
        }, ct);
        return Results.NoContent();
    }

    private static async Task<JsonObject> LockAsync(Db tx, string ownerId, string id, string? agentId, CancellationToken ct) =>
        await tx.OneAsync($"""
            SELECT model,reasoning FROM conversations
            WHERE owner_id=$1 AND id=$2 AND (agent_id=$3 OR $3 IS NULL) {tx.Lock()}
            """, [ownerId, id, agentId], ct) ?? throw NotFound();

    private static async Task AssertIdleAsync(Db tx, string ownerId, string id, string? currentRun, CancellationToken ct)
    {
        // A workflow may use a session without making it the execution's chat conversation.
        var busy = await tx.OneAsync("""
            SELECT e.id FROM executions e WHERE e.owner_id=$1 AND e.id IS DISTINCT FROM $3
              AND e.status IN ('queued','running','waiting','approval')
              AND (e.conversation_id=$2 OR EXISTS (
                SELECT 1 FROM messages m WHERE m.owner_id=$1 AND m.conversation_id=$2 AND m.execution_id=e.id
              )) LIMIT 1
            """, [ownerId, id, currentRun], ct);
        if (busy is not null) throw Conflict("Finish or cancel the current conversation turn first");
    }

    private static async Task<string> CreateAsync(Db tx, string ownerId, string agentId, string title, string? key, CancellationToken ct)
    {
        var conversation = await tx.OneAsync("""
            INSERT INTO conversations(owner_id,agent_id,title,session_key) VALUES ($1,$2,$3,$4)
            ON CONFLICT (owner_id,agent_id,session_key) DO UPDATE SET updated_at=now() RETURNING id
            """, [ownerId, agentId, title, key], ct) ?? throw Conflict("Could not open the conversation");
        return conversation.Str("id");
    }

    private sealed record Routing(JsonObject? Model, string? Reasoning);

    private static async Task WriteAsync(Db tx, string ownerId, string conversationId, string executionId,
        string stepKey, string role, string content, CancellationToken ct, Routing? routing = null)
    {
        var written = await tx.ExecuteAsync("""
            INSERT INTO messages(owner_id,conversation_id,execution_id,step_key,role,content) VALUES ($1,$2,$3,$4,$5,$6)
            ON CONFLICT (conversation_id,execution_id,step_key,role) DO UPDATE SET content=excluded.content
            WHERE messages.owner_id=$1 AND messages.content=excluded.content
            """, [ownerId, conversationId, executionId, stepKey, role, content], ct);
        if (written == 0) throw Conflict("The message changed while resuming this agent step");
        if (routing is null)
            await tx.ExecuteAsync("UPDATE conversations SET updated_at=now() WHERE owner_id=$1 AND id=$2",
                [ownerId, conversationId], ct);
        else
            await tx.ExecuteAsync("UPDATE conversations SET model=$3,reasoning=$4,updated_at=now() WHERE owner_id=$1 AND id=$2",
                [ownerId, conversationId, routing.Model, routing.Reasoning], ct);
    }

    private async Task<JsonObject?> VerifyRoutingAsync(string ownerId, JsonObject input, CancellationToken ct)
    {
        var model = input["model"] as JsonObject;
        if (input.Text("conversationId") is { } id && !input.ContainsKey("model"))
        {
            var stored = await app.Db.OneAsync("""
                SELECT model FROM conversations WHERE owner_id=$1 AND id=$2 AND agent_id=$3
                """, [ownerId, id, input.Str("agentId")], ct) ?? throw NotFound();
            model = Schema.Parse("chat", input.With(stored))["model"] as JsonObject;
        }
        if (model is not null) await app.Connections.VerifyModelAsync(ownerId, model, ct: ct);
        return model;
    }

    private async Task<IResult> EnqueueAsync(HttpContext http)
    {
        var ownerId = http.OwnerId();
        var ct = http.RequestAborted;
        var input = Schema.Parse("chat", await http.BodyAsync());
        Schema.Safe(input);
        var agentId = input.Str("agentId");
        var prompt = input.Str("prompt");
        // Resolve access before taking the transaction's connection, then recheck the selection under lock.
        var model = await VerifyRoutingAsync(ownerId, input, ct);
        var result = await app.Db.TransactionAsync(async tx =>
        {
            var row = await tx.OneAsync($"SELECT config FROM agents WHERE owner_id=$1 AND id=$2 {tx.Lock("FOR SHARE")}",
                [ownerId, agentId], ct) ?? throw NotFound();
            var agent = Schema.Parse("agent", row.Obj("config"));
            if (!agent.Bool("enabled")) throw Invalid("Enable this agent before starting a chat");
            Schema.Safe(agent["name"]);
            var conversationId = input.Text("conversationId");
            var reasoning = input.Text("reasoning");
            if (conversationId is not null)
            {
                var prior = await LockAsync(tx, ownerId, conversationId, agentId, ct);
                var routing = Schema.Parse("chat", input.With(prior));
                await AssertIdleAsync(tx, ownerId, conversationId, null, ct);
                var changed = !JsonNode.DeepEquals(model, routing["model"]);
                if (!input.ContainsKey("model") && changed) throw Conflict("Conversation model changed; reload the conversation");
                if (!input.ContainsKey("reasoning") && !changed) reasoning = routing.Text("reasoning");
            }
            else
            {
                var title = string.Concat(Regex.Replace(prompt, @"\s+", " ").EnumerateRunes().Take(80));
                conversationId = await CreateAsync(tx, ownerId, agentId, title, null, ct);
            }
            var step = J.Object(new { kind = "agent", id = ChatKey, session = "conversation", conversationId, agentId, prompt });
            if (model is not null) step["model"] = model.Copy();
            if (reasoning is not null) step["reasoning"] = reasoning;
            if (input.Text("webSearch") is { } search) step["webSearch"] = search;
            var spec = Schema.Parse("automation", J.Object(new
            {
                type = "agent",
                name = agent.Str("name"),
                steps = new[] { step },
                maxTokens = agent.Int("maxTokens"),
                timeoutSeconds = agent.Int("timeoutSeconds"),
                notification = new { policy = "never" }
            }));
            var execution = await app.Scheduler.EnqueueAsync(new(ownerId, "chat", Spec: spec, ConversationId: conversationId), tx, ct);
            var executionId = execution.Str("id");
            await WriteAsync(tx, ownerId, conversationId, executionId, ChatKey, "user", prompt, ct, new(model, reasoning));
            return new { conversationId, executionId };
        }, ct);
        return Results.Json(result, statusCode: StatusCodes.Status202Accepted);
    }

    public static async Task<(string? Id, List<JsonObject> History)> OpenAsync(RunContext ctx, JsonObject step, string agentName)
    {
        var session = step.Str("session", "fresh");
        if (session == "fresh") return (null, []);
        return await ctx.WhileLeasedAsync(async tx =>
        {
            var agentId = step.Str("agentId");
            string conversationId;
            if (session == "conversation")
            {
                conversationId = step.Text("conversationId") ?? throw Invalid("Select a conversation");
                if (ctx.ConversationId is not null && ctx.ConversationId != conversationId) throw NotFound();
                await LockAsync(tx, ctx.OwnerId, conversationId, agentId, ctx.Ct);
            }
            else
            {
                if (session == "job" && ctx.AutomationId is null) throw Invalid("A job session requires an automation");
                if (session is not ("job" or "agent")) throw Invalid("Invalid agent session");
                var key = session == "job" ? $"job:{ctx.AutomationId}:{step.Str("id")}" : "agent";
                var title = session == "job" ? ctx.Run.Str("name") : agentName;
                conversationId = await CreateAsync(tx, ctx.OwnerId, agentId, title, key, ctx.Ct);
            }
            await AssertIdleAsync(tx, ctx.OwnerId, conversationId, ctx.Id, ctx.Ct);
            await WriteAsync(tx, ctx.OwnerId, conversationId, ctx.Id, ctx.Key, "user", step.Str("prompt"), ctx.Ct);
            var history = await tx.QueryAsync($"""
                SELECT role,content FROM messages WHERE owner_id=$1 AND conversation_id=$2
                  AND (execution_id IS DISTINCT FROM $3 OR step_key<>$4)
                ORDER BY {MessageOrder(tx)} LIMIT $5
                """, [ctx.OwnerId, conversationId, ctx.Id, ctx.Key, HistoryLimit], ctx.Ct);
            history.Reverse();
            return ((string?)conversationId, history);
        });
    }

    public static Task FinishAsync(RunContext ctx, string conversationId, string content) => ctx.WhileLeasedAsync(tx =>
        WriteAsync(tx, ctx.OwnerId, conversationId, ctx.Id, ctx.Key, "assistant", content, ctx.Ct));
}
