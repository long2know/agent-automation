namespace AgentAutomation;

internal sealed partial class Notifications
{
    private const int MaxAttempts = 5;
    private const int LeaseMilliseconds = 90_000;
    private const int RetryWindowSeconds = 7 * 86400;
    private sealed record Outcome(string Status, string? Error = null, DateTimeOffset? Available = null, bool Deferred = false);

    public async Task DeliverAsync(CancellationToken ct)
    {
        if (ct.IsCancellationRequested) return;
        var db = app.Db;
        // Claim before network I/O. Keep the exact database timestamp, including PostgreSQL microseconds.
        var claims = await db.QueryAsync($"""
            WITH due AS MATERIALIZED (
              SELECT n.owner_id,n.id,u.enabled,u.settings FROM notifications n JOIN users u ON u.id=n.owner_id
              WHERE n.status='pending' AND n.available_at<=now()
              ORDER BY n.available_at,n.id LIMIT $1 {db.Lock("FOR UPDATE OF n SKIP LOCKED")}
            )
            UPDATE notifications SET attempts=attempts+1,
              available_at={db.Sql("now()+$2*interval '1 millisecond'", "time_add(now(),$2)")}
            WHERE (owner_id,id) IN (SELECT owner_id,id FROM due)
            RETURNING id,owner_id AS "ownerId",execution_id AS "executionId",
              channel_id AS "channelId",channel_revision AS "channelRevision",
              message,attempts,CAST(available_at AS text) AS lease,
              (SELECT enabled FROM due WHERE due.id=notifications.id) AS "bool:enabled",
              (SELECT settings FROM due WHERE due.id=notifications.id) AS "json:settings"
            """, [app.Config.WorkerConcurrency, LeaseMilliseconds], ct);
        await Task.WhenAll(claims.Select(claim => ProcessAsync(claim, ct)));
    }

    private async Task ProcessAsync(JsonObject claim, CancellationToken ct)
    {
        var outcome = await AttemptAsync(claim, ct);
        var attempts = Math.Min(MaxAttempts, claim.Int("attempts") - (outcome.Deferred ? 1 : 0));
        // Even on shutdown, durably reschedule interrupted work. Only the current lease may write history.
        var applied = await app.Db.TransactionAsync(async tx =>
        {
            var row = await tx.OneAsync($"""
                UPDATE notifications SET status=$4,error=$5,available_at=coalesce($6,now()),attempts=$7
                WHERE owner_id=$1 AND id=$2 AND status='pending' AND attempts=$3
                  AND available_at={tx.Sql("$8::timestamptz", "$8")}
                RETURNING id,execution_id AS "executionId",status
                """, [claim.Str("ownerId"), claim.Str("id"), claim.Int("attempts"), outcome.Status, outcome.Error,
                    outcome.Available, attempts, claim.Str("lease")]);
            if (row == null) return false;
            if (!outcome.Deferred) await RecordDeliveryAsync(tx, row, attempts, CancellationToken.None);
            return true;
        });
        if (applied && outcome.Error != null)
            app.Log.LogWarning("Notification delivery did not complete: {NotificationId} {ExecutionId} {Status} {Attempts}",
                claim.Str("id"), claim.Text("executionId"), outcome.Status, attempts);
    }

    private async Task<Outcome> AttemptAsync(JsonObject claim, CancellationToken ct)
    {
        if (!claim.Bool("enabled")) return new("failed", "Notification account disabled.");
        var attempts = claim.Int("attempts");
        if (attempts > MaxAttempts)
            return new("failed", "Delivery interrupted. Check the destination before resending.");
        if (ct.IsCancellationRequested) return new("pending", Deferred: true);
        if (!TryQuietUntil(claim["settings"], out var available)) return new("failed", InvalidSettings);
        if (available != null) return new("pending", Available: available, Deferred: true);
        if (claim["channelId"] != null || claim["channelRevision"] != null)
        {
            try { await WebhookAsync(claim, ct); }
            catch (Exception error) { return Failure(error as AppError, attempts, ct.IsCancellationRequested); }
        }
        return new("sent");
    }

    private Outcome Failure(AppError? problem, int attempt, bool interrupted)
    {
        if (problem?.Code == "conflict")
            return new("failed", "Webhook access changed. Review the destination before resending.");
        var transient = problem == null || problem.Retryable || problem.Status is 500 or 425;
        var error = interrupted ? "Delivery interrupted before confirmation."
            : problem?.Code == "webhook_response" ? $"Webhook returned HTTP {problem.Status}."
            : transient ? "Webhook temporarily unavailable." : "Webhook unavailable. Check the connection and permissions.";
        var minimum = problem?.RetryAfter ?? 0;
        if (transient && attempt < MaxAttempts && minimum <= RetryWindowSeconds)
        {
            var delay = Math.Max(minimum, 5 * Math.Pow(2, attempt - 1) * (1 + Random.Shared.NextDouble()));
            return new("pending", error, app.Now.AddSeconds(delay));
        }
        return new("failed", error);
    }
}
