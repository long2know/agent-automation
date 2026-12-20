using System.Text;

namespace AgentAutomation;

internal sealed partial class Notifications(App app) : INotifications
{
    // A quiet in-app message is not in the inbox until delivered. Webhook retries stay visible.
    private const string Visible = "owner_id=$1 AND (channel_id IS NOT NULL OR status<>'pending')";
    private const string InvalidSettings = "Invalid notification settings.";

    public void Map(RouteGroupBuilder api)
    {
        api.MapGet("/notifications", (HttpContext http, CancellationToken ct) =>
        {
            var page = http.Page();
            return app.Db.PageAsync($"""
                SELECT id,execution_id AS "executionId",channel_id AS "channelId",
                  message,read AS "bool:read",status,attempts,error,created_at AS "date:createdAt"
                FROM notifications WHERE {Visible} AND message {app.Db.Like} $2 ORDER BY created_at DESC,id
                """, [http.OwnerId(), $"%{page.Q}%"], page, ct);
        });
        api.MapPost("/notifications/{id}/read", async (string id, HttpContext http, CancellationToken ct) =>
        {
            var changed = await app.Db.ExecuteAsync($"UPDATE notifications SET read=true WHERE {Visible} AND id=$2",
                [http.OwnerId(), Api.Id(id)], ct);
            if (changed == 0) throw NotFound();
            return Results.NoContent();
        });
    }

    public Task SendAsync(Delivery delivery, Db? tx = null, CancellationToken ct = default) =>
        (tx ?? app.Db).TransactionAsync(db => EnqueueAsync(db, delivery, false, ct), ct);

    public Task FinishedAsync(JsonObject run, JsonObject spec, Db tx, CancellationToken ct) =>
        tx.TransactionAsync(async db =>
        {
            var origin = (app.Config.PublicOrigin ?? "") + app.Config.BasePath;
            var delivery = await NotificationPolicy.CompletionAsync(db, run, spec, origin, ct);
            if (delivery != null) await EnqueueAsync(db, delivery, true, ct);
        }, ct);

    internal static DateTimeOffset? QuietUntil(JsonObject settings, DateTimeOffset now)
    {
        if (settings["quietHours"] is not JsonObject hours) return null;
        var start = TimeOnly.ParseExact(hours.Str("start"), "HH:mm", CultureInfo.InvariantCulture);
        var end = TimeOnly.ParseExact(hours.Str("end"), "HH:mm", CultureInfo.InvariantCulture);
        var zone = TimeZoneInfo.FindSystemTimeZoneById(settings.Str("timezone"));
        var local = TimeZoneInfo.ConvertTime(now, zone).DateTime;
        var clock = TimeOnly.FromDateTime(local);
        if (!clock.IsBetween(start, end)) return null;
        var day = start > end && clock >= start ? local.Date.AddDays(1) : local.Date;
        var release = day + end.ToTimeSpan();

        // A gap ends at the first valid minute. A repeated hour can have two future release times.
        while (zone.IsInvalidTime(release)) release = release.AddMinutes(1);
        if (zone.IsAmbiguousTime(release))
        {
            foreach (var offset in zone.GetAmbiguousTimeOffsets(release).OrderDescending())
            {
                var candidate = new DateTimeOffset(release, offset).ToUniversalTime();
                if (candidate > now) return candidate;
            }
        }
        return TimeZoneInfo.ConvertTimeToUtc(release, zone);
    }

    private bool TryQuietUntil(JsonNode? settings, out DateTimeOffset? until)
    {
        until = null;
        if (settings is not JsonObject input) return false;
        try
        {
            until = QuietUntil(Schema.Parse("settings", input), app.Now);
            return true;
        }
        catch (Exception error) when (error is AppError or TimeZoneNotFoundException or InvalidTimeZoneException or FormatException)
        {
            return false;
        }
    }

    private async Task EnqueueAsync(Db tx, Delivery delivery, bool finalizing, CancellationToken ct)
    {
        var message = NotificationText(delivery.Message);
        if (message.Length == 0 || string.IsNullOrWhiteSpace(delivery.DedupKey) ||
            delivery.DedupKey.Contains('\0') || Encoding.UTF8.GetByteCount(delivery.DedupKey) > 1024)
            throw Invalid("A notification requires a message and a valid deduplication key");
        if (delivery.ChannelId == null && delivery.ChannelRevision != null) throw Invalid("A webhook connection is required");

        // Check the grant and pin its revision without opening credentials or borrowing another connection.
        var recipient = await tx.OneAsync($"""
            SELECT u.settings AS "json:settings",c.id AS "channelId",c.access_revision AS "channelRevision",c.endpoint
            FROM users u LEFT JOIN (
              SELECT id,access_revision,config->>'endpoint' AS endpoint FROM connections c
              WHERE c.id=$3 AND c.kind='webhook' AND c.deleted_at IS NULL
                AND c.status NOT IN ('disconnecting','disconnected','authorization')
                AND (c.owner_id=$1 OR (c.visibility<>'private' AND EXISTS (
                  SELECT 1 FROM access_grants WHERE user_id=$1 AND connection_id=c.id)))
                AND EXISTS (SELECT 1 FROM users WHERE id=c.owner_id AND enabled)
              {tx.Lock("FOR SHARE OF c SKIP LOCKED")}
            ) c ON true
            WHERE u.id=$1 AND u.enabled AND (EXISTS (
              SELECT 1 FROM executions WHERE owner_id=u.id AND id=$2 AND NOT dry_run) OR $2 IS NULL)
            """, [delivery.OwnerId, delivery.ExecutionId, delivery.ChannelId], ct);
        if (recipient == null)
        {
            if (finalizing) return;
            throw NotFound();
        }

        var channelId = recipient.Text("channelId");
        int? revision = recipient["channelRevision"] == null ? null : recipient.Int("channelRevision");
        string? error = null;
        if (delivery.ChannelId != null)
        {
            try
            {
                if (channelId == null || revision == null || recipient.Str("endpoint").Length == 0) throw NotFound();
                if (delivery.ChannelRevision != null && delivery.ChannelRevision != revision)
                    throw Conflict("Webhook access changed. Review the destination before sending.");
                app.Endpoint(recipient.Str("endpoint"));
            }
            catch (AppError) when (finalizing)
            {
                // Delivery failure must not roll back the execution's terminal transition.
                error = "Webhook unavailable. Check the connection and its permissions.";
            }
        }

        DateTimeOffset? available = null;
        if (!delivery.Urgent && !TryQuietUntil(recipient["settings"], out available)) error = InvalidSettings;
        if (error != null) available = null;
        var status = error != null ? "failed" : channelId != null || available != null ? "pending" : "sent";
        var queued = await tx.OneAsync("""
            INSERT INTO notifications(owner_id,execution_id,channel_id,message,dedup_key,available_at,status,attempts,error,channel_revision)
            VALUES ($1,$2,$3,$4,$5,coalesce($6,now()),$7,$8,$9,$10)
            ON CONFLICT (owner_id,dedup_key) DO NOTHING
            RETURNING id,execution_id AS "executionId",status
            """, [delivery.OwnerId, delivery.ExecutionId, channelId, message, delivery.DedupKey,
                available, status, status == "sent" ? 1 : 0, error, revision], ct);
        if (queued != null) await RecordDeliveryAsync(tx, queued, null, ct);
    }

    private static async Task RecordDeliveryAsync(Db tx, JsonObject row, int? attempts, CancellationToken ct)
    {
        if (row.Text("executionId") is not { } executionId) return;
        var status = row.Str("status");
        var message = status switch
        {
            "sent" => "Notification delivered",
            "failed" => "Notification failed",
            _ => attempts == null ? "Notification queued" : "Notification retry scheduled"
        };
        var data = J.Object(new { notificationId = row.Str("id"), status });
        if (attempts.HasValue) data["attempts"] = attempts.Value;
        await tx.ExecuteAsync("INSERT INTO execution_events(execution_id,type,message,data) VALUES($1,'notification',$2,$3)",
            [executionId, message, data], ct);
    }
}
