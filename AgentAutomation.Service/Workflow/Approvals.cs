namespace AgentAutomation;

internal sealed partial class Workflows
{
    private const string ApprovalColumns = """
        id,execution_id AS "executionId",action,details AS "json:details",
        expires_at AS "date:expiresAt",created_at AS "date:createdAt"
        """;

    public void Map(RouteGroupBuilder api)
    {
        api.MapGet("/approvals", ListApprovalsAsync);
        api.MapPost("/approvals/{id}", DecideAsync);
    }

    public async Task ApproveAsync(RunContext ctx, string key, string action, JsonObject details)
    {
        if (ctx.DryRun) return;
        var proposal = J.Object(new { key, action, details });
        Schema.Safe(proposal);
        var request = await ctx.WhileLeasedAsync(async tx =>
        {
            object?[] args = [ctx.OwnerId, ctx.Id, key, action, proposal.Obj("details")];
            var existing = await tx.OneAsync($"""
                SELECT id,status,expires_at AS "date:expiresAt",expires_at<=clock_timestamp() AS "bool:overdue",
                  action=$4 AND {tx.JsonEqual("details", "$5")} AS "bool:matches"
                FROM approvals WHERE owner_id=$1 AND execution_id=$2 AND key=$3 {tx.Lock()}
                """, args, ctx.Ct);
            if (existing != null)
            {
                if (!existing.Bool("matches")) throw Conflict("Approval does not match the proposed action and inputs");
                if (existing.Str("status") != "pending" || !existing.Bool("overdue")) return existing;
                await tx.ExecuteAsync("UPDATE approvals SET status='expired' WHERE owner_id=$1 AND execution_id=$2 AND id=$3",
                    [ctx.OwnerId, ctx.Id, existing.Str("id")], ctx.Ct);
                await RecordApprovalAsync(tx, ctx.OwnerId, ctx.Id, existing.Str("id"), "expired", ctx.Ct);
                existing["status"] = "expired";
                return existing;
            }

            var expiry = tx.Sql("clock_timestamp()+$6*interval '1 second'", "time_add(clock_timestamp(),$6*1000)");
            var pending = await tx.OneAsync($"""
                INSERT INTO approvals(owner_id,execution_id,key,action,details,expires_at)
                VALUES ($1,$2,$3,$4,$5,{expiry})
                RETURNING id,status,expires_at AS "date:expiresAt"
                """, [.. args, ctx.Spec.Int("approvalSeconds", 86400)], ctx.Ct)
                ?? throw Conflict("Could not create approval request");
            var approvalId = pending.Str("id");
            await app.Notifications.SendAsync(new Delivery(ctx.OwnerId, $"Approval required for {ctx.Run.Str("name")}",
                $"approval:{approvalId}", ctx.Id, Urgent: true), tx, ctx.Ct);
            await RecordApprovalAsync(tx, ctx.OwnerId, ctx.Id, approvalId, "pending", ctx.Ct);
            return pending;
        });

        // Persist both the original proposal and any later expiry before pausing or refusing the action.
        switch (request.Str("status"))
        {
            case "pending":
                throw new Suspension(request.Date("expiresAt") ?? throw Conflict("Missing approval expiry"), "approval");
            case "rejected":
                throw new AppError(403, "approval_rejected", "The proposed action was rejected");
            case "expired":
                throw new AppError(410, "approval_expired", "The approval request expired");
            case "approved":
                return;
            default:
                throw Conflict("Invalid approval state");
        }
    }

    private static async Task RecordApprovalAsync(Db tx, string ownerId, string executionId,
        string approvalId, string status, CancellationToken ct)
    {
        var action = status == "pending" ? "requested" : status;
        await tx.AuditAsync(ownerId, $"approval.{action}", approvalId, J.Object(new { executionId }), ct);
        await tx.ExecuteAsync("INSERT INTO execution_events(execution_id,type,message,data) VALUES ($1,$2,$3,$4)",
            [executionId, $"approval.{action}", $"Approval {action}", J.Object(new { approvalId })], ct);
    }

    private Task<JsonObject> ListApprovalsAsync(HttpContext http, CancellationToken ct)
    {
        var page = http.Page();
        var query = http.Request.Query;
        var status = query.TryGetValue("status", out var filter) ? filter.ToString() : null;
        if (status is not (null or "pending" or "approved" or "rejected" or "expired")) throw Invalid("Invalid approval status");
        var executionId = query.TryGetValue("executionId", out var execution) ? Api.Id(execution.ToString()) : null;
        return app.Db.PageAsync($"""
            SELECT * FROM (
              SELECT {ApprovalColumns},CASE WHEN status='pending' AND expires_at<=now() THEN 'expired' ELSE status END AS status
              FROM approvals WHERE owner_id=$1 AND (execution_id=$2 OR $2 IS NULL) AND action {app.Db.Like} $3
            ) a WHERE (status=$4 OR $4 IS NULL) ORDER BY "date:createdAt" DESC,id
            """, [http.OwnerId(), executionId, $"%{page.Q}%", status], page, ct);
    }

    private async Task<JsonObject> DecideAsync(string id, HttpContext http, CancellationToken ct)
    {
        var ownerId = http.OwnerId();
        var approvalId = Api.Id(id);
        var body = await http.BodyAsync();
        if (body.Count != 1 || body["approve"]?.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("Expected an approval decision");
        var decision = body.Bool("approve") ? "approved" : "rejected";
        var result = await app.Db.TransactionAsync(async tx =>
        {
            // Match cancellation and suspension lock ordering: execution, then approval.
            var run = await tx.OneAsync($"""
                SELECT e.id,e.status IN ('running','approval') AND NOT e.cancel_requested AS "bool:active"
                FROM approvals a JOIN executions e ON e.id=a.execution_id AND e.owner_id=a.owner_id
                WHERE a.owner_id=$1 AND a.id=$2 {tx.Lock("FOR UPDATE OF e")}
                """, [ownerId, approvalId], ct) ?? throw NotFound();
            if (!run.Bool("active")) throw Conflict("This execution is no longer awaiting approval");
            var executionId = run.Str("id");
            var approval = await tx.OneAsync($"""
                UPDATE approvals SET status=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE $4 END
                WHERE owner_id=$1 AND execution_id=$2 AND id=$3 AND status='pending' RETURNING {ApprovalColumns},status
                """, [ownerId, executionId, approvalId, decision], ct)
                ?? throw Conflict("This request is no longer pending");
            await RecordApprovalAsync(tx, ownerId, executionId, approvalId, approval.Str("status"), ct);
            await tx.ExecuteAsync("""
                UPDATE executions SET available_at=now(),updated_at=now()
                WHERE owner_id=$1 AND id=$2 AND status='approval'
                """, [ownerId, executionId], ct);
            return approval;
        }, ct);
        if (result.Str("status") == "expired") throw Conflict("This request has expired");
        return result;
    }
}
