using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    internal sealed record ImportJob(string Id, string Route, int RetryAfter);

    internal sealed class Endurain
    {
        private const string Activities = "/api/v1/activities";
        private const int PollSeconds = 2;
        private const int PollBudget = 120;
        private const int MaxPolls = 60;
        private enum Operation { List, Read, Upload, Poll, Patch }
        private sealed record Reply(JsonNode? Data, string? Location, string? Etag, int? Retry);
        private sealed record JobStatus(string Id, string Status, string? ActivityId, string? Error);
        private readonly App app;
        private readonly string origin;
        private readonly string token;
        private readonly bool useKey;

        public Endurain(App app, Connection connection)
        {
            if (connection.Kind != "endurain") throw Invalid("An Endurain connection is required");
            var endpoint = app.Endpoint(connection.Config.Str("endpoint", "https://fitness.long2know.com"));
            if (endpoint.AbsolutePath is not ("/" or "/api/v1" or "/api/v1/")) throw Invalid("Use the Endurain server origin");
            token = connection.Credentials.Str("token");
            if (!Regex.IsMatch(token, @"\A[!-~]+\z")) throw Authorization("Provide an Endurain token");
            this.app = app;
            origin = endpoint.GetLeftPart(UriPartial.Authority);
            useKey = connection.Config.Str("auth") == "key";
        }

        private static AppError Malformed() => new(502, "invalid_response", "Invalid Endurain response");

        private static AppError Failure(int status, Operation operation, int? retry, JsonNode? data)
        {
            if (status is 401 or 403)
                return Authorization("Reauthorize Endurain with activity read, upload and write access");
            if (status == 429 || operation == Operation.Upload && status == 409)
                return new AppError(429, "rate_limited", "Endurain is limiting requests", retry ?? PollSeconds);
            if (operation == Operation.Upload)
            {
                if (data is JsonObject problem && StringValue(problem["type"]) == "urn:endurain:error:idempotency-key-reused")
                    return Ambiguous("Endurain already associates the import key with another file");
                if (status is >= 400 and < 500 and not 408)
                    return new AppError(status, "upload_rejected", $"Endurain refused the activity file (HTTP {status})");
                // A lost response or a server fault is not proof that the upload was refused.
                if (status != 503) return Ambiguous("Endurain upload acceptance could not be confirmed");
            }
            if (operation == Operation.Poll && status is >= 200 and < 300 ||
                operation != Operation.List && status is 404 or 410)
                return Ambiguous("Endurain could not confirm the saved import job or activity");
            return status switch
            {
                408 or 504 => new AppError(504, "timeout", "Endurain timed out", retry),
                >= 500 => new AppError(503, "unavailable", "Endurain is unavailable", retry),
                412 or 428 => new AppError(status, "metadata_conflict", "Read the latest Endurain activity before updating it"),
                >= 200 and < 300 => Malformed(),
                _ => new AppError(status, "endurain_rejected", $"Endurain refused the request (HTTP {status})")
            };
        }

        private async Task<Reply> SendAsync(string path, Operation operation, CancellationToken ct,
            HttpContent? content = null, string? key = null, string? etag = null)
        {
            var method = operation switch
            {
                Operation.Upload => HttpMethod.Post,
                Operation.Patch => HttpMethod.Patch,
                _ => HttpMethod.Get
            };
            using var request = new HttpRequestMessage(method, origin + path) { Content = content };
            if (useKey) request.Headers.Add("X-API-Key", token);
            else request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            if (key != null) request.Headers.Add("Idempotency-Key", QuoteKey(key));
            if (etag != null) request.Headers.Add("If-Match", etag);
            ct.ThrowIfCancellationRequested();
            HttpResponseMessage response;
            try { response = await app.SendAsync(request, ct); }
            catch (Exception) when (operation == Operation.Upload && !ct.IsCancellationRequested)
            {
                throw Ambiguous("Endurain upload response lost; reconcile the saved key");
            }
            using (response)
            {
                var status = (int)response.StatusCode;
                var expected = status == (operation == Operation.Upload ? 202 : 200) ||
                    operation == Operation.Patch && status == 204;
                var retry = RetryAfter(response, app.Now);
                JsonNode? data = null;
                if (expected && operation != Operation.Patch || operation == Operation.Upload && status == 422)
                {
                    try
                    {
                        var bytes = await ProviderHttp.ReadBytesAsync(response, ct, ResponseLimit);
                        data = JsonNode.Parse(bytes, documentOptions: StrictJson);
                    }
                    catch (Exception error) when (error is JsonException or IOException or HttpRequestException or AppError)
                    {
                        ct.ThrowIfCancellationRequested();
                        if (operation is Operation.Upload or Operation.Poll)
                            throw Ambiguous("Endurain returned an unreadable import response");
                        throw Malformed();
                    }
                }
                if (!expected) throw Failure(status, operation, retry, data);
                var location = response.Content.Headers.TryGetValues("Content-Location", out var locations)
                    ? string.Join(",", locations) : null;
                return new(data, location, response.Headers.ETag?.ToString(), retry);
            }
        }

        private static JsonObject? Activity(JsonNode? data)
        {
            if (data is not JsonObject item || Uuid(StringValue(item["id"])) is not string id) return null;
            foreach (var field in new[] { "name", "activity_type" })
                if (item.ContainsKey(field) && StringValue(item[field]) == null) return null;
            foreach (var field in new[] { "description", "private_notes" })
                if (item[field] != null && StringValue(item[field]) == null) return null;
            if (item["strava_activity_id"] != null)
            {
                if (NumericId(item["strava_activity_id"]) is not string stravaId) return null;
                item["strava_activity_id"] = stravaId;
            }
            if (item.ContainsKey("sources"))
            {
                if (item["sources"] is not JsonArray sources) return null;
                foreach (var raw in sources)
                    if (raw is not JsonObject source || StringValue(source["kind"]) == null ||
                        source["external_id"] != null && StringValue(source["external_id"]) == null) return null;
            }
            item["id"] = id;
            return item;
        }

        public static JsonObject Summary(JsonObject item)
        {
            var result = new JsonObject();
            foreach (var key in new[] { "id", "name", "activity_type", "strava_activity_id" })
                if (item.ContainsKey(key)) result[key] = item[key]?.DeepClone();
            foreach (var key in new[] { "distance", "total_elapsed_time", "total_ascent" })
            {
                if (!item.ContainsKey(key)) continue;
                if (item[key] is { } n && n.GetValueKind() != JsonValueKind.Number) throw Malformed();
                result[key] = item[key]?.DeepClone();
            }
            return result;
        }

        public async Task<List<JsonObject>> ListAsync(int page, int limit, CancellationToken ct)
        {
            if (page is < 1 or > 100000 || limit is < 1 or > 200) throw Invalid("Invalid Endurain page or page size");
            var reply = await SendAsync($"{Activities}?page_number={page}&num_records={limit}", Operation.List, ct);
            if (reply.Data is not JsonObject data || data["items"] is not JsonArray items || items.Count > limit)
                throw Malformed();
            return items.Select(item => Activity(item) ?? throw Malformed()).ToList();
        }

        private async Task<(JsonObject Data, string? Etag)> ReadAsync(string activityId, CancellationToken ct)
        {
            if (Uuid(activityId) == null) throw Ambiguous("Expected an Endurain activity UUID");
            var reply = await SendAsync($"{Activities}/{activityId}", Operation.Read, ct);
            var activity = Activity(reply.Data);
            if (activity == null || activity.Str("id") != activityId) throw Ambiguous("Unexpected Endurain activity");
            return (activity, reply.Etag);
        }

        public async Task<JsonObject> GetAsync(string activityId, CancellationToken ct) =>
            (await ReadAsync(activityId, ct)).Data;

        private string JobRoute(string id, string? provided)
        {
            var path = $"/api/v1/jobs/{id}";
            if (Uuid(id) == null || provided != null && provided != path && provided != origin + path)
                throw Ambiguous("Endurain import job and status route do not match");
            return path;
        }

        private static JobStatus VerifiedJob(JsonNode? data, string? expected = null)
        {
            if (data is not JsonObject job || Uuid(StringValue(job["id"])) is not string id ||
                expected != null && expected != id || StringValue(job["kind"]) != "activity_upload" ||
                StringValue(job["status"]) is not string status ||
                status is not ("queued" or "running" or "succeeded" or "failed") ||
                job["activity_ids"] is not JsonArray ids)
                throw Ambiguous("Endurain returned an unexpected import job");
            var error = StringValue(job["error_code"]);
            if (job["error_code"] != null && (status != "failed" || error == null))
                throw Ambiguous("Endurain returned an inconsistent import status");
            var activityId = ids.Count == 1 ? Uuid(StringValue(ids[0])) : null;
            if (status == "succeeded" ? activityId == null : ids.Count != 0)
                throw Ambiguous("Endurain returned an unexpected number of imported activities");
            return new(id, status, activityId, error);
        }

        public async Task<ImportJob> UploadAsync(PreparedFile file, string key, CancellationToken ct)
        {
            if (!Regex.IsMatch(key, @"\A[ -~]{1,255}\z")) throw Invalid("Invalid Endurain idempotency key");
            if (file.Bytes.Length == 0) throw new AppError(400, "upload_rejected", "Empty Endurain activity file");
            if (file.Bytes.Length > app.Config.UploadBytes)
                throw new AppError(413, "upload_rejected", "Endurain activity file exceeds the upload limit");
            if (Encoding.UTF8.GetByteCount(file.Filename) > 255 ||
                !Regex.IsMatch(file.Filename, @"\A[^/\\\p{Cc}""]+\.(?:fit|gpx|tcx)(?:\.gz)?\z", RegexOptions.IgnoreCase))
                throw new AppError(415, "upload_rejected", "Unsupported Endurain activity file");
            using var body = new MultipartFormDataContent();
            var upload = new ByteArrayContent(file.Bytes);
            upload.Headers.ContentType = new("application/octet-stream");
            body.Add(upload, "file", file.Filename);
            var reply = await SendAsync($"{Activities}/upload", Operation.Upload, ct, body, key);
            var job = VerifiedJob(reply.Data);
            return new(job.Id, JobRoute(job.Id, reply.Location), reply.Retry ?? PollSeconds);
        }

        public async Task<string> WaitAsync(ImportJob job, CancellationToken ct)
        {
            var route = JobRoute(job.Id, job.Route);
            var delay = job.RetryAfter;
            if (string.IsNullOrEmpty(job.Route) || delay < 0) throw Ambiguous("Invalid saved Endurain job");
            var deadline = app.Now.AddSeconds(PollBudget);
            for (var poll = 0; poll < MaxPolls; poll++)
            {
                ct.ThrowIfCancellationRequested();
                if (delay > (deadline - app.Now).TotalSeconds) break;
                if (delay > 0) await Task.Delay(TimeSpan.FromSeconds(delay), app.Clock, ct);
                var reply = await SendAsync(route, Operation.Poll, ct);
                JobRoute(job.Id, reply.Location);
                var status = VerifiedJob(reply.Data, job.Id);
                if (status.ActivityId != null) return status.ActivityId;
                if (status.Status == "failed")
                    throw new AppError(422, "import_failed",
                        status.Error is "invalid_file" or "unsupported_format" or "no_activities_found"
                            ? "Endurain could not read an activity from the file"
                            : "Endurain import failed; inspect the saved job before retrying");
                delay = reply.Retry ?? PollSeconds;
            }
            throw new AppError(504, "import_pending", "Resume polling the saved Endurain job later", delay);
        }

        public async Task MetadataAsync(string activityId, JsonObject source, JsonObject mappings, CancellationToken ct)
        {
            for (var attempt = 0; ; attempt++)
            {
                var (current, etag) = await ReadAsync(activityId, ct);
                var plan = MetadataPlan(current, source, mappings);
                if (plan.Patch.Count == 0) return;
                if (etag == null || !Regex.IsMatch(etag, "\\A\"[\\x21\\x23-\\x7e]+\"\\z"))
                    throw new AppError(428, "metadata_conflict", "Endurain did not provide a strong activity ETag");
                try
                {
                    using var body = new StringContent(plan.Patch.ToJsonString(), Encoding.UTF8, "application/json");
                    await SendAsync($"{Activities}/{activityId}", Operation.Patch, ct, body, etag: etag);
                }
                catch (AppError error) when (attempt == 0 && error.Status == 412)
                {
                    // Re-merge once against the concurrent edit rather than retrying stale notes.
                    continue;
                }
                if (!plan.VerifiedBy(await GetAsync(activityId, ct)))
                    throw new AppError(409, "metadata_unverified", "Endurain did not persist the expected activity metadata");
                return;
            }
        }
    }
}
