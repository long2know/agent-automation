using System.Text.RegularExpressions;
using static AgentAutomation.Fit;

namespace AgentAutomation;

internal static class IndoorFit
{
    private static readonly long Epoch = new DateTimeOffset(1989, 12, 31, 0, 0, 0, TimeSpan.Zero).ToUnixTimeMilliseconds();
    private static double Timestamp(double ms) => Math.Floor((ms - Epoch) / 1000);
    private static double? Scale(double? value, double factor, double offset = 0) =>
        value is { } n ? Math.Floor((n + offset) * factor + 0.5) : null;

    private static (string Name, int Sport, int SubSport) Profile(TcxActivity tcx, JsonObject source)
    {
        var name = !string.IsNullOrEmpty(tcx.Sport) && !tcx.Sport.Equals("Other", StringComparison.OrdinalIgnoreCase)
            ? tcx.Sport : source.Str("type");
        var (sport, subSport) = Regex.Replace(name.ToLowerInvariant(), @"[\s_-]", "") switch
        {
            "run" or "running" => (1, 0),
            "treadmill" => (1, 1),
            "indoorrun" => (1, 45),
            "virtualrun" => (1, 58),
            "ride" or "biking" or "cycling" => (2, 0),
            "indoorcycling" => (2, 6),
            "virtualride" => (2, 58),
            "swim" or "swimming" => (5, 0),
            "tennis" => (8, 0),
            "workout" => (10, 0),
            "weighttraining" or "strengthtraining" => (10, 20),
            "yoga" => (10, 43),
            "pilates" => (10, 44),
            "walk" or "walking" => (11, 0),
            "rowing" => (15, 0),
            "hike" => (17, 0),
            "pickleball" or "racquetsport" => (64, 0),
            _ => (0, 0)
        };
        if (source.Bool("trainer") && subSport == 0)
            subSport = sport switch { 1 => 1, 2 => 6, _ => 0 };
        return (name, sport, subSport);
    }

    private struct Statistics
    {
        private double weighted, weight;
        public double? Maximum { get; private set; }
        public readonly double? Average => weight == 0 ? null : Math.Floor(weighted / weight + 0.5);

        public void Sample(double? value) => Include(value, value, 1);

        public void Include(double? average, double? maximum, double timer)
        {
            if (average is { } avg)
            {
                var duration = timer == 0 ? 1 : timer;
                weighted += duration * avg;
                weight += duration;
            }
            if (maximum is { } max) Maximum = Math.Max(Maximum ?? max, max);
        }
    }

    private static readonly Field[] Summary =
    [
        new(253, Uint32, "timestamp"), new(254, Uint16, "index"),
        new(0, EnumType, "event"), new(1, EnumType, "eventType"), new(2, Uint32, "startTime"),
        new(7, Uint32, "elapsed"), new(8, Uint32, "timer"), new(9, Uint32, "distance"), new(11, Uint16, "calories")
    ];

    public static byte[] Encode(TcxActivity tcx, JsonObject source, int maxBytes)
    {
        var first = tcx.Laps[0];
        var start = first.Start ?? tcx.Id ?? first.Points[0].Time;
        var (name, sport, subSport) = Profile(tcx, source);
        var writer = new Writer(Timestamp(start), maxBytes);
        var profile = writer.Define(12, new(0, EnumType, "sport"), new(1, EnumType, "subSport"), new(3, StringType, "name", name));
        profile(sport, subSport);
        var timerEvent = writer.Define(21, new(253, Uint32, "timestamp"), new(0, EnumType, "event"), new(1, EnumType, "eventType"));
        timerEvent(Timestamp(start), 0, 0); // timer start
        var record = writer.Define(20,
            new(253, Uint32, "timestamp"), new(48, Uint8, "time128"), new(2, Uint16, "altitude"),
            new(3, Uint8, "heartRate"), new(4, Uint8, "cadence"), new(5, Uint32, "distance"),
            new(6, Uint16, "speed"), new(7, Uint16, "power"));
        var lap = writer.Define(19,
        [
            .. Summary,
            new(15, Uint8, "avgHeartRate"), new(16, Uint8, "maxHeartRate"),
            new(17, Uint8, "avgCadence"), new(18, Uint8, "maxCadence"),
            new(23, EnumType, "intensity"), new(24, EnumType, "trigger"),
            new(25, EnumType, "sport"), new(39, EnumType, "subSport")
        ]);

        var last = start;
        double end = start, previousDistance = 0, totalTimer = 0;
        double? totalDistance = null, totalCalories = null;
        var sessionHeart = new Statistics();
        var sessionCadence = new Statistics();
        for (var index = 0; index < tcx.Laps.Length; index++)
        {
            var entry = tcx.Laps[index];
            var lapStart = entry.Start ?? (index == 0 ? start : entry.Points[0].Time);
            if (lapStart < last) throw Invalid("TCX laps are out of order");
            last = lapStart;
            var heart = new Statistics();
            var cadence = new Statistics();
            double? sampled = null;
            foreach (var point in entry.Points)
            {
                if (point.Time < last) throw Invalid("TCX track points are out of order");
                last = point.Time;
                record(Timestamp(last), (last % 1000) * 128 / 1000, Scale(point.Altitude, 5, 500),
                    point.HeartRate, point.Cadence, Scale(point.Distance, 100), Scale(point.Speed, 1000), point.Power);
                heart.Sample(point.HeartRate);
                cadence.Sample(point.Cadence);
                sampled = point.Distance ?? sampled;
            }

            // Pauses can make elapsed time longer than the lap timer. Trackpoint
            // distances are cumulative, unlike the optional per-lap total.
            var timer = Scale(entry.Seconds, 1000) ?? last - lapStart;
            var lapEnd = Math.Max(last, lapStart + timer);
            end = Math.Max(end, lapEnd);
            var distance = entry.Distance ?? (sampled >= previousDistance ? sampled - previousDistance : sampled);
            previousDistance += distance ?? 0;
            var centimeters = Scale(distance, 100);
            var avgHeart = entry.AverageHeartRate ?? heart.Average;
            var maxHeart = entry.MaximumHeartRate ?? heart.Maximum;
            var avgCadence = entry.AverageCadence ?? cadence.Average;
            var maxCadence = entry.MaximumCadence ?? cadence.Maximum;
            double? intensity = entry.Intensity switch { "Active" => 0, "Resting" => 1, _ => null };
            double? trigger = entry.Trigger switch { "Manual" => 0, "Time" => 1, "Distance" => 2, _ => null };
            lap(Timestamp(lapEnd), index, 9, 1, Timestamp(lapStart), lapEnd - lapStart, timer,
                centimeters, entry.Calories, avgHeart, maxHeart, avgCadence, maxCadence, intensity, trigger, sport, subSport);
            totalTimer += timer;
            if (centimeters.HasValue) totalDistance = (totalDistance ?? 0) + centimeters;
            if (entry.Calories.HasValue) totalCalories = (totalCalories ?? 0) + entry.Calories;
            sessionHeart.Include(avgHeart, maxHeart, timer);
            sessionCadence.Include(avgCadence, maxCadence, timer);
        }

        timerEvent(Timestamp(end), 0, 4); // timer stop_all
        var session = writer.Define(18,
        [
            .. Summary,
            new(5, EnumType, "sport"), new(6, EnumType, "subSport"),
            new(16, Uint8, "avgHeartRate"), new(17, Uint8, "maxHeartRate"),
            new(18, Uint8, "avgCadence"), new(19, Uint8, "maxCadence"),
            new(25, Uint16, "firstLap"), new(26, Uint16, "numLaps")
        ]);
        session(Timestamp(end), 0, 8, 1, Timestamp(start), end - start, totalTimer, totalDistance, totalCalories,
            sport, subSport, sessionHeart.Average, sessionHeart.Maximum, sessionCadence.Average, sessionCadence.Maximum,
            0, tcx.Laps.Length);
        var activity = writer.Define(34,
            new(253, Uint32, "timestamp"), new(0, Uint32, "timer"), new(1, Uint16, "sessions"),
            new(2, EnumType, "type"), new(3, EnumType, "event"), new(4, EnumType, "eventType"));
        activity(Timestamp(end), totalTimer, 1, 0, 26, 1);
        return writer.Finish();
    }
}
