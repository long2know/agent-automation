namespace AgentAutomation;

internal sealed partial class Scheduler
{
    private const string WorkerColumns = ExecutionColumns + """
        ,spec AS "json:spec",ancestry AS "json:ancestry",lease_token AS "leaseToken",worker_id AS "workerId",
        elapsed_ms AS "elapsedMs",cancel_requested AS "bool:cancelRequested"
        """;

    internal sealed record Outcome(string Status, JsonNode? Result = null, AppError? Error = null, DateTimeOffset? Until = null)
    {
        public bool Terminal => Status is "succeeded" or "failed" or "cancelled";
        public string Message => Status switch
        {
            "succeeded" => "Execution completed",
            "failed" => Error?.Message ?? "Execution failed",
            "cancelled" => "Execution cancelled",
            "queued" => "Retry scheduled",
            "waiting" => "Execution paused",
            "approval" => "Awaiting approval",
            _ => throw Invalid("Invalid execution status")
        };
    }

    internal static Outcome Failure(Exception error, int attempt, int retryLimit, DateTimeOffset now)
    {
        if (error is Suspension { Reason: "waiting" or "approval" } pause)
            return new(pause.Reason, Until: pause.Until);
        if (error is not AppError failure)
            return new("failed", Error: new AppError(500, "execution_failed", "Execution failed unexpectedly"));
        if (failure.Retryable && attempt <= retryLimit)
        {
            var backoff = Math.Min(300, Math.Pow(2, attempt - 1)) * (1 + Random.Shared.NextDouble());
            var delay = Math.Ceiling(Math.Max(backoff, failure.RetryAfter ?? 0) * 1000);
            if (delay <= (DateTimeOffset.MaxValue - now).TotalMilliseconds)
                return new("queued", Error: failure, Until: now.AddMilliseconds(delay));
        }
        return new("failed", Error: failure);
    }

    private static Task RecordAsync(Db tx, string id, string type, string message, JsonObject? data, CancellationToken ct) =>
        tx.ExecuteAsync("INSERT INTO execution_events(execution_id,type,message,data) VALUES($1,$2,$3,$4)",
            [id, type, message, data], ct);

    private static string Duration(Db tx, string start)
    {
        var elapsed = tx.Sql($"extract(epoch FROM statement_timestamp()-{start})*1000", $"elapsed_ms(statement_timestamp(),{start})");
        return $"CAST(least(2147483647,greatest(0,{elapsed})) AS int)";
    }

    private static async Task<Outcome> CloseOutstandingAsync(Db tx, JsonObject run, Outcome outcome, CancellationToken ct)
    {
        const string reconcile = "A tool may have made changes. Verify its outcome before starting another run.";
        const string incomplete = "Execution ended without a confirmed result";
        var id = run.Str("id");
        var reason = outcome.Status == "succeeded" ? incomplete : outcome.Message;
        object?[] stepArgs = [id, outcome.Status == "cancelled" ? "cancelled" : "failed", reason];
        object?[] toolArgs = [.. stepArgs, run.Bool("dryRun"), reconcile];
        // Approval has not dispatched. A running write without a replay guarantee might have committed.
        const string uncertain = "status='running' AND NOT $4 AND effect IS DISTINCT FROM 'read' AND NOT resumable";
        var tools = $"""
            UPDATE tool_invocations SET status=CASE WHEN {uncertain} THEN 'needs_reconciliation' ELSE $2 END,
              error=CASE WHEN {uncertain} THEN $5 ELSE $3 END,duration_ms={Duration(tx, "created_at")}
            WHERE execution_id=$1 AND status IN ('running','approval','waiting') RETURNING status
            """;
        var steps = $"""
            UPDATE execution_steps SET status=$2,error=$3,duration_ms={Duration(tx, "started_at")}
            WHERE execution_id=$1 AND status IN ('running','approval','waiting') RETURNING key
            """;
        const string partial = "SELECT 1 FROM tool_invocations WHERE execution_id=$1 AND status='partial'";
        bool unconfirmed, interrupted, partialFailure;
        if (tx.IsSqlite)
        {
            var closedTools = await tx.QueryAsync(tools, toolArgs, ct);
            var closedSteps = await tx.QueryAsync(steps, stepArgs, ct);
            unconfirmed = closedTools.Any(row => row.Str("status") == "needs_reconciliation");
            interrupted = closedTools.Count > 0 || closedSteps.Count > 0;
            partialFailure = outcome.Status == "succeeded" && await tx.OneAsync($"{partial} LIMIT 1", [id], ct) != null;
        }
        else
        {
            var work = await tx.OneAsync($"""
                WITH tools AS ({tools}), steps AS ({steps})
                SELECT EXISTS (SELECT 1 FROM tools WHERE status='needs_reconciliation') AS unconfirmed,
                  EXISTS (SELECT 1 FROM tools) OR EXISTS (SELECT 1 FROM steps) AS interrupted,
                  EXISTS ({partial}) AS partial
                """, toolArgs, ct) ?? throw Conflict(incomplete);
            unconfirmed = work.Bool("unconfirmed");
            interrupted = work.Bool("interrupted");
            partialFailure = work.Bool("partial");
        }

        if (unconfirmed) await RecordAsync(tx, id, "tool.needs_reconciliation", reconcile, null, ct);
        if (outcome.Status != "succeeded") return outcome;
        if (unconfirmed) return new("failed", Error: new AppError(409, "needs_reconciliation", reconcile));
        if (interrupted) return new("failed", Error: new AppError(500, "execution_incomplete", incomplete));
        if (partialFailure) return new("failed", Error: new AppError(422, "partial_failure",
            "An operation completed only partially. Review the execution details."));
        return outcome;
    }

    // The caller holds the execution lock through approval cleanup, outbox and dependent writes.
    private async Task TransitionAsync(Db tx, JsonObject run, Outcome outcome, int elapsed, CancellationToken ct)
    {
        var ownerId = run.Str("ownerId");
        var id = run.Str("id");
        var result = outcome.Result;
        if (outcome.Terminal) outcome = await CloseOutstandingAsync(tx, run, outcome, ct);
        var until = outcome.Until;
        if (outcome.Status == "approval" && await tx.OneAsync("""
            SELECT 1 FROM approvals WHERE owner_id=$1 AND execution_id=$2 AND status='pending' LIMIT 1
            """, [ownerId, id], ct) == null)
        {
            // A decision landed between the approval commit and the workflow suspending.
            until = null;
        }
        var status = outcome.Status;
        var finished = await tx.OneAsync($"""
            UPDATE executions SET status=$3,elapsed_ms=$4,error=$5,result=$6,
              lease_token=NULL,lease_until=NULL,worker_id=NULL,cancel_requested=($3='cancelled'),
              available_at=coalesce($7,now()),updated_at=clock_timestamp(),
              finished_at=CASE WHEN $8 THEN clock_timestamp() END
            WHERE owner_id=$1 AND id=$2 RETURNING {ExecutionColumns}
            """, [ownerId, id, status, elapsed, outcome.Error?.Message, result, until, outcome.Terminal], ct)
            ?? throw NotFound();

        var data = new JsonObject { ["attempt"] = run.Int("attempt") };
        if (outcome.Error != null) data["code"] = outcome.Error.Code;
        if (until != null) data["availableAt"] = until.Value.Iso();
        await RecordAsync(tx, id, status, outcome.Message, data, ct);
        app.Log.LogInformation("Execution {ExecutionId}, automation {AutomationId}, worker {WorkerId}: {Status} after {DurationMs}ms, attempt {Attempt}, code {Code}",
            id, run.Text("automationId"), run.Text("workerId"), status, elapsed, run.Int("attempt"), outcome.Error?.Code);
        if (!outcome.Terminal) return;

        await tx.ExecuteAsync("UPDATE approvals SET status='expired' WHERE owner_id=$1 AND execution_id=$2 AND status='pending'",
            [ownerId, id], ct);
        if (run.Text("automationId") is { } automationId && !run.Bool("dryRun"))
            await tx.ExecuteAsync("""
                UPDATE automations SET last_run=$3,last_status=$4,last_duration_ms=$5 WHERE owner_id=$1 AND id=$2
                """, [ownerId, automationId, run.Date("startedAt") ?? run.Date("createdAt"), status, elapsed], ct);
        await app.Notifications.FinishedAsync(finished, run.Obj("spec"), tx, ct);
        await EnqueueDependentsAsync(tx, finished, run.Strings("ancestry"), ct);
    }

    public async Task CancelOwnerAsync(Db tx, string ownerId, CancellationToken ct)
    {
        // The caller has disabled and locked the owner. Fence workers first, then take a fresh
        // snapshot so a finalizer that already held its lease lock cannot leave a queued child behind.
        await tx.ExecuteAsync("UPDATE executions SET cancel_requested=true WHERE owner_id=$1 AND status='running'",
            [ownerId], ct);
        var runs = await tx.QueryAsync($"""
            SELECT {WorkerColumns} FROM executions WHERE owner_id=$1 AND status IN ('queued','waiting','approval')
            ORDER BY id {tx.Lock()}
            """, [ownerId], ct);
        foreach (var run in runs)
            await TransitionAsync(tx, run, new("cancelled"), run.Int("elapsedMs"), ct);
    }

    public Task CancelAsync(string ownerId, string executionId, CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        object?[] args = [ownerId, executionId];
        var run = await tx.OneAsync($"""
            SELECT {WorkerColumns},status='running' AND lease_until>clock_timestamp() AS "bool:leased"
            FROM executions WHERE owner_id=$1 AND id=$2 {tx.Lock()}
            """, args, ct) ?? throw NotFound();
        if (run["finishedAt"] != null || (run.Bool("leased") && run.Bool("cancelRequested"))) return;
        await tx.AuditAsync(ownerId, "execution.cancelled", executionId, ct: ct);
        if (run.Bool("leased"))
        {
            await tx.ExecuteAsync("UPDATE executions SET cancel_requested=true WHERE owner_id=$1 AND id=$2", args, ct);
            await RecordAsync(tx, executionId, "cancel.requested", "Cancellation requested", null, ct);
        }
        else await TransitionAsync(tx, run, new("cancelled"), run.Int("elapsedMs"), ct);
    }, ct);
}
