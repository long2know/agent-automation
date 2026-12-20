namespace AgentAutomation;

internal sealed partial class Scheduler
{
    internal const string ExecutionColumns = """
        id,owner_id AS "ownerId",automation_id AS "automationId",conversation_id AS "conversationId",
        name,status,source,dry_run AS "bool:dryRun",attempt,created_at AS "date:createdAt",
        updated_at AS "date:updatedAt",started_at AS "date:startedAt",finished_at AS "date:finishedAt",
        error,result AS "json:result"
        """;

    public async Task<JsonObject> EnqueueAsync(Enqueue request, Db? tx = null, CancellationToken ct = default)
    {
        var ownerId = request.OwnerId;
        var automationId = request.AutomationId;
        JsonObject? inline = null;
        if (automationId == null)
        {
            inline = ParseAutomation(request.Spec ?? throw Invalid("An automation is required"));
            // Chat verifies routing before opening its conversation transaction.
            if (tx == null || request.Source != "chat") await CheckConnectionsAsync(ownerId, inline, ct);
        }

        async Task<JsonObject> EnqueueInTransaction(Db db)
        {
            if (await db.OneAsync($"SELECT id FROM users WHERE id=$1 AND enabled {db.Lock("FOR SHARE")}", [ownerId], ct) == null)
                throw NotFound();
            var spec = inline;
            if (automationId != null)
            {
                var job = await db.OneAsync($"""
                    SELECT spec AS "json:spec" FROM automations WHERE owner_id=$1 AND id=$2 {db.Lock("FOR KEY SHARE")}
                    """, [ownerId, automationId], ct) ?? throw NotFound();
                spec = job.Obj("spec");
                if (request.Ancestry?.Contains(automationId, StringComparer.OrdinalIgnoreCase) == true)
                    throw Invalid("Circular automation dependency");
            }
            if (spec == null) throw Invalid("An automation is required");
            if (request.Source == "webhook" && (automationId == null || spec.Obj("trigger").Str("type") != "webhook"))
                throw NotFound();
            if (request.Source != "manual" && !spec.Bool("enabled")) throw Conflict("Automation is paused");
            if (request.ConversationId is { } conversationId && await db.OneAsync(
                "SELECT 1 FROM conversations WHERE owner_id=$1 AND id=$2", [ownerId, conversationId], ct) == null)
                throw NotFound();
            await CheckAgentsAsync(db, ownerId, spec, ct);
            var queued = await QueueAsync(db, [request with { Spec = spec }], ct);
            var run = queued.SingleOrDefault() ?? throw Conflict("An execution is already active");
            if (automationId != null)
                await db.AuditAsync(ownerId, "automation.run", automationId,
                    J.Object(new { executionId = run.Str("id"), request.Source, request.DryRun }), ct);
            return run;
        }

        return tx == null ? await app.Db.TransactionAsync(EnqueueInTransaction, ct) : await EnqueueInTransaction(tx);
    }

    private static async Task<List<JsonObject>> QueueAsync(Db tx, Enqueue[] snapshots, CancellationToken ct)
    {
        if (snapshots.Length == 0) return [];
        // The partial unique indexes arbitrate concurrent submissions across every trigger source.
        var select = tx.Sql("""
            SELECT "ownerId","automationId","conversationId",spec,source,"dryRun",coalesce(ancestry,'{}'),(spec->>'priority')::int
            FROM jsonb_to_recordset($1::jsonb) AS r("ownerId" uuid,"automationId" uuid,"conversationId" uuid,
              spec jsonb,source text,"dryRun" boolean,ancestry uuid[])
            """, """
            SELECT value->>'ownerId',value->>'automationId',value->>'conversationId',value->'spec',
              value->>'source',value->>'dryRun',coalesce(value->>'ancestry','[]'),value->'spec'->>'priority'
            FROM json_each($1) WHERE true
            """);
        var insert = $"""
            INSERT INTO executions(owner_id,automation_id,conversation_id,spec,source,dry_run,ancestry,priority)
            {select} ON CONFLICT DO NOTHING RETURNING {ExecutionColumns}
            """;
        object?[] args = [J.Node(snapshots)];
        if (!tx.IsSqlite)
            return await tx.QueryAsync($"""
                WITH queued AS ({insert}), events AS (
                  INSERT INTO execution_events(execution_id,type,message)
                  SELECT id,'queued','Execution queued' FROM queued
                ) SELECT * FROM queued
                """, args, ct);

        // SQLite cannot use a data-modifying CTE. Only returned rows get events, in the same transaction.
        var rows = await tx.QueryAsync(insert, args, ct);
        if (rows.Count != 0)
            await tx.ExecuteAsync("""
                INSERT INTO execution_events(execution_id,type,message)
                SELECT value,'queued','Execution queued' FROM json_each($1)
                """, [rows.Select(r => r.Str("id")).ToArray()], ct);
        return rows;
    }

    public Task TickAsync(CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        await DrainCompletionsAsync(tx, ct);
        var due = await tx.QueryAsync($"""
            SELECT a.owner_id AS "ownerId",a.id,a.spec AS "json:spec",a.next_run AS "date:due",now() AS "date:now",
              e.id IS NOT NULL AS "bool:active"
            FROM automations a JOIN users u ON u.id=a.owner_id AND u.enabled
            LEFT JOIN executions e ON e.automation_id=a.id AND e.owner_id=a.owner_id
              AND e.status IN ('queued','running','waiting','approval')
            WHERE a.enabled AND a.next_run<=now()
              AND (e.id IS NULL OR a.spec->'trigger'->>'missed'='skip')
            ORDER BY a.next_run,a.id LIMIT 50
            {tx.Lock("FOR NO KEY UPDATE OF a SKIP LOCKED FOR SHARE OF u SKIP LOCKED")}
            """, ct: ct);
        if (due.Count == 0) return;
        var requests = new List<Enqueue>();
        var cursors = new List<(string Owner, string Id, DateTimeOffset? Next, bool Skip)>();
        foreach (var job in due)
        {
            var owner = job.Str("ownerId");
            var id = job.Str("id");
            var spec = job.Obj("spec");
            try
            {
                var trigger = Schema.Parse("trigger", spec.Obj("trigger"));
                var (enqueue, next) = Schedule.Advance(trigger, job.Date("due") ?? throw Invalid("Missing schedule cursor"),
                    job.Date("now") ?? app.Now);
                if (enqueue && !job.Bool("active")) requests.Add(new(owner, "schedule", id, spec));
                cursors.Add((owner, id, next, trigger.Str("missed") == "skip"));
            }
            catch (Exception error) when (error is AppError { Code: "invalid" }
                or FormatException or ArgumentOutOfRangeException or InvalidTimeZoneException)
            {
                // Retain the definition and cursor for repair, but don't let a bad row repeatedly occupy the due window.
                var reason = error is AppError ? error.Message : "Invalid schedule date or time zone";
                app.Log.LogError("Pausing automation {AutomationId} for owner {OwnerId}: invalid stored schedule ({Reason})",
                    id, owner, reason);
                await tx.ExecuteAsync($"""
                    UPDATE automations SET spec=$3,updated_at={Revision(tx)} WHERE owner_id=$1 AND id=$2
                    """, [owner, id, spec.With(new { enabled = false })], ct);
                await tx.AuditAsync(owner, "automation.schedule_invalid", id, J.Object(new { reason }), ct);
            }
        }
        var queued = await QueueAsync(tx, requests.ToArray(), ct);
        var accepted = queued.Select(row => row.Str("automationId")).ToHashSet();
        var advanced = cursors.Where(c => c.Skip || accepted.Contains(c.Id))
            .Select(c => new { owner = c.Owner, id = c.Id, due = c.Next?.Iso() }).ToArray();
        if (advanced.Length == 0) return;
        var batch = tx.Sql("jsonb_to_recordset($1::jsonb) AS batch(owner uuid,id uuid,due timestamptz)",
            "(SELECT value->>'owner' AS owner,value->>'id' AS id,value->>'due' AS due FROM json_each($1)) batch");
        await tx.ExecuteAsync($"""
            UPDATE automations AS a SET next_run=batch.due FROM {batch}
            WHERE a.owner_id=batch.owner AND a.id=batch.id
            """, [J.Node(advanced)], ct);
    }, ct);

    private static async Task EnqueueDependentsAsync(Db tx, JsonObject run, string[] ancestors, CancellationToken ct)
    {
        if (run.Text("automationId") is not { } parent || run.Bool("dryRun") || run.Str("status") != "succeeded") return;
        var ownerId = run.Str("ownerId");
        string[] ancestry = [.. ancestors, parent];
        var jobs = await tx.QueryAsync($"""
            SELECT a.id,a.spec AS "json:spec",
              EXISTS (SELECT 1 FROM executions e WHERE e.owner_id=a.owner_id AND e.automation_id=a.id
                AND e.status IN ('queued','running','waiting','approval')) AS "bool:active",
              EXISTS (SELECT 1 FROM completion_occurrences o WHERE o.owner_id=a.owner_id
                AND o.automation_id=a.id AND o.after_id=a.after_id) AS "bool:pending"
            FROM automations a JOIN users u ON u.id=a.owner_id AND u.enabled
            WHERE a.owner_id=$1 AND a.after_id=$2 AND a.enabled AND NOT (a.id {tx.InList("$3")})
              AND a.spec->'trigger'->>'type'='completion'
            ORDER BY a.id {tx.Lock("FOR KEY SHARE OF a")}
            """, [ownerId, parent, ancestry], ct);
        if (jobs.Count == 0) return;
        var immediate = jobs.Where(job => !job.Bool("active") && !job.Bool("pending"))
            .Select(job => new Enqueue(ownerId, "completion", job.Str("id"), job.Obj("spec"), Ancestry: ancestry));
        var queued = await QueueAsync(tx, immediate.ToArray(), ct);
        var accepted = queued.Select(row => row.Str("automationId")).ToHashSet();
        // A manual run may win the unique index after the read. Do not overtake an undrained backlog.
        var deferred = jobs.Where(job => !accepted.Contains(job.Str("id")) && (job.Obj("spec").Obj("trigger").Str("missed") switch
        {
            "catchup" => true,
            "once" => !job.Bool("pending"),
            _ => false
        })).Select(job => job.Str("id")).ToArray();
        if (deferred.Length == 0) return;
        await tx.ExecuteAsync($"""
            INSERT INTO completion_occurrences(owner_id,automation_id,after_id,source_execution_id,ancestry)
            SELECT $1,value,$3,$4,$5 FROM {tx.Sql("unnest($2::uuid[]) ids(value)", "json_each($2)")} WHERE true
            ON CONFLICT(automation_id,source_execution_id) DO NOTHING
            """, [ownerId, deferred, parent, run.Str("id"), ancestry], ct);
    }

    private static async Task DrainCompletionsAsync(Db tx, CancellationToken ct)
    {
        // Only the oldest outstanding occurrence of each idle job can be claimed on a given tick.
        var rows = await tx.QueryAsync($"""
            SELECT o.id,o.owner_id AS "ownerId",o.automation_id AS "automationId",o.ancestry AS "json:ancestry",a.spec AS "json:spec"
            FROM completion_occurrences o
            JOIN automations a ON a.owner_id=o.owner_id AND a.id=o.automation_id AND a.after_id=o.after_id
            JOIN users u ON u.id=o.owner_id AND u.enabled
            WHERE a.enabled AND a.spec->'trigger'->>'type'='completion'
              AND a.spec->'trigger'->>'missed'<>'skip' AND NOT (a.id {tx.InList("o.ancestry")})
              AND NOT EXISTS (SELECT 1 FROM completion_occurrences earlier
                WHERE earlier.owner_id=o.owner_id AND earlier.automation_id=o.automation_id
                  AND earlier.after_id=o.after_id AND earlier.id<o.id)
              AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.owner_id=o.owner_id AND e.automation_id=o.automation_id
                AND e.status IN ('queued','running','waiting','approval'))
            ORDER BY o.id LIMIT 50
            {tx.Lock("FOR UPDATE OF o SKIP LOCKED FOR KEY SHARE OF a SKIP LOCKED FOR SHARE OF u SKIP LOCKED")}
            """, ct: ct);
        if (rows.Count == 0) return;
        var requests = rows.Select(row => new Enqueue(row.Str("ownerId"), "completion", row.Str("automationId"),
            row.Obj("spec"), Ancestry: row.Strings("ancestry"))).ToArray();
        var queued = await QueueAsync(tx, requests, ct);
        if (queued.Count == 0) return;
        var accepted = queued.Select(run => run.Str("automationId")).ToHashSet();
        var consumed = rows.Where(row => accepted.Contains(row.Str("automationId"))).ToArray();
        var done = tx.Sql("SELECT * FROM unnest($1::uuid[],$2::bigint[])",
            "SELECT value,$2->>key FROM json_each($1)");
        await tx.ExecuteAsync($"DELETE FROM completion_occurrences WHERE (owner_id,id) IN ({done})",
            [consumed.Select(row => row.Str("ownerId")).ToArray(), consumed.Select(row => row.Long("id")).ToArray()], ct);
    }
}
