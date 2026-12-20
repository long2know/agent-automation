namespace AgentAutomation;

internal sealed partial class Db : IAsyncDisposable
{
    public bool IsSqlite { get; }
    public string Sql(string postgres, string sqlite) => IsSqlite ? sqlite : postgres;
    public string Lock(string clause = "FOR UPDATE") => IsSqlite ? "" : clause;
    public string Like => Sql("ILIKE", "LIKE");
    public string InList(string param, string type = "uuid") => Sql($"=ANY({param}::{type}[])", $" IN (SELECT value FROM json_each({param}))");
    public string JsonEqual(string left, string right) => Sql($"{left}={right}::jsonb", $"json_equal({left},{right})");
    public Task TransactionAsync(Func<Db, Task> action, CancellationToken ct = default) =>
        TransactionAsync(async tx => { await action(tx); return true; }, ct);
    public async Task<JsonObject?> OneAsync(string sql, object?[]? args = null, CancellationToken ct = default) =>
        (await QueryAsync(sql, args, ct)).FirstOrDefault();
    public Task AuditAsync(string ownerId, string action, string? resourceId = null, JsonObject? details = null, CancellationToken ct = default) =>
        ExecuteAsync("INSERT INTO audit_events(owner_id,action,resource_id,details) VALUES ($1,$2,$3,$4)",
            [ownerId, action, resourceId, details ?? new JsonObject()], ct);
    public async Task<JsonObject> PageAsync(string sql, object?[] args, PageRequest page, CancellationToken ct = default)
    {
        var rows = await QueryAsync($"SELECT p.*, count(*) OVER() AS _total FROM ({sql}) p LIMIT ${args.Length + 1} OFFSET ${args.Length + 2}",
            [.. args, page.Limit, page.Offset], ct);
        var total = rows.FirstOrDefault().Int("_total");
        if (rows.Count == 0 && page.Offset > 0) total = (await OneAsync($"SELECT count(*) AS n FROM ({sql}) p", args, ct)).Int("n");
        foreach (var row in rows) row.Remove("_total");
        return new JsonObject { ["items"] = J.Array(rows), ["total"] = total };
    }
}
