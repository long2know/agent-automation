using Cronos;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal static class Schedule
{
    public static JsonObject Preview(JsonObject trigger, DateTimeOffset now)
    {
        var times = Occurrences(trigger, now, 5);
        var zone = trigger.Str("timezone");
        var description = trigger.Str("type") switch
        {
            "manual" => "On demand",
            "webhook" => "On an authenticated webhook",
            "completion" => "After the selected automation succeeds",
            "once" => $"Once on {TimeZoneInfo.ConvertTime(times[0], Zone(trigger)).ToString("M/d/yyyy, h:mm:ss tt", CultureInfo.InvariantCulture)} ({zone})",
            _ => $"{Describe(Fields(trigger))} ({zone})"
        };
        return J.Object(new { description, times = times.Select(t => t.Iso()) });
    }

    public static DateTimeOffset? InitialRun(JsonObject spec, DateTimeOffset now, JsonObject? previous = null)
    {
        var trigger = spec.Obj("trigger");
        var type = trigger.Str("type");
        if (type == "condition" && !spec.Arr("steps").Any(step => step.Str("kind") == "condition" || step?["when"] != null))
            throw Invalid("Add a condition step or a step condition to a condition monitor");
        if (type != "completion" && trigger["afterId"] != null)
            throw Invalid("Only completion triggers can depend on another automation");

        var times = Occurrences(trigger, now, 1);
        if (times.Length == 0) return null;
        var old = previous?.Obj("spec");
        var prior = old?["trigger"] as JsonObject;
        if (type == "once")
        {
            // A null cursor for this same instant means it was consumed, even across pause/resume.
            return JsonNode.DeepEquals(prior?["type"], "once") &&
                DateTimeOffset.TryParse(prior?["at"]?.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) &&
                at.ToUnixTimeMilliseconds() == times[0].ToUnixTimeMilliseconds()
                ? previous.Date("nextRun") : times[0];
        }
        if (!spec.Bool("enabled")) return null;
        if (old.Bool("enabled") && prior.Str("type") == type && prior.Str("cron") == trigger.Str("cron")
            && prior.Str("timezone") == trigger.Str("timezone")) return previous.Date("nextRun");
        return times[0];
    }

    public static (bool Enqueue, DateTimeOffset? Next) Advance(JsonObject trigger, DateTimeOffset due, DateTimeOffset now)
    {
        var policy = trigger.Str("missed");
        // Allow normal polling latency. Catch up one durable occurrence per tick, never a whole backlog.
        var enqueue = policy != "skip" || now - due < TimeSpan.FromMinutes(1);
        var times = Occurrences(trigger, policy == "catchup" ? due : now, 1);
        if (times.Length == 0 || trigger["afterId"] != null) throw Invalid("Expected a time-based trigger");
        return (enqueue, trigger.Str("type") == "once" ? null : times[0]);
    }

    private static TimeZoneInfo Zone(JsonObject trigger) =>
        TimeZoneInfo.TryFindSystemTimeZoneById(trigger.Str("timezone"), out var zone)
            ? zone : throw Invalid("Invalid cron expression or time zone");

    private static string[] Fields(JsonObject trigger)
    {
        var cron = trigger.Str("cron");
        var fields = cron.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length != 5 || Regex.IsMatch(cron, @"\b[Hh]\b"))
            throw Invalid("Enter a five-field cron expression (minute, hour, day, month, weekday)");
        return fields;
    }

    private static DateTimeOffset[] Occurrences(JsonObject trigger, DateTimeOffset start, int count)
    {
        switch (trigger.Str("type"))
        {
            case "once":
                var at = trigger.Date("at") ?? throw Invalid("Choose a date and time for a one-time schedule");
                return [DateTimeOffset.FromUnixTimeMilliseconds(at.ToUnixTimeMilliseconds())];
            case "completion" when trigger["afterId"] == null:
                throw Invalid("Choose a preceding automation");
            case "manual" or "webhook" or "completion":
                return [];
        }

        var zone = Zone(trigger);
        var fields = Fields(trigger);
        // Legacy schedules allow L inside day lists and match either restricted day field.
        // Cronos requires a separate L expression and ANDs the fields. Take the earliest
        // match across their union, advancing all of them past the same instant on a tie.
        var expressions = new List<CronExpression>();
        if (fields[2] is not ("*" or "?"))
            foreach (var day in fields[2].Split(','))
                expressions.Add(Parse($"{fields[0]} {fields[1]} {day} {fields[3]} *"));
        if (fields[4] is not ("*" or "?"))
            foreach (var weekday in fields[4].Split(','))
                expressions.Add(Parse($"{fields[0]} {fields[1]} * {fields[3]} {weekday}"));
        if (expressions.Count == 0) expressions.Add(Parse(string.Join(' ', fields)));
        DateTimeOffset Next(DateTimeOffset cursor) => expressions.Min(expr => expr.GetNextOccurrence(cursor, zone))
            ?? throw Invalid("Invalid cron expression or time zone");

        var allHours = fields[1] is "*" or "?" or "*/1" or "0-23" or "0-23/1";
        var times = new DateTimeOffset[count];
        for (var i = 0; i < count; i++)
        {
            var next = Next(start);
            // A minute interval within a selected hour runs once per wall-clock slot. Hourly jobs keep ticking.
            if (!allHours && zone.IsAmbiguousTime(next) && zone.GetUtcOffset(start) > zone.GetUtcOffset(next))
            {
                var fold = next.Date;
                do { next = Next(next); } while (next.Date == fold && zone.IsAmbiguousTime(next));
            }
            // Keep the minutes of a fixed wall-clock time across a spring-forward gap.
            if (int.TryParse(fields[0], out var minute) && int.TryParse(fields[1], out var hour) && next.Hour != hour)
            {
                var local = next.Date.AddHours(hour).AddMinutes(minute);
                if (zone.IsInvalidTime(local)) next = new DateTimeOffset(local, zone.GetUtcOffset(local));
            }
            times[i] = start = next.ToUniversalTime();
        }
        return times;
    }

    private static CronExpression Parse(string pattern) =>
        CronExpression.TryParse(pattern, out var expression) ? expression : throw Invalid("Invalid cron expression or time zone");

    private static string Describe(string[] fields)
    {
        var description = (fields[0], fields[1]) switch
        {
            ("*" or "*/1", "*") => "Every minute",
            ("0", "*" or "*/1") => "Every hour",
            ("0", var h) when h.StartsWith("*/") => $"Every {h[2..]} hours",
            (var m, "*") when m.StartsWith("*/") => $"Every {m[2..]} minutes",
            ("1", "*") => "At 1 minute past the hour",
            (var m, "*") => $"At {m} minutes past the hour",
            (var m, var h) when int.TryParse(m, out var minute) && int.TryParse(h, out var hour) =>
                "At " + new TimeOnly(hour, minute).ToString("hh:mm tt", CultureInfo.InvariantCulture),
            (var m, var h) => $"At minute {m} of hour {h}"
        };
        if (fields[2] is not ("*" or "?"))
        {
            var days = fields[2].Split(',').Select(day => day is "L" or "l" ? "the last day" : $"day {day}");
            description += $", on {string.Join(" or ", days)} of the month";
        }
        if (fields[4] is not ("*" or "?"))
        {
            static string Weekday(string value)
            {
                var last = value.EndsWith("L", StringComparison.OrdinalIgnoreCase);
                var token = last ? value[..^1] : value;
                var name = int.TryParse(token, out var n) ? ((DayOfWeek)(n % 7)).ToString() : token;
                return last ? $"the last {name} of the month" : name;
            }
            var days = string.Join(" or ", fields[4].Split(',').Select(day =>
                string.Join(" through ", day.Split('-').Select(Weekday))));
            description += fields[2] is "*" or "?" ? $", on {days}" : $" or on {days}";
        }
        if (fields[3] is not ("*" or "?")) description += $", in month {fields[3]}";
        return description;
    }
}
