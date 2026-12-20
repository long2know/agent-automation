namespace AgentAutomation;

internal sealed class Worker(App app) : BackgroundService
{
    private static readonly string WorkerId = Environment.MachineName;

    public static async Task<bool> ReadyAsync(Db db, CancellationToken ct) =>
        await db.OneAsync("SELECT 1 FROM workers WHERE id=$1 AND last_seen>$2", [WorkerId, DateTimeOffset.UtcNow.AddSeconds(-30)], ct) != null;

    public static Task CleanupAsync(App app, CancellationToken ct) => app.Db.TransactionAsync(async tx =>
    {
        var row = await tx.OneAsync("SELECT settings FROM platform WHERE id=1", ct: ct) ?? throw Invalid("Missing platform settings");
        var policy = Schema.Parse("platform", row.Obj("settings"));
        var expiry = app.Now.AddDays(-policy.Int("executionDays"));
        await tx.ExecuteAsync("DELETE FROM activity_files WHERE expires_at<=now() OR created_at<$1",
            [app.Now.AddDays(-policy.Int("artifactDays"))], ct);
        await tx.ExecuteAsync("""
            DELETE FROM conversations AS c WHERE updated_at<$1
            AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.conversation_id=c.id AND e.finished_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM messages m JOIN executions e ON e.id=m.execution_id
              WHERE m.owner_id=c.owner_id AND m.conversation_id=c.id AND e.finished_at IS NULL)
            """, [app.Now.AddDays(-policy.Int("conversationDays"))], ct);
        await tx.ExecuteAsync("DELETE FROM executions WHERE finished_at<$1", [expiry], ct);
        await tx.ExecuteAsync("DELETE FROM notifications WHERE status<>'pending' AND created_at<$1", [expiry], ct);
        await tx.ExecuteAsync("DELETE FROM workers WHERE last_seen<$1", [app.Now.AddDays(-1)], ct);
    }, ct);

    private async Task Poll(string name, int delay, Func<Task<bool>> run, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            var wait = delay;
            try
            {
                if (await run()) continue;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                app.Log.LogError("Worker {WorkerId} operation {Operation} failed: {Code}", WorkerId, name,
                    ex is AppError error ? error.Code : ex.GetType().Name);
                wait = 5000;
            }
            await Task.Delay(wait, ct);
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        Task Periodic(string name, int ms, Func<Task> action) => Poll(name, ms, async () =>
        {
            await action();
            return false;
        }, stoppingToken);
        var tasks = new List<Task>
        {
            Periodic("heartbeat", 5000, () => app.Db.ExecuteAsync(
                "INSERT INTO workers(id) VALUES ($1) ON CONFLICT(id) DO UPDATE SET last_seen=now()", [WorkerId], stoppingToken)),
            Periodic("schedule", 2000, () => app.Scheduler.TickAsync(stoppingToken)),
            Periodic("delivery", 2000, () => app.Notifications.DeliverAsync(stoppingToken)),
            Periodic("retention", 3600000, () => CleanupAsync(app, stoppingToken))
        };
        for (var i = 0; i < app.Config.WorkerConcurrency; i++)
            tasks.Add(Poll("execute", 750, () => app.Scheduler.RunNextAsync(WorkerId, stoppingToken), stoppingToken));
        try { await Task.WhenAll(tasks); }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
        finally { await app.Db.ExecuteAsync("DELETE FROM workers WHERE id=$1", [WorkerId]); }
    }
}
