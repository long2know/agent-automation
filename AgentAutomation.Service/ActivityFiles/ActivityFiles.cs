using System.Buffers.Binary;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentAutomation;

internal sealed record PreparedFile(string Filename, byte[] Bytes, string Format);

internal static class ActivityFiles
{
    internal static AppError TooLarge() => new(413, "file_too_large", "Activity file exceeds the upload limit");

    public static PreparedFile Prepare(string filename, byte[] bytes, JsonObject activity, int maxBytes)
    {
        if (maxBytes <= 0 || bytes.Length > maxBytes) throw TooLarge();
        if (Encoding.UTF8.GetByteCount(filename) > 255 ||
            Regex.Match(filename, """\A(?!\.)([^\p{Cc}"/\\:]+)\.(fit|tcx|gpx)(\.gz(?:ip)?)?\z""",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) is not { Success: true } match)
            throw Invalid("Expected a FIT, TCX or GPX filename, optionally gzip compressed");

        var stem = match.Groups[1].Value;
        var type = match.Groups[2].Value.ToLowerInvariant();
        var data = match.Groups[3].Success ? Unpack(bytes, maxBytes) : bytes;
        if (data.Length == 0) throw Invalid("Empty activity file");
        switch (type)
        {
            case "fit":
                Fit.Validate(data);
                break;
            case "gpx":
                ActivityXml.ValidateGpx(data);
                break;
            case "tcx":
                var tcx = ActivityXml.ReadTcx(data);
                if (!tcx.Laps.Any(lap => lap.Points.Any(point => point.HasPosition)))
                    return new($"{stem}.fit", IndoorFit.Encode(tcx, activity, maxBytes), "converted");
                break;
        }
        return new($"{stem}.{type}", data, "original");
    }

    private static AppError BadGzip() => Invalid("Invalid or incomplete gzip activity file");

    private static byte[] Unpack(byte[] bytes, int maxBytes)
    {
        // GZipStream can join members or silently accept a truncated trailer. Read one
        // RFC 1952 member, checking the raw DEFLATE boundary, CRC32 and original size.
        var end = bytes.Length - 8;
        if (end <= 10 || bytes[0] != 0x1f || bytes[1] != 0x8b || bytes[2] != 8 || (bytes[3] & 0xe0) != 0)
            throw BadGzip();
        var flags = bytes[3];
        var offset = 10;
        if ((flags & 4) != 0) offset += 2 + BinaryPrimitives.ReadUInt16LittleEndian(bytes.AsSpan(offset));
        foreach (var flag in new[] { 8, 16 }) // NUL-terminated filename and comment
        {
            if ((flags & flag) == 0) continue;
            if (offset >= end) throw BadGzip();
            var terminator = Array.IndexOf(bytes, (byte)0, offset, end - offset);
            if (terminator < 0) throw BadGzip();
            offset = terminator + 1;
        }
        if ((flags & 2) != 0)
        {
            if (offset + 2 >= end || BinaryPrimitives.ReadUInt16LittleEndian(bytes.AsSpan(offset)) !=
                (ushort)ActivityCrc.Gzip(bytes.AsSpan(0, offset))) throw BadGzip();
            offset += 2;
        }
        if (offset >= end) throw BadGzip();

        using var input = new MemoryStream(bytes, writable: false) { Position = offset };
        using var deflate = new DeflateStream(input, CompressionMode.Decompress);
        using var output = new MemoryStream();
        Span<byte> buffer = stackalloc byte[16384];
        try
        {
            int read;
            while ((read = deflate.Read(buffer)) != 0)
            {
                if (output.Length + read > maxBytes) throw TooLarge();
                output.Write(buffer[..read]);
            }
        }
        catch (InvalidDataException) { throw BadGzip(); }

        if (input.Position != end || BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan(^4)) != output.Length ||
            BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan(end)) !=
            ActivityCrc.Gzip(output.GetBuffer().AsSpan(0, (int)output.Length))) throw BadGzip();
        return output.ToArray();
    }
}

internal static class ActivityCrc
{
    private static readonly uint[] Arc = Table(0xa001);
    private static readonly uint[] Ieee = Table(0xedb88320);

    public static ushort Fit(ReadOnlySpan<byte> bytes) => (ushort)Compute(bytes, Arc, 0);
    public static uint Gzip(ReadOnlySpan<byte> bytes) => ~Compute(bytes, Ieee, uint.MaxValue);

    private static uint[] Table(uint polynomial)
    {
        var table = new uint[256];
        for (uint i = 0; i < table.Length; i++)
        {
            var value = i;
            for (var bit = 0; bit < 8; bit++) value = (value >> 1) ^ ((value & 1) == 0 ? 0 : polynomial);
            table[i] = value;
        }
        return table;
    }

    private static uint Compute(ReadOnlySpan<byte> bytes, uint[] table, uint value)
    {
        foreach (var b in bytes) value = (value >> 8) ^ table[(value ^ b) & 255];
        return value;
    }
}
