namespace AgentAutomation;

internal sealed partial class Scheduler
{
    private const int LeaseMilliseconds = 30_000;
    private static readonly int DefaultConcurrency = Schema.Parse("platform", new()).Int("concurrency");
    private const string Priority = "ORDER BY e.priority DESC,e.available_at,e.created_at,e.id LIMIT 1";
    private const string Leased = "owner_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp()";

    private static string LeaseUntil(Db db, string duration) => db.Sql(
        $"statement_timestamp()+{duration}*interval '1 millisecond'", $"time_add(statement_timestamp(),{duration})");

    private Task<JsonObject?> ClaimAsync(string workerId, CancellationToken ct) =>
        app.Db.TransactionAsync<JsonObject?>(async tx =>
        {
            var eligible = $"""
                FROM executions e JOIN users u ON u.id=e.owner_id JOIN platform p ON p.id=1
                WHERE (
                  (e.status IN ('queued','waiting','approval') AND e.available_at<=statement_timestamp())
                  OR (e.status='running' AND e.lease_until<=statement_timestamp())
                  OR (e.status='approval' AND NOT EXISTS (
                    SELECT 1 FROM approvals WHERE owner_id=e.owner_id AND execution_id=e.id
                      AND status='pending' AND expires_at>statement_timestamp()))
                ) AND (e.cancel_requested OR (u.enabled AND (
                  SELECT count(*) FROM executions r WHERE r.owner_id=e.owner_id
                    AND r.status='running' AND r.lease_until>statement_timestamp()
                ) < coalesce(CAST(p.settings->>'concurrency' AS int),{DefaultConcurrency})))
                """;
            // Recheck capacity in a new READ COMMITTED statement after serializing this owner's admissions.
            var owner = await tx.OneAsync($"SELECT u.id {eligible} {Priority} {tx.Lock("FOR NO KEY UPDATE OF u")}", ct: ct);
            if (owner == null) return null;
            var interrupted = tx.Sql("greatest(0,extract(epoch FROM e.lease_until-e.updated_at)*1000)::int",
                "greatest(0,elapsed_ms(e.lease_until,e.updated_at))");
            // SQLite RETURNING cannot reference a FROM alias. Materialize the prior state before replacing the lease.
            var run = await tx.OneAsync($"""
                WITH ready AS MATERIALIZED (
                  SELECT e.id AS target,e.status AS prior {eligible} AND e.owner_id=$1 {Priority}
                  {tx.Lock("FOR UPDATE OF e SKIP LOCKED")}
                )
                UPDATE executions AS e SET status='running',lease_token=gen_random_uuid(),worker_id=$2,
                  lease_until={LeaseUntil(tx, "$3")},
                  started_at=coalesce(e.started_at,statement_timestamp()),updated_at=statement_timestamp(),
                  attempt=CASE WHEN ready.prior='queued' THEN e.attempt+1 ELSE greatest(e.attempt,1) END,
                  elapsed_ms=e.elapsed_ms+CASE WHEN ready.prior='running' THEN {interrupted} ELSE 0 END,
                  error=NULL
                FROM ready WHERE e.owner_id=$1 AND e.id=ready.target
                RETURNING {WorkerColumns},{tx.Sql("ready.prior", "(SELECT prior FROM ready)")} AS prior
                """, [owner.Str("id"), workerId, LeaseMilliseconds], ct);
            if (run == null) return null;
            var message = run.Str("prior") switch
            {
                "running" => "Recovering an interrupted execution",
                "queued" => "Execution started",
                _ => "Execution resumed"
            };
            await RecordAsync(tx, run.Str("id"), "running", message, J.Object(new { attempt = run.Int("attempt") }), ct);
            return run;
        }, ct);

    private async Task<bool> RenewAsync(PeriodicTimer heartbeat, object?[] identity, Func<int> elapsed,
        CancellationTokenSource active)
    {
        try
        {
            while (await heartbeat.WaitForNextTickAsync())
            {
                var row = await app.Db.OneAsync($"""
                    UPDATE executions SET elapsed_ms=$4,updated_at=statement_timestamp(),lease_until={LeaseUntil(app.Db, "$5")}
                    WHERE {Leased} RETURNING cancel_requested AS "bool:cancelRequested"
                    """, [.. identity, elapsed(), LeaseMilliseconds]);
                if (row != null && !row.Bool("cancelRequested")) continue;
                await active.CancelAsync();
                return row == null;
            }
            return false;
        }
        catch (Exception error)
        {
            app.Log.LogError("Lease renewal failed for execution {ExecutionId}: {Code}; stopping execution",
                identity[1], error is AppError failure ? failure.Code : error.GetType().Name);
            await active.CancelAsync();
            return true;
        }
    }

    private static Outcome TimedOut() => new("failed", Error: new AppError(408, "execution_timeout", "Execution timed out"));

    private async Task<Outcome> ExecuteAsync(RunContext ctx)
    {
        try
        {
            ctx.Ct.ThrowIfCancellationRequested();
            return new("succeeded", await app.Workflows.ExecuteAsync(ctx));
        }
        catch (Exception error)
        {
            ctx.Ct.ThrowIfCancellationRequested();
            if (error is not (AppError or Suspension))
                app.Log.LogError("Unexpected workflow failure in execution {ExecutionId}, automation {AutomationId}",
                    ctx.Id, ctx.AutomationId);
            return Failure(error, ctx.Run.Int("attempt"), ctx.Spec.Int("retryLimit"), app.Now);
        }
    }

    public async Task<bool> RunNextAsync(string workerId, CancellationToken ct)
    {
        if (ct.IsCancellationRequested) return false;
        var run = await ClaimAsync(workerId, ct);
        if (run == null) return false;
        var started = app.Clock.GetTimestamp();
        var prior = run.Int("elapsedMs");
        int Elapsed() => prior + (int)Math.Ceiling(app.Clock.GetElapsedTime(started).TotalMilliseconds);
        var budget = run.Obj("spec").Int("timeoutSeconds") * 1000;
        object?[] identity = [run.Str("ownerId"), run.Str("id"), run.Str("leaseToken")];
        app.Log.LogInformation("Execution {ExecutionId}, automation {AutomationId} claimed by {WorkerId}, source {Source}, attempt {Attempt}",
            run.Str("id"), run.Text("automationId"), workerId, run.Str("source"), run.Int("attempt"));

        using var deadline = new CancellationTokenSource(TimeSpan.FromMilliseconds(Math.Max(0, budget - prior)), app.Clock);
        using var active = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
        var heartbeat = new PeriodicTimer(TimeSpan.FromSeconds(1), app.Clock);
        var renewal = RenewAsync(heartbeat, identity, Elapsed, active);
        Outcome outcome;
        try
        {
            if (run.Bool("cancelRequested")) outcome = new("cancelled");
            else if (prior >= budget) outcome = TimedOut();
            else
            {
                var ctx = new RunContext(app, run, "workflow", active.Token);
                // An adapter that ignores cancellation must not hold the worker or extend the lease.
                outcome = await ExecuteAsync(ctx).WaitAsync(active.Token);
            }
        }
        catch (OperationCanceledException) when (active.IsCancellationRequested)
        {
            outcome = ct.IsCancellationRequested ? new("waiting", Until: app.Now)
                : deadline.IsCancellationRequested ? TimedOut() : new("cancelled");
        }
        finally { heartbeat.Dispose(); }
        var lost = await renewal;
        if (lost) return true;

        // A graceful shutdown still needs to release its lease and persist the resume point.
        var duration = Elapsed();
        await app.Db.TransactionAsync(async tx =>
        {
            var current = await tx.OneAsync($"SELECT {WorkerColumns} FROM executions WHERE {Leased} {tx.Lock()}", identity);
            if (current == null) return;
            if (current.Bool("cancelRequested")) outcome = new("cancelled");
            else if (duration >= budget) outcome = TimedOut();
            await TransitionAsync(tx, current, outcome, duration, CancellationToken.None);
        });
        return true;
    }
}
