using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed partial class Fitness
{
    private const int PageSize = 200;
    private const int MaxScan = 10000;
    private sealed record Bounds(DateTimeOffset? After, DateTimeOffset? Before);

    private Bounds DateRange(JsonObject options)
    {
        var after = options.Date("after");
        var before = options.Date("before");
        if (options.Int("days") is > 0 and var days)
        {
            before ??= app.Now;
            var start = before.Value.AddDays(-days);
            if (after == null || after < start) after = start;
        }
        if (after >= before) throw Invalid("The start of the activity date range must precede the end");
        return new(after, before);
    }

    // Match JavaScript whitespace in saved sport filters (includes BOM, excludes NEL).
    private static string SportName(string value) =>
        Regex.Replace(value.ToLowerInvariant(), @"[\u0009-\u000d\p{Zs}\u2028\u2029\ufeff_-]", "") switch
        {
            "swimming" => "swim",
            "strengthtraining" => "weighttraining",
            var sport => sport
        };

    private static bool HasSportFilter(JsonObject options) =>
        options.Arr("include").Count != 0 || options.Arr("exclude").Count != 0;

    private static Func<JsonObject, bool> ActivityFilter(JsonObject options, Bounds bounds)
    {
        var include = options.Strings("include").Select(SportName).ToHashSet();
        var exclude = options.Strings("exclude").Select(SportName).ToHashSet();
        return activity =>
        {
            var start = activity.Date("start");
            var sport = SportName(activity.Str("type"));
            return (bounds.After == null || start >= bounds.After) && (bounds.Before == null || start < bounds.Before) &&
                (include.Count == 0 || include.Contains(sport)) && !exclude.Contains(sport);
        };
    }

    // Once the original expires, saved metadata stays discoverable once per source activity.
    private static string ExportedActivities(Db db)
    {
        var metadata = db.Sql("activity - '_sync'", "json_remove(activity,'$._sync')");
        return $"""
            SELECT activity AS "json:activity" FROM (
              SELECT strava_id,activity,row_number() OVER (PARTITION BY strava_id ORDER BY priority,saved DESC) AS rn
              FROM (
                SELECT strava_id,activity,0 AS priority,created_at AS saved FROM activity_files
                  WHERE owner_id=$1 AND source_id=$2 AND expires_at>now()
                UNION ALL
                SELECT strava_id,{metadata},1,updated_at FROM sync_records
                  WHERE owner_id=$1 AND source_id=$2 AND activity->>'start' IS NOT NULL
              ) AS exports
            ) AS ranked WHERE rn=1
            """;
    }

    private async Task<JsonObject> ReadSourceAsync(Connection source, string id, CancellationToken ct)
    {
        CheckSource(source);
        ct.ThrowIfCancellationRequested();
        if (source.Config.Str("auth") == "web") return await WebDetailAsync(source, id, ct);
        if (source.Config.Str("auth") == "oauth") return await StravaDetailAsync(source, id, ct);
        var row = await app.Db.OneAsync($"{ExportedActivities(app.Db)} AND strava_id=$3",
            [source.OwnerId, source.Id, id], ct) ?? throw NotFound();
        return Schema.Parse("activity", row.Obj("activity"));
    }

    private async Task<List<JsonObject>> SourcePageAsync(Connection source, int page, int limit, Bounds bounds, CancellationToken ct)
    {
        if (source.Config.Str("auth") == "oauth") return await StravaPageAsync(source, page, limit, bounds, ct);
        var start = app.Db.Sql("(activity->>'start')::timestamptz", "time_add(activity->>'start',0)");
        var rows = await app.Db.QueryAsync($"""
            {ExportedActivities(app.Db)}
              AND ({start} >= $3 OR $3 IS NULL) AND ({start} < $4 OR $4 IS NULL)
            ORDER BY {start} DESC,strava_id DESC LIMIT $5 OFFSET $6
            """, [source.OwnerId, source.Id, bounds.After, bounds.Before, limit, (page - 1) * limit], ct);
        return rows.Select(row => Schema.Parse("activity", row.Obj("activity"))).ToList();
    }

    private async Task<List<JsonObject>> DiscoverAsync(Connection source, JsonObject options, Bounds bounds,
        CancellationToken ct, int? count = null, int offset = 0)
    {
        if (source.Config.Str("auth") == "web")
            return await WebDiscoverAsync(source, options, bounds, ct, count, offset);
        var accept = ActivityFilter(options, bounds);
        var selected = new List<JsonObject>();
        var seen = new HashSet<string>();
        var limit = !HasSportFilter(options) && count < PageSize ? count.Value : PageSize;
        for (var page = 1; (page - 1) * limit <= MaxScan; page++)
        {
            ct.ThrowIfCancellationRequested();
            var items = await SourcePageAsync(source, page, limit, bounds, ct);
            if (items.Count == 0) return selected;
            var previous = seen.Count;
            foreach (var activity in items)
            {
                if (!seen.Add(activity.Str("stravaId"))) continue;
                if (seen.Count > MaxScan) throw Invalid("Narrow the date range to at most 10,000 source activities");
                if (!accept(activity)) continue;
                if (offset > 0)
                {
                    offset--;
                    continue;
                }
                selected.Add(activity);
                if (selected.Count == count) return selected;
            }
            if (previous == seen.Count)
                throw new AppError(502, "pagination", "The activity source repeated a page without advancing");
            // Strava can return short pages before reaching the end of the requested date range.
            if (source.Config.Str("auth") == "export" && items.Count < limit) return selected;
        }
        throw Invalid("Narrow the date range to at most 10,000 source activities");
    }

    private async Task<JsonArray> ListActivitiesAsync(Connection source, JsonObject input, CancellationToken ct)
    {
        var page = input.Int("page", 1);
        var limit = input.Int("limit", 20);
        var bounds = DateRange(input);
        return J.Array(HasSportFilter(input) || source.Config.Str("auth") == "web"
            ? await DiscoverAsync(source, input, bounds, ct, limit, (page - 1) * limit)
            : await SourcePageAsync(source, page, limit, bounds, ct));
    }

    private static JsonObject Totals(List<JsonObject> activities)
    {
        double? Sum(string key)
        {
            double total = 0;
            foreach (var item in activities)
            {
                if (item[key] is not { } value) return null;
                total += value.GetValue<double>();
            }
            return total;
        }
        return J.Object(new
        {
            count = activities.Count,
            distanceMeters = Sum("distance"),
            durationSeconds = Sum("duration"),
            elevationMeters = Sum("elevation")
        });
    }

    private static JsonObject TrainingPeriod(List<JsonObject> items, DateTimeOffset start, DateTimeOffset end)
    {
        var selected = items.Where(activity => activity.Date("start") is { } time && time >= start && time < end).ToList();
        var byType = selected.GroupBy(activity => activity.Str("type"))
            .Select(group => Totals(group.ToList()).With(new { type = group.Key }));
        return Totals(selected).With(new { start = start.Iso(), end = end.Iso(), byType });
    }

    private async Task<JsonObject> TrainingSummaryAsync(Connection source, JsonObject input, CancellationToken ct)
    {
        var days = input.Int("days", 7);
        var end = input.Date("before") ?? app.Now;
        var start = end.AddDays(-days);
        var previous = start.AddDays(-days);
        var activities = await DiscoverAsync(source, input, new(previous, end), ct);
        return J.Object(new
        {
            current = TrainingPeriod(activities, start, end),
            previous = TrainingPeriod(activities, previous, start)
        });
    }

    private static string CursorScope(Accounts scope, JsonObject input)
    {
        string[] Sports(string key) => input.Strings(key).Select(SportName).Distinct().Order(StringComparer.Ordinal).ToArray();
        var identity = Identity(scope.SourceAccount, scope.DestinationAccount, scope.SourceId, scope.DestinationId,
            input["days"] == null ? null : input.Int("days"),
            input.Date("after")?.ToUnixTimeMilliseconds(), input.Date("before")?.ToUnixTimeMilliseconds(),
            Sports("include"), Sports("exclude"));
        return Hash(Encoding.UTF8.GetBytes(identity));
    }

    private async Task<(Bounds Range, bool Incremental)> IncrementalRangeAsync(RunContext ctx, Accounts scope, JsonObject input)
    {
        var range = DateRange(input);
        if (!input.Bool("incremental")) return (range, false);
        var automation = app.Db.Sql("automation_id IS NOT DISTINCT FROM $2::uuid",
            "coalesce(automation_id,'')=coalesce($2,'')");
        var row = await app.Db.OneAsync($"""
            SELECT watermark FROM sync_cursors WHERE owner_id=$1 AND {automation} AND scope=$3
            """, [scope.OwnerId, ctx.AutomationId, CursorScope(scope, input)], ctx.Ct);
        if (row.Date("watermark") is not { } watermark) return (range, false);
        var overlap = watermark.AddHours(-input.Int("overlapHours", 48));
        if (range.After == null || range.After < overlap) range = range with { After = overlap };
        return (range, true);
    }

    private static Task AdvanceCursorAsync(Db tx, RunContext ctx, Accounts scope, JsonObject input, DateTimeOffset start) =>
        tx.ExecuteAsync($"""
            INSERT INTO sync_cursors(owner_id,automation_id,scope,watermark) VALUES($1,$2,$3,$4)
            ON CONFLICT{tx.Sql(" (owner_id,automation_id,scope)", "")} DO UPDATE
              SET watermark=greatest(sync_cursors.watermark,excluded.watermark),updated_at=now()
            """, [scope.OwnerId, ctx.AutomationId, CursorScope(scope, input), start]);
}
