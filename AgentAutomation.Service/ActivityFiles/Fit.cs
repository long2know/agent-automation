using System.Buffers;
using System.Buffers.Binary;
using System.Text;

namespace AgentAutomation;

internal static class Fit
{
    private const int HeaderBytes = 14;
    private const byte ActivityFile = 4;
    private const byte DefinitionFlag = 0x40;
    private const byte DeveloperFields = 0x20;
    private const byte CompressedTime = 0x80;

    // The low five bits identify the base type independently of its endian flag.
    private static ReadOnlySpan<byte> Widths => [1, 1, 1, 2, 2, 4, 4, 1, 4, 8, 1, 2, 4, 1, 8, 8, 8];
    private readonly record struct Definition(ushort Global, int Size, int TypeOffset, bool TimestampFirst);
    private static AppError Malformed() => Invalid("Invalid or incomplete FIT activity");

    public static void Validate(ReadOnlySpan<byte> bytes)
    {
        if (bytes.IsEmpty || bytes[0] is not (12 or HeaderBytes) || bytes.Length <= bytes[0] + 2 ||
            (bytes[1] >> 4) is not (1 or 2) || !bytes[8..12].SequenceEqual(".FIT"u8) ||
            BinaryPrimitives.ReadUInt32LittleEndian(bytes[4..]) != bytes.Length - bytes[0] - 2 ||
            (bytes[0] == HeaderBytes && BinaryPrimitives.ReadUInt16LittleEndian(bytes[12..]) != 0 &&
                ActivityCrc.Fit(bytes[..HeaderBytes]) != 0) || ActivityCrc.Fit(bytes) != 0) throw Malformed();

        // Walk the local definitions; vendor-specific payloads stay byte-for-byte intact.
        var definitions = new Definition[16];
        var data = bytes[bytes[0]..^2];
        var hasId = false;
        var hasData = false;
        while (!data.IsEmpty)
        {
            var tag = data[0];
            data = data[1..];
            var compressed = (tag & CompressedTime) != 0;
            var local = compressed ? (tag >> 5) & 3 : tag & 15;
            if (!compressed)
            {
                if ((tag & 0x10) != 0) throw Malformed();
                if ((tag & DefinitionFlag) != 0)
                {
                    definitions[local] = ReadDefinition(ref data, (tag & DeveloperFields) != 0);
                    continue;
                }
                if ((tag & DeveloperFields) != 0) throw Malformed();
            }

            var definition = definitions[local];
            if (definition.Size == 0 || (compressed && !hasId)) throw Malformed();
            // Compressed time replaces field 253 when present at the start of this definition.
            var size = definition.Size - (compressed && definition.TimestampFirst ? 4 : 0);
            if (size > data.Length) throw Malformed();
            if (!hasId)
            {
                if (definition.TypeOffset < 0 || data[definition.TypeOffset] != ActivityFile) throw Malformed();
                hasId = true;
            }
            else if (definition.Global is 20 or 18) hasData = true;
            data = data[size..];
        }
        if (!hasData) throw Malformed();
    }

    private static Definition ReadDefinition(ref ReadOnlySpan<byte> data, bool developer)
    {
        if (data.Length < 5 || data[0] != 0 || data[1] > 1) throw Malformed();
        var global = data[1] == 0 ? BinaryPrimitives.ReadUInt16LittleEndian(data[2..])
            : BinaryPrimitives.ReadUInt16BigEndian(data[2..]);
        var count = data[4];
        data = data[5..];
        var length = 0;
        var typeOffset = -1;
        var timestampFirst = false;
        for (var i = 0; i < count; i++)
        {
            if (data.Length < 3 || data[1] == 0) throw Malformed();
            var type = data[2] & 31;
            if (type >= Widths.Length || data[1] % Widths[type] != 0) throw Malformed();
            if (i == 0 && data[0] == 253 && data[1] == 4) timestampFirst = true;
            if (global == 0 && data[0] == 0 && data[1] == 1) typeOffset = length;
            length += data[1];
            data = data[3..];
        }
        if (developer)
        {
            if (data.IsEmpty) throw Malformed();
            var extra = data[0];
            data = data[1..];
            for (var i = 0; i < extra; i++)
            {
                if (data.Length < 3 || data[1] == 0) throw Malformed();
                length += data[1];
                data = data[3..];
            }
        }
        if (length == 0) throw Malformed();
        return new(global, length, typeOffset, timestampFirst);
    }

    public const byte EnumType = 0, Uint8 = 2, Uint16 = 0x84, Uint32 = 0x86, StringType = 7;
    private const byte Uint32Z = 0x8c;
    public readonly record struct Field(byte Id, byte Type, string Name, string? Text = null)
    {
        public int Size => Text == null ? Widths[Type & 31] : Encoding.UTF8.GetByteCount(Text) + 1;
    }

    public delegate void Message(params ReadOnlySpan<double?> values);

    public sealed class Writer
    {
        private readonly ArrayBufferWriter<byte> data = new();
        private readonly int limit;
        private byte nextLocal;

        public Writer(double created, int maxBytes)
        {
            limit = maxBytes - HeaderBytes - 2;
            var id = Define(0, new(0, EnumType, "type"), new(1, Uint16, "manufacturer"),
                new(2, Uint16, "product"), new(3, Uint32Z, "serial"), new(4, Uint32, "timeCreated"));
            // FIT development manufacturer: this software is not the recording device.
            id(ActivityFile, 255, 0, 1, created);
        }

        private Span<byte> Reserve(int count)
        {
            if (count > limit - data.WrittenCount) throw ActivityFiles.TooLarge();
            return data.GetSpan(count)[..count];
        }

        public Message Define(ushort global, params Field[] fields)
        {
            var local = nextLocal++;
            var definition = Reserve(6 + fields.Length * 3);
            definition[0] = (byte)(DefinitionFlag | local);
            definition[1] = definition[2] = 0;
            BinaryPrimitives.WriteUInt16LittleEndian(definition[3..], global);
            definition[5] = (byte)fields.Length;
            var length = 1;
            for (var i = 0; i < fields.Length; i++)
            {
                var field = fields[i];
                if (field.Size > 255) throw Invalid("Sport name is too long for FIT");
                definition[6 + 3 * i] = field.Id;
                definition[7 + 3 * i] = (byte)field.Size;
                definition[8 + 3 * i] = field.Type;
                length += field.Size;
            }
            data.Advance(definition.Length);

            return (params ReadOnlySpan<double?> values) =>
            {
                var record = Reserve(length);
                record[0] = local;
                var offset = 1;
                var column = 0;
                foreach (var field in fields)
                {
                    var target = record.Slice(offset, field.Size);
                    if (field.Text is { } text)
                    {
                        Encoding.UTF8.GetBytes(text, target);
                        target[^1] = 0;
                    }
                    else if (values[column++] is { } value)
                    {
                        // All ones is FIT's invalid sentinel, not a representable measurement.
                        if (!double.IsInteger(value) || value < 0 || value >= (1L << (8 * target.Length)) - 1)
                            throw Invalid($"TCX {field.Name} is out of FIT range");
                        switch (target.Length)
                        {
                            case 1: target[0] = (byte)value; break;
                            case 2: BinaryPrimitives.WriteUInt16LittleEndian(target, (ushort)value); break;
                            case 4: BinaryPrimitives.WriteUInt32LittleEndian(target, (uint)value); break;
                        }
                    }
                    else target.Fill(0xff);
                    offset += target.Length;
                }
                data.Advance(length);
            };
        }

        public byte[] Finish()
        {
            var bytes = new byte[HeaderBytes + data.WrittenCount + 2];
            bytes[0] = HeaderBytes;
            bytes[1] = 0x20; // Protocol 2.0
            BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan(2), 2184); // Profile 21.84
            BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(4), (uint)data.WrittenCount);
            ".FIT"u8.CopyTo(bytes.AsSpan(8));
            BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan(12), ActivityCrc.Fit(bytes.AsSpan(0, 12)));
            data.WrittenSpan.CopyTo(bytes.AsSpan(HeaderBytes));
            BinaryPrimitives.WriteUInt16LittleEndian(bytes.AsSpan(^2), ActivityCrc.Fit(bytes.AsSpan(..^2)));
            return bytes;
        }
    }
}
