using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    private sealed record Upload(string Filename, byte[] Bytes, Dictionary<string, string> Fields)
    {
        public string Required(string key) => Fields.GetValueOrDefault(key) ?? throw Invalid($"Provide {key}");
    }

    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    private static async Task<byte[]> PartBytesAsync(Stream stream, int limit, CancellationToken ct, Func<AppError>? oversized = null)
    {
        using var output = new MemoryStream();
        var buffer = new byte[16384];
        int read;
        while ((read = await stream.ReadAsync(buffer, ct)) != 0)
        {
            if (output.Length + read > limit) throw oversized?.Invoke() ?? Invalid("The upload exceeds the permitted size");
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    private async Task<Upload> FormAsync(HttpRequest request, CancellationToken ct, params string[] allowed)
    {
        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var contentType) ||
            !contentType.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase) ||
            HeaderUtilities.RemoveQuotes(contentType.Boundary).Value is not { Length: > 0 and <= 128 } boundary)
            throw Invalid("Expected a multipart upload");

        // Stream parts in order without ASP.NET's disk buffering of private recordings.
        var fields = new Dictionary<string, string>(StringComparer.Ordinal);
        Upload? file = null;
        try
        {
            var reader = new MultipartReader(boundary, request.Body);
            while (await reader.ReadNextSectionAsync(ct) is { } part)
            {
                if (file != null) throw Invalid("Send the file after the form fields");
                if (!ContentDispositionHeaderValue.TryParse(part.ContentDisposition, out var disposition) ||
                    !disposition.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase) ||
                    HeaderUtilities.RemoveQuotes(disposition.Name).Value is not { } name)
                    throw Invalid("Invalid upload field");

                var filename = disposition.FileNameStar.HasValue ? disposition.FileNameStar : disposition.FileName;
                if (filename.HasValue)
                {
                    if (name != "file" || HeaderUtilities.RemoveQuotes(filename).Value is not { Length: > 0 } label)
                        throw Invalid("Provide one named file");
                    var bytes = await PartBytesAsync(part.Body, app.Config.UploadBytes, ct);
                    if (bytes.Length == 0) throw Invalid("Provide a non-empty file");
                    file = new(label, bytes, fields);
                }
                else
                {
                    if (!allowed.Contains(name) || fields.ContainsKey(name))
                        throw Invalid("The upload contains duplicate or unexpected fields");
                    fields[name] = StrictUtf8.GetString(await PartBytesAsync(part.Body, 64000, ct));
                }
            }
        }
        catch (Exception error) when (error is InvalidDataException or IOException or ArgumentException)
        {
            ct.ThrowIfCancellationRequested();
            throw Invalid("Invalid or incomplete multipart upload");
        }
        return file ?? throw Invalid("Choose a file to upload");
    }

    private static string ArtifactExpiry(Db db, string days) =>
        db.Sql($"now()+{days}*interval '1 day'", $"time_add(now(),{days}*86400000)");

    private async Task<JsonObject> StageAsync(HttpContext http, CancellationToken ct)
    {
        var file = await FormAsync(http.Request, ct, "sourceId", "activity");
        var sourceId = Api.Id(file.Required("sourceId"));
        JsonObject metadata;
        try
        {
            metadata = JsonNode.Parse(file.Required("activity"), documentOptions: StrictJson) as JsonObject
                ?? throw Invalid("Provide the activity metadata as JSON");
        }
        catch (JsonException) { throw Invalid("Provide the activity metadata as JSON"); }
        metadata["stravaId"] = NumericId(metadata["stravaId"]) ?? throw Invalid("Invalid Strava activity ID");
        var activity = Schema.Parse("activity", metadata);
        var ownerId = http.OwnerId();
        var source = await app.Connections.GetAsync(ownerId, sourceId, "strava", ct);
        if (ownerId != source.OwnerId) throw Forbidden();
        CheckSource(source);
        var prepared = ActivityFiles.Prepare(file.Filename, file.Bytes, activity, app.Config.UploadBytes);
        await StoreOriginalAsync(source, activity, file.Filename, file.Bytes, prepared.Format, replace: true, ct);
        return activity;
    }

    private Task StoreOriginalAsync(Connection source, JsonObject activity, string filename, byte[] bytes, string format,
        bool replace, CancellationToken ct) =>
        app.Db.TransactionAsync(async tx =>
        {
            await app.Connections.LockAsync(tx, source.OwnerId, [source.Id], ct);
            var expiry = ArtifactExpiry(tx, "coalesce(CAST(settings->>'artifactDays' AS int),$7)");
            // A replacement within the same clock tick must not match the old import's cleanup.
            var version = tx.Sql("greatest(now(),activity_files.created_at+interval '1 microsecond')",
                "greatest(now(),time_add(activity_files.created_at,1))");
            var stored = await tx.ExecuteAsync($"""
                INSERT INTO activity_files(owner_id,source_id,strava_id,activity,filename,bytes,expires_at)
                SELECT $1,$2,$3,$4,$5,$6,{expiry} FROM platform WHERE id=1
                ON CONFLICT(owner_id,source_id,strava_id) DO UPDATE SET activity=excluded.activity,
                    filename=excluded.filename,bytes=excluded.bytes,expires_at=excluded.expires_at,created_at={version}
                WHERE $8 OR activity_files.expires_at<=now()
                """, [source.OwnerId, source.Id, activity.Str("stravaId"), activity, filename, bytes,
                    Schema.Parse("platform", new()).Int("artifactDays"), replace], ct);
            if (stored != 0)
                await tx.AuditAsync(source.OwnerId, "fitness.file_staged", source.Id, J.Object(new { format }), ct);
        }, ct);

    private async Task<JsonObject> MigrateAsync(HttpContext http, CancellationToken ct)
    {
        var file = await FormAsync(http.Request, ct, "sourceId", "destinationId", "dryRun");
        if (!Regex.IsMatch(file.Filename, @"\A[^/\\\r\n]+\.json\z", RegexOptions.IgnoreCase))
            throw Invalid("Select a JSON state file");
        var dryRun = file.Fields.GetValueOrDefault("dryRun") switch
        {
            null or "true" => true,
            "false" => false,
            _ => throw Invalid("Invalid dryRun value")
        };
        return await MigrateStateAsync(http.OwnerId(), Api.Id(file.Required("sourceId")),
            Api.Id(file.Required("destinationId")), file.Bytes, dryRun, ct);
    }

    private static string? QueryField(IQueryCollection query, string key)
    {
        if (!query.TryGetValue(key, out var values)) return null;
        return values.Count == 1 ? values[0] : throw Invalid("Duplicate query parameter");
    }

    private Task<JsonObject> HistoryAsync(HttpContext http, CancellationToken ct)
    {
        var query = http.Request.Query;
        string? FilterId(string key) => QueryField(query, key) is string id ? Api.Id(id) : null;
        var status = QueryField(query, "status")?.Trim();
        if (status is { Length: 0 or > 120 }) throw Invalid("Invalid synchronization status");
        return RecordsAsync(http.OwnerId(), FilterId("sourceId"), FilterId("destinationId"), status, http.Page(), ct);
    }

    private static string RecordColumns(Db db)
    {
        var updated = db.Sql("to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
            "CAST(updated_at AS text)");
        return $"""
            id,source_id AS "sourceId",destination_id AS "destinationId",strava_id AS "stravaId",
            title,activity_id AS "activityId",job_id AS "jobId",status,error,attempts,{updated} AS "updatedAt"
            """;
    }

    private static string RunningExecution(Db db) => $"""
        EXISTS (SELECT 1 FROM executions e WHERE e.id=r.execution_id AND e.owner_id=r.owner_id
          AND e.status='running' AND e.lease_until>clock_timestamp()) AS {db.Sql("running", "\"bool:running\"")}
        """;

    private Task<JsonObject> RecordsAsync(string ownerId, string? sourceId, string? destinationId,
        string? status, PageRequest page, CancellationToken ct)
    {
        var db = app.Db;
        return db.PageAsync($"""
            SELECT {RecordColumns(db)} FROM sync_records
            WHERE owner_id=$1 AND (source_id=$2 OR $2 IS NULL)
              AND (destination_id=$3 OR $3 IS NULL) AND (status=$4 OR $4 IS NULL)
              AND (title {db.Like} $5 OR strava_id LIKE $5 OR job_id {db.Like} $5 OR activity_id {db.Like} $5)
            ORDER BY updated_at DESC,id
            """, [ownerId, sourceId, destinationId, status, $"%{page.Q}%"], page, ct);
    }

    private async Task<JsonObject> ImportStatusAsync(string ownerId, string destinationId, string jobId, CancellationToken ct)
    {
        var rows = await app.Db.QueryAsync($"""
            SELECT {RecordColumns(app.Db)} FROM sync_records WHERE owner_id=$1 AND destination_id=$2 AND job_id=$3
            """, [ownerId, destinationId, jobId], ct);
        return rows.Count == 1 ? rows[0] : throw NotFound();
    }

    private async Task<JsonObject> ReconcileAsync(HttpContext http, string id, CancellationToken ct)
    {
        var body = await http.BodyAsync();
        if (body.Count != 1 || Uuid(StringValue(body["activityId"])) is not string activityId)
            throw Invalid("Provide an Endurain activity UUID");
        var ownerId = http.OwnerId();
        var recordId = Api.Id(id);
        var record = await app.Db.OneAsync($"""
            SELECT {RecordColumns(app.Db)},source_account,destination_account,{RunningExecution(app.Db)}
            FROM sync_records r WHERE r.owner_id=$1 AND r.id=$2
            """, [ownerId, recordId], ct) ?? throw NotFound();
        if (record.Bool("running") || record.Str("status") == "completed")
            throw Conflict("This record is active or completed");
        var source = await app.Connections.GetAsync(ownerId, record.Str("sourceId"), "strava", ct);
        var target = await app.Connections.GetAsync(ownerId, record.Str("destinationId"), "endurain", ct);
        var scope = AccountScope(ownerId, source, target);
        if (record.Str("source_account") != scope.SourceAccount || record.Str("destination_account") != scope.DestinationAccount)
            throw Conflict("Restore the original synchronization accounts");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        var remote = await new Endurain(app, target).GetAsync(activityId, timeout.Token);
        if (!MatchesSource(remote, record.Str("stravaId")))
            throw Conflict("The selected activity has no matching Strava identifier or private source link");
        return await app.Db.TransactionAsync(async tx =>
        {
            await app.Connections.LockAsync(tx, ownerId, [source.Id, target.Id], ct);
            await LockIdentityAsync(tx, ownerId, scope.DestinationAccount, activityId, ct);
            var updated = await tx.OneAsync($"""
                UPDATE sync_records SET activity_id=$3,error=NULL,updated_at=now(),
                  job_id=CASE WHEN status='needs_reconciliation' THEN NULL ELSE job_id END,
                  job_route=CASE WHEN status='needs_reconciliation' THEN NULL ELSE job_route END,
                  status=CASE WHEN status='migrated' THEN status ELSE 'imported' END
                WHERE owner_id=$1 AND id=$2 AND attempts=$4 AND status=$5
                  AND activity_id IS NOT DISTINCT FROM $6
                  AND NOT EXISTS (SELECT 1 FROM sync_records
                    WHERE owner_id=$1 AND destination_account=$7 AND lower(activity_id)=$3
                      AND id<>$2 AND status<>'needs_reconciliation')
                RETURNING {RecordColumns(tx)}
                """, [ownerId, recordId, activityId, record.Int("attempts"), record.Str("status"),
                    record.Text("activityId"), scope.DestinationAccount], ct);
            if (updated == null) throw Conflict("The record changed or this Endurain activity is already linked");
            await tx.AuditAsync(ownerId, "fitness.reconciled", recordId, ct: ct);
            return updated;
        }, ct);
    }
}
