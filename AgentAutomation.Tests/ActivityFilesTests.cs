using System.Buffers.Binary;
using System.IO.Compression;
using System.Text;

namespace AgentAutomation.Tests;

public sealed class ActivityFilesTests
{
    private const string Start = "2025-03-20T09:00:00Z";
    private static JsonObject Source => J.Object(new
    {
        stravaId = "111",
        title = "Synthetic activity",
        type = "Run",
        trainer = true,
        start = Start,
        description = ""
    });

    private static byte[] Tcx(string laps, string sport = "Running") => Encoding.UTF8.GetBytes($"""
        <?xml version="1.0" encoding="UTF-8"?>
        <TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"
          xmlns:ext="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
          <Activities><Activity Sport="{sport}"><Id>{Start}</Id>{laps}</Activity></Activities>
        </TrainingCenterDatabase>
        """);
    private static string Point(string seconds, string data = "") =>
        $"<Trackpoint><Time>2025-03-20T09:00:{seconds}Z</Time>{data}</Trackpoint>";
    private static string Simple(string data = "") => $"<Lap><Track>{Point("00", data)}{Point("05")}</Track></Lap>";
    private static readonly byte[] Gpx = Encoding.UTF8.GetBytes($"""
        <g:gpx xmlns:g="http://www.topografix.com/GPX/1/1" version="1.1" creator="test">
          <g:trk><g:trkseg><g:trkpt lat="0" lon="0"><g:time>{Start}</g:time></g:trkpt></g:trkseg></g:trk>
        </g:gpx>
        """);

    private static byte[] Gzip(byte[] bytes)
    {
        using var output = new MemoryStream();
        using (var gzip = new GZipStream(output, CompressionMode.Compress, leaveOpen: true)) gzip.Write(bytes);
        return output.ToArray();
    }

    private static void Reject(string name, byte[] bytes, int status = 400, int limit = 4096)
    {
        var error = Assert.Throws<AppError>(() => ActivityFiles.Prepare(name, bytes, Source, limit));
        Assert.Equal(status, error.Status);
        Assert.Equal(status == 413 ? "file_too_large" : "invalid", error.Code);
        Assert.DoesNotContain("private-fixture", error.Message);
    }

    // Read the emitted FIT subset independently of the service's writer and validator.
    private static ushort Checksum(ReadOnlySpan<byte> data)
    {
        var crc = 0;
        foreach (var b in data)
        {
            crc ^= b;
            for (var i = 0; i < 8; i++) crc = (crc >> 1) ^ ((crc & 1) != 0 ? 0xa001 : 0);
        }
        return (ushort)crc;
    }

    private sealed record Message(int Id, Dictionary<int, long> Fields, string? SportName)
    {
        public long this[int field] => Fields[field];
    }

    private static ILookup<int, Message> Decode(byte[] bytes)
    {
        Assert.Equal(".FIT", Encoding.ASCII.GetString(bytes, 8, 4));
        Assert.Equal(14, bytes[0]);
        Assert.Equal(0, Checksum(bytes.AsSpan(0, 14)));
        Assert.Equal(0, Checksum(bytes));
        var definitions = new Dictionary<int, (int Id, (byte Key, byte Size, byte Type)[] Fields)>();
        var messages = new List<Message>();
        using var reader = new BinaryReader(new MemoryStream(bytes));
        reader.BaseStream.Position = 4;
        var end = 14 + reader.ReadUInt32();
        Assert.Equal(bytes.Length, (long)end + 2);
        reader.BaseStream.Position = 14;
        while (reader.BaseStream.Position < end)
        {
            var tag = reader.ReadByte();
            if ((tag & 64) != 0)
            {
                Assert.Equal(0, reader.ReadUInt16());
                var id = reader.ReadUInt16();
                var schema = Enumerable.Range(0, reader.ReadByte())
                    .Select(_ => (reader.ReadByte(), reader.ReadByte(), reader.ReadByte())).ToArray();
                definitions[tag & 15] = (id, schema);
                continue;
            }
            var definition = definitions[tag];
            var fields = new Dictionary<int, long>();
            string? name = null;
            foreach (var (key, size, type) in definition.Fields)
            {
                if (type == 7)
                {
                    Assert.Equal(3, key);
                    name = Encoding.UTF8.GetString(reader.ReadBytes(size - 1));
                    Assert.Equal(0, reader.ReadByte());
                    continue;
                }
                long value = (type, size) switch
                {
                    (0 or 2, 1) => reader.ReadByte(),
                    (132, 2) => reader.ReadUInt16(),
                    (134 or 140, 4) => reader.ReadUInt32(),
                    _ => throw new InvalidDataException("Unexpected FIT field type or width")
                };
                if (value != (1L << (8 * size)) - 1) fields.Add(key, value);
            }
            messages.Add(new(definition.Id, fields, name));
        }
        Assert.Equal(end, reader.BaseStream.Position);
        return messages.ToLookup(message => message.Id);
    }

    [Fact]
    public void IndoorConversionKeepsSamplesTimingLapsAndTotalsWithoutCoordinates()
    {
        var tcx = Tcx($"""
            <Lap StartTime="2025-03-20T10:00:00+01:00">
              <TotalTimeSeconds>30.25</TotalTimeSeconds><DistanceMeters>45.67</DistanceMeters><Calories>8</Calories>
              <AverageHeartRateBpm><Value>130</Value></AverageHeartRateBpm>
              <Intensity>Active</Intensity><TriggerMethod>Time</TriggerMethod>
              <Track>{Point("00", """
                <DistanceMeters>0</DistanceMeters><AltitudeMeters>100.6</AltitudeMeters>
                <HeartRateBpm><Value>117</Value></HeartRateBpm><Cadence>81</Cadence>
                <Extensions><ext:TPX><ext:Speed>3.2</ext:Speed><ext:Watts>200</ext:Watts></ext:TPX></Extensions>
                """)}</Track>
              <Track>{Point("40.500", """
                <DistanceMeters>45.67</DistanceMeters><HeartRateBpm><Value>140</Value></HeartRateBpm>
                <Extensions><ext:TPX><ext:RunCadence>90</ext:RunCadence></ext:TPX></Extensions>
                """)}</Track>
            </Lap>
            <Lap StartTime="2025-03-20T09:00:41Z">
              <TotalTimeSeconds>19</TotalTimeSeconds><Calories>10</Calories>
              <Track>{Point("43", "<HeartRateBpm><Value>145</Value></HeartRateBpm>")}
                <Trackpoint><Time>2025-03-20T09:01:00Z</Time><DistanceMeters>72.34</DistanceMeters>
                  <HeartRateBpm><Value>149</Value></HeartRateBpm><Cadence>92</Cadence></Trackpoint>
              </Track>
              <Extensions><ext:LX><ext:MaxRunCadence>94</ext:MaxRunCadence></ext:LX></Extensions>
            </Lap>
            """);
        var fit = ActivityFiles.Prepare("run.TCX.GZ", Gzip(tcx), Source, tcx.Length);
        Assert.Equal("converted", fit.Format);
        Assert.Equal("run.fit", fit.Filename);
        var messages = Decode(fit.Bytes);
        const long start = 1_111_395_600;
        Assert.Equal(4, Assert.Single(messages[0])[0]);
        var profile = Assert.Single(messages[12]);
        Assert.Equal("Running", profile.SportName);
        Assert.Equal((1L, 1L), (profile[0], profile[1]));
        Assert.Collection(messages[20],
            m => Assert.Equal(new Dictionary<int, long>
            {
                [253] = start,
                [48] = 0,
                [2] = 3003,
                [3] = 117,
                [4] = 81,
                [5] = 0,
                [6] = 3200,
                [7] = 200
            }, m.Fields),
            m => Assert.Equal(new Dictionary<int, long> { [253] = start + 40, [48] = 64, [3] = 140, [4] = 90, [5] = 4567 }, m.Fields),
            m => Assert.Equal(new Dictionary<int, long> { [253] = start + 43, [48] = 0, [3] = 145 }, m.Fields),
            m => Assert.Equal(new Dictionary<int, long> { [253] = start + 60, [48] = 0, [3] = 149, [4] = 92, [5] = 7234 }, m.Fields));
        Assert.Collection(messages[19],
            m => Assert.Equal((40500L, 30250L, 130L, 0L, 1L), (m[7], m[8], m[15], m[23], m[24])),
            m => Assert.Equal((start + 41, 2667L, 147L, 94L), (m[2], m[9], m[15], m[18])));
        var session = Assert.Single(messages[18]);
        Assert.Equal((start, start + 60, 1L, 1L, 2L), (session[2], session[253], session[5], session[6], session[26]));
        Assert.Equal((60000L, 49250L, 7234L, 18L), (session[7], session[8], session[9], session[11]));
        Assert.Equal((137L, 149L, 88L, 94L), (session[16], session[17], session[18], session[19]));
        foreach (var summary in messages[19].Append(session))
        {
            Assert.DoesNotContain(3, summary.Fields.Keys);
            Assert.DoesNotContain(4, summary.Fields.Keys);
        }
        var activity = Assert.Single(messages[34]);
        Assert.Equal((49250L, 1L), (activity[0], activity[1]));
        Assert.Equal("original", ActivityFiles.Prepare("run.fit", fit.Bytes, Source, fit.Bytes.Length).Format);
    }

    [Fact]
    public void EmptyPositionsUseSourceSportWithoutInventingMetrics()
    {
        var tcx = Tcx(Simple("<Position/><Extensions/>"), "Other");
        var source = Source.With(new { type = "Pickleball", trainer = false });
        var messages = Decode(ActivityFiles.Prepare("match.tcx", tcx, source, 4096).Bytes);
        Assert.Equal("Pickleball", Assert.Single(messages[12]).SportName);
        var session = Assert.Single(messages[18]);
        Assert.Equal((64L, 5000L), (session[5], session[8]));
        foreach (var field in new[] { 9, 11, 16, 17, 18, 19 }) Assert.DoesNotContain(field, session.Fields.Keys);
    }

    [Fact]
    public void KeepsOriginalGpxAndPositionedTcxEvenAtZeroOnATrainer()
    {
        var tcx = Tcx(Simple("<Position><LatitudeDegrees>0</LatitudeDegrees><LongitudeDegrees>0</LongitudeDegrees></Position>"));
        var snapshot = tcx.ToArray();
        var original = ActivityFiles.Prepare("track.tcx", tcx, Source, tcx.Length);
        Assert.Equal(("track.tcx", "original"), (original.Filename, original.Format));
        Assert.Equal(snapshot, original.Bytes);
        var gps = ActivityFiles.Prepare("track.GPX.gzip", Gzip(Gpx), Source, Gpx.Length);
        Assert.Equal(("track.gpx", "original"), (gps.Filename, gps.Format));
        Assert.Equal(Gpx, gps.Bytes);
    }

    private static byte[] Frame(byte[] data)
    {
        byte[] fit = [12, 16, 100, 0, 0, 0, 0, 0, 46, 70, 73, 84, .. data, 0, 0];
        BinaryPrimitives.WriteUInt32LittleEndian(fit.AsSpan(4), (uint)data.Length);
        BinaryPrimitives.WriteUInt16LittleEndian(fit.AsSpan(^2), Checksum(fit.AsSpan(..^2)));
        return fit;
    }

    [Fact]
    public void ChecksFitStructureAndCrcIncludingBigEndianAndCompressedTime()
    {
        byte[] id = [64, 0, 0, 0, 0, 1, 0, 1, 0, 0, 4];
        byte[] records = [65, 0, 1, 0, 20, 2, 253, 4, 134, 3, 1, 2, 1, 66, 0, 0, 0, 128, 161, 132];
        var fit = Frame([.. id, .. records]);
        var original = ActivityFiles.Prepare("ride.fit.gz", Gzip(fit), Source, 4096);
        Assert.Equal(("ride.fit", "original"), (original.Filename, original.Format));
        Assert.Equal(fit, original.Bytes);
        var compressed = Frame([.. id, .. records, 66, 0, 0, 20, 0, 1, 3, 1, 2, 194, 136]);
        Assert.Equal("original", ActivityFiles.Prepare("ride.fit", compressed, Source, 4096).Format);
        var developer = Frame([.. id, 97, 0, 0, 20, 0, 1, 3, 1, 2, 1, 0, 2, 0, 1, 140, 42, 0]);
        Assert.Equal(developer, ActivityFiles.Prepare("ride.fit", developer, Source, 4096).Bytes);
        Reject("ride.fit", Frame([.. id, 97, 0, 0, 20, 0, 1, 3, 1, 2, 1, 0, 0, 0, 1, 140]));
        fit[^3] ^= 1;
        Reject("ride.fit", fit);
        Reject("ride.fit", fit[..12]);
        Reject("ride.fit", Frame(id));
        Reject("ride.fit", Frame([.. id, .. records[..^1]]));
        Reject("ride.fit", Frame([.. id[..^1], 5, .. records]));
        Reject("ride.fit", Frame([.. id, 3]));
        var header = ActivityFiles.Prepare("ride.tcx", Tcx(Simple()), Source, 4096).Bytes;
        header[12] ^= 1;
        BinaryPrimitives.WriteUInt16LittleEndian(header.AsSpan(^2), Checksum(header.AsSpan(..^2)));
        Reject("ride.fit", header);
    }

    [Fact]
    public void RejectsUnsafeNamesMislabelledMalformedAndNonActivityXml()
    {
        foreach (var name in new[] { "../x.gpx", "path\\x.gpx", "x\r\n.gpx", ".x.gpx", "x.zip", "x.gpx.gz.gz",
            "x.tcx", "x.fit", new string('é', 126) + ".gpx" }) Reject(name, Gpx);
        Reject("x.gpx", []);
        Reject("x.gpx", "<gpx/>"u8.ToArray());
        Reject("x.gpx", Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(Gpx).Replace("lat=\"0\"", "lat=\"91\"")));
        Reject("x.gpx", [.. "<!DOCTYPE gpx SYSTEM 'private-fixture'>"u8, .. Gpx]);
        Reject("x.gpx", [0xff, .. Gpx]);
        Reject("x.tcx", "<private-fixture></TCX>"u8.ToArray());
        Reject("x.tcx", Tcx(Simple("<Position><LatitudeDegrees>12</LatitudeDegrees></Position>")));
        Reject("x.tcx", Tcx(Simple("<Position lat=\"1\" lon=\"2\"/>")));
        Reject("x.tcx", Tcx(Simple("<HeartRateBpm><Value>255</Value></HeartRateBpm>")));
        Reject("x.tcx", Tcx(Simple("<DistanceMeters>1e999</DistanceMeters>")));
        Reject("x.tcx", Tcx(Simple("<Time>2025-03-20T09:00:00Z</Time>")));
        Reject("x.tcx", Tcx($"<Lap><Track>{Point("12")}{Point("01")}</Track></Lap>"));
        Reject("x.tcx", Tcx($"<Lap><Track>{Point("99")}</Track></Lap>"));
        Reject("x.tcx", Tcx("<Lap><Track><Trackpoint/></Track></Lap>"));
        Reject("x.tcx", Tcx(Simple(), new string('é', 128)));
    }

    [Fact]
    public void BoundsXmlDepthAndElementCount()
    {
        Reject("x.tcx", Tcx(Simple(string.Concat(Enumerable.Repeat("<x>", 33)) + string.Concat(Enumerable.Repeat("</x>", 33)))));
        var crowded = Tcx(Simple(string.Concat(Enumerable.Repeat("<x/>", 500_000))));
        Reject("x.tcx", crowded, 413, crowded.Length);
    }

    [Fact]
    public void AcceptsOptionalGzipHeadersWithoutUsingEmbeddedFilenames()
    {
        var compressed = Gzip(Gpx);
        byte[] decorated = [.. compressed[..3], 0x1c, .. compressed[4..10], 2, 0, 1, 2,
            .. "../private-fixture.gpx"u8, 0, .. "private-fixture"u8, 0, .. compressed[10..]];
        var original = ActivityFiles.Prepare("outer.gpx.gz", decorated, Source, 4096);
        Assert.Equal("outer.gpx", original.Filename);
        Assert.Equal(Gpx, original.Bytes);
        decorated[10] = decorated[11] = 255;
        Reject("outer.gpx.gz", decorated);
    }

    [Fact]
    public void BoundsCompressedInflatedAndConvertedBytesAndRejectsIncompleteOrJoinedGzip()
    {
        var compressed = Gzip(Gpx);
        Reject("x.gpx", [], 413, 0);
        Reject("x.gpx", Gpx, 413, Gpx.Length - 1);
        Reject("x.gpx.gz", compressed, 413, compressed.Length - 1);
        Reject("x.gpx.gz", Gzip(new byte[100_000]), 413, 512);
        Reject("x.gpx.gz", compressed[..^1]);
        Reject("x.gpx.gz", [.. compressed, .. compressed]);
        Reject("x.gpx.gz", [.. Gzip(Gpx[..32]), .. Gzip(Gpx[32..])]);
        Reject("x.gpx.gz", [.. compressed, 0]);
        Reject("x.gpx.gz", Gpx);
        compressed[^8] ^= 1;
        Reject("x.gpx.gz", compressed);
        var minimal = Encoding.UTF8.GetBytes($"<TrainingCenterDatabase><Activities><Activity>{Simple()}</Activity></Activities></TrainingCenterDatabase>");
        Reject("x.tcx", minimal, 413, minimal.Length);
    }
}
