using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace AgentAutomation;

internal sealed record TcxActivity(string? Sport, long? Id, TcxLap[] Laps);
internal sealed record TcxLap(long? Start, double? Seconds, double? Distance, double? Calories,
    double? AverageHeartRate, double? MaximumHeartRate, double? AverageCadence, double? MaximumCadence,
    string? Intensity, string? Trigger, TcxPoint[] Points);
internal sealed record TcxPoint(long Time, bool HasPosition, double? Altitude, double? Distance,
    double? HeartRate, double? Cadence, double? Speed, double? Power);

internal static class ActivityXml
{
    private const int MaxElements = 500_000;
    private const int MaxDepth = 32;
    private static readonly UTF8Encoding Utf8 = new(false, true);

    private static XElement Parse(ReadOnlySpan<byte> bytes)
    {
        try
        {
            var text = Utf8.GetString(bytes.StartsWith(Encoding.UTF8.Preamble) ? bytes[3..] : bytes);
            if (text.Contains("<!DOCTYPE", StringComparison.OrdinalIgnoreCase) ||
                text.Contains("<!ENTITY", StringComparison.OrdinalIgnoreCase) ||
                text.Any(c => char.IsControl(c) && c is not ('\t' or '\n' or '\r')))
                throw Invalid("Unsafe activity XML");
            using var reader = XmlReader.Create(new StringReader(text), new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                MaxCharactersInDocument = bytes.Length,
                IgnoreWhitespace = true
            });

            // Enforce the structural limits while reading, before allocating each node.
            // TCX extension prefixes and GPX namespaces vary across recording devices.
            var root = new XElement("document");
            var parent = root;
            var count = 0;
            while (reader.Read())
            {
                switch (reader.NodeType)
                {
                    case XmlNodeType.Element:
                        if (++count > MaxElements) throw new AppError(413, "file_too_large", "Too many XML elements");
                        if (reader.Depth >= MaxDepth) throw new XmlException();
                        var element = new XElement(reader.LocalName);
                        while (reader.MoveToNextAttribute())
                        {
                            if (reader.Prefix == "xmlns" || reader.LocalName is not ("lat" or "lon" or "Sport" or "StartTime"))
                                continue;
                            if (element.Attribute(reader.LocalName) != null) throw new XmlException();
                            element.SetAttributeValue(reader.LocalName, reader.Value);
                        }
                        reader.MoveToElement();
                        parent.Add(element);
                        if (!reader.IsEmptyElement) parent = element;
                        break;
                    case XmlNodeType.EndElement:
                        parent = parent.Parent ?? throw new XmlException();
                        break;
                    case XmlNodeType.Text or XmlNodeType.CDATA or XmlNodeType.SignificantWhitespace:
                        parent.Add(reader.Value);
                        break;
                }
            }
            return root.Elements().FirstOrDefault() ?? throw new XmlException();
        }
        catch (Exception error) when (error is XmlException or DecoderFallbackException)
        {
            throw Invalid("Malformed activity XML; expected UTF-8 TCX or GPX");
        }
    }

    public static void ValidateGpx(byte[] bytes)
    {
        var root = Parse(bytes);
        try
        {
            if (root.Name != "gpx") throw new FormatException();
            foreach (var track in Many(root, "trk"))
                foreach (var segment in Many(track, "trkseg"))
                    foreach (var point in Many(segment, "trkpt"))
                    {
                        Number((string?)point.Attribute("lat"), -90, 90);
                        Number((string?)point.Attribute("lon"), -180, 180);
                        if (Text(point, "time") is { } time) Time(time);
                        if (Text(point, "ele") is { } elevation) Number(elevation, double.MinValue);
                    }
        }
        catch (FormatException) { throw Invalid("Expected a GPX track with valid coordinates"); }
    }

    public static TcxActivity ReadTcx(byte[] bytes)
    {
        var root = Parse(bytes);
        try
        {
            if (root.Name != "TrainingCenterDatabase") throw new FormatException();
            var activity = One(One(root, "Activities"), "Activity") ?? throw new FormatException();
            return new(((string?)activity.Attribute("Sport"))?.Trim(),
                Text(activity, "Id") is { } id ? Time(id) : null, Many(activity, "Lap").Select(Lap).ToArray());
        }
        catch (FormatException)
        {
            throw Invalid("Expected one TCX activity with timed track points and valid measurements");
        }
    }

    private static TcxLap Lap(XElement lap)
    {
        var lx = Container(Container(lap, "Extensions"), "LX");
        var averageRun = Metric(lx, "AvgRunCadence");
        var maximumBike = Metric(lx, "MaxBikeCadence");
        return new(lap.Attribute("StartTime") is { } start ? Time(start.Value.Trim()) : null,
            Metric(lap, "TotalTimeSeconds"), Metric(lap, "DistanceMeters"), Metric(lap, "Calories"),
            Heart(lap, "AverageHeartRateBpm"), Heart(lap, "MaximumHeartRateBpm"),
            Metric(lap, "Cadence") ?? averageRun, Metric(lx, "MaxRunCadence") ?? maximumBike,
            Text(lap, "Intensity"), Text(lap, "TriggerMethod"),
            Many(lap, "Track").SelectMany(track => Many(track, "Trackpoint")).Select(Point).ToArray());
    }

    private static TcxPoint Point(XElement point)
    {
        var position = Container(point, "Position");
        if (position != null)
        {
            Number(Text(position, "LatitudeDegrees"), -90, 90);
            Number(Text(position, "LongitudeDegrees"), -180, 180);
        }
        var tpx = Container(Container(point, "Extensions"), "TPX");
        var runCadence = Metric(tpx, "RunCadence");
        return new(Time(Text(point, "Time")), position != null,
            Text(point, "AltitudeMeters") is { } altitude ? Number(altitude, double.MinValue) : null,
            Metric(point, "DistanceMeters"), Heart(point, "HeartRateBpm"), Metric(point, "Cadence") ?? runCadence,
            Metric(tpx, "Speed"), Metric(tpx, "Watts"));
    }

    private static IEnumerable<XElement> Many(XElement parent, XName name)
    {
        if (parent.Element(name) == null) throw new FormatException();
        return parent.Elements(name);
    }

    private static XElement? One(XElement? parent, XName name)
    {
        var element = parent?.Element(name);
        if (element != null && element.ElementsAfterSelf(name).Any()) throw new FormatException();
        return element;
    }

    private static XElement? Container(XElement? parent, XName name) => One(parent, name) switch
    {
        { HasElements: false, HasAttributes: false } e => string.IsNullOrWhiteSpace(e.Value) ? null : throw new FormatException(),
        var e => e
    };

    private static string? Text(XElement? parent, XName name)
    {
        var e = One(parent, name);
        if (e is { HasElements: true } or { HasAttributes: true }) throw new FormatException();
        return e?.Value.Trim();
    }

    private static double? Heart(XElement parent, XName name) =>
        One(parent, name) is { } bpm ? Number(Text(bpm, "Value")) : null;

    private static double? Metric(XElement? parent, XName name) =>
        Text(parent, name) is { } text ? Number(text) : null;

    private static double Number(string? text, double min = 0, double max = double.MaxValue)
    {
        if (!double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) ||
            !double.IsFinite(value) || value < min || value > max) throw new FormatException();
        return value;
    }

    private static long Time(string? text)
    {
        if (text == null || text.Length < 20 ||
            !DateTimeOffset.TryParseExact(text.AsSpan(0, 19), "yyyy-MM-dd'T'HH:mm:ss",
                CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date)) throw new FormatException();
        var end = text.Length - 1;
        var ms = date.ToUnixTimeMilliseconds();
        if (text[end] != 'Z')
        {
            end -= 5;
            if (end < 19 || text[end] is not ('+' or '-') ||
                !TimeOnly.TryParseExact(text.AsSpan(end + 1), "HH:mm", CultureInfo.InvariantCulture,
                    DateTimeStyles.None, out var offset)) throw new FormatException();
            ms -= (text[end] == '+' ? 1 : -1) * (offset.Ticks / TimeSpan.TicksPerMillisecond);
        }
        if (end == 19) return ms;
        var fraction = text.AsSpan(20, end - 20);
        if (text[19] != '.' || fraction.IsEmpty || fraction.ContainsAnyExceptInRange('0', '9'))
            throw new FormatException();
        // JavaScript timestamps truncate sub-millisecond precision, not round it.
        for (int i = 0, scale = 100; i < fraction.Length && scale > 0; i++, scale /= 10)
            ms += (fraction[i] - '0') * scale;
        return ms;
    }
}
