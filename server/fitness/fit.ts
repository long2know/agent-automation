import { invalid } from "../errors.js";

const MAGIC = Buffer.from(".FIT");
const HEADER_BYTES = 14;
const ACTIVITY_FILE = 4;
const DEFINITION = 0x40;
const DEVELOPER_FIELDS = 0x20;
const COMPRESSED_TIME = 0x80;
// FIT base type numbers occupy the low five bits, independent of the endian flag.
const BASE_BYTES = [1, 1, 1, 2, 2, 4, 4, 1, 4, 8, 1, 2, 4, 1, 8, 8, 8];

// FIT uses CRC-16/ARC, seeded with zero, for both the header and the whole file.
const crcTable = Uint16Array.from({ length: 256 }, (_, byte) => {
  for (let i = 0; i < 8; i++) byte = (byte >>> 1) ^ (byte & 1 ? 0xa001 : 0);
  return byte;
});

function crc(bytes: Buffer): number {
  let value = 0;
  for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255];
  return value;
}

interface Definition {
  global: number;
  size: number;
  typeOffset?: number;
  timestampFirst: boolean;
}

/** Walk definitions rather than interpreting vendor-specific data or rewriting the original. */
export function validateFit(bytes: Buffer): void {
  const malformed = () => invalid("Invalid or incomplete FIT activity");
  const header = bytes[0];
  const end = bytes.length - 2;
  if (
    (header !== 12 && header !== HEADER_BYTES) ||
    end <= header ||
    ![1, 2].includes(bytes[1] >>> 4) ||
    !bytes.subarray(8, 12).equals(MAGIC) ||
    bytes.readUInt32LE(4) !== end - header ||
    (header === HEADER_BYTES && bytes.readUInt16LE(12) !== 0 && crc(bytes.subarray(0, header)) !== 0) ||
    crc(bytes) !== 0
  ) {
    throw malformed();
  }

  const definitions = new Map<number, Definition>();
  let hasId = false;
  let hasData = false;
  for (let offset = header; offset < end; ) {
    const tag = bytes[offset++];
    const compressed = (tag & COMPRESSED_TIME) !== 0;
    const local = compressed ? (tag >>> 5) & 3 : tag & 15;
    if (!compressed && tag & (tag & DEFINITION ? 0x10 : 0x30)) throw malformed();
    if (!compressed && tag & DEFINITION) {
      if (offset + 5 > end || bytes[offset] !== 0 || bytes[offset + 1] > 1) throw malformed();
      const global = bytes[offset + 1] ? bytes.readUInt16BE(offset + 2) : bytes.readUInt16LE(offset + 2);
      const count = bytes[offset + 4];
      offset += 5;
      const definition: Definition = { global, size: 0, timestampFirst: false };
      for (let i = 0; i < count; i++, offset += 3) {
        if (offset + 3 > end || !bytes[offset + 1]) throw malformed();
        const field = bytes[offset];
        const size = bytes[offset + 1];
        const width = BASE_BYTES[bytes[offset + 2] & 31];
        if (!width || size % width !== 0) throw malformed();
        if (i === 0 && field === 253 && size === 4) definition.timestampFirst = true;
        if (global === 0 && field === 0 && size === 1) definition.typeOffset = definition.size;
        definition.size += size;
      }
      if (tag & DEVELOPER_FIELDS) {
        if (offset === end) throw malformed();
        const extra = bytes[offset++];
        for (let i = 0; i < extra; i++, offset += 3) {
          if (offset + 3 > end || !bytes[offset + 1]) throw malformed();
          definition.size += bytes[offset + 1];
        }
      }
      if (!definition.size) throw malformed();
      definitions.set(local, definition);
      continue;
    }

    const definition = definitions.get(local);
    if (!definition || (compressed && !hasId)) throw malformed();
    // Compressed headers supply the time. Some encoders use a separate local
    // definition without field 253; others omit the leading timestamp in data.
    const next = offset + definition.size - (compressed && definition.timestampFirst ? 4 : 0);
    if (next > end) throw malformed();
    if (!hasId) {
      if (definition.typeOffset === undefined || bytes[offset + definition.typeOffset] !== ACTIVITY_FILE) {
        throw malformed();
      }
      hasId = true;
    } else if (definition.global === 20 || definition.global === 18) {
      hasData = true;
    }
    offset = next;
  }
  if (!hasData) throw malformed();
}

export const ENUM = 0;
export const UINT8 = 2;
export const UINT16 = 0x84;
export const UINT32 = 0x86;
export const STRING = 7;
const UINT32Z = 0x8c;
type Field = readonly [id: number, baseType: number, stringBytes?: number];

/** Little-endian FIT messages. Optional unsigned fields use FIT's all-ones invalid sentinel. */
export class FitWriter {
  private readonly parts: Buffer[] = [];
  private local = 0;

  constructor(created: number) {
    const fileId = this.define(0, {
      type: [0, ENUM],
      manufacturer: [1, UINT16],
      product: [2, UINT16],
      serial: [3, UINT32Z],
      timeCreated: [4, UINT32],
    });
    // Identify this software writer under FIT's development manufacturer, not a recording device.
    fileId({ type: ACTIVITY_FILE, manufacturer: 255, product: 0, serial: 1, timeCreated: created });
  }

  define<K extends string>(global: number, fields: Record<K, Field>) {
    const local = this.local++;
    const definition = [DEFINITION | local, 0, 0, global, 0, Object.keys(fields).length];
    const columns: [K, number][] = [];
    let length = 1;
    for (const key in fields) {
      const [id, type, stringBytes] = fields[key];
      const size = stringBytes ?? BASE_BYTES[type & 31];
      if (size > 255) throw invalid("Sport name is too long for FIT");
      definition.push(id, size, type);
      columns.push([key, size]);
      length += size;
    }
    this.parts.push(Buffer.from(definition));
    return (values: Record<K, number | string | undefined>) => {
      const message = Buffer.alloc(length, 255);
      message[0] = local;
      let offset = 1;
      for (const [key, size] of columns) {
        const value = values[key];
        if (typeof value === "string") {
          message.write(`${value}\0`, offset, size);
        } else if (typeof value === "number") {
          if (!Number.isInteger(value) || value < 0 || value >= 2 ** (size * 8) - 1) {
            throw invalid(`TCX ${key} is out of FIT range`);
          }
          message.writeUIntLE(value, offset, size);
        }
        offset += size;
      }
      this.parts.push(message);
    };
  }

  finish(): Buffer {
    const file = Buffer.concat([Buffer.alloc(HEADER_BYTES), ...this.parts, Buffer.alloc(2)]);
    file[0] = HEADER_BYTES;
    file[1] = 0x20; // Protocol 2.0
    file.writeUInt16LE(2184, 2); // Profile 21.84
    file.writeUInt32LE(file.length - HEADER_BYTES - 2, 4);
    MAGIC.copy(file, 8);
    file.writeUInt16LE(crc(file.subarray(0, 12)), 12);
    file.writeUInt16LE(crc(file.subarray(0, -2)), file.length - 2);
    return file;
  }
}
