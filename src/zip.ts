// A small zip reader: the central directory (names, CRCs, sizes) and single members.
// It reads only the bytes it needs, so listing a multi-gigabyte zip is cheap.
// Stored and deflated members are supported, which is what DAT packs and ROM zips use.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";
import { UserError } from "./util.ts";

export type ZipEntry = {
  name: string;
  crc: number;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
  isDir: boolean;
  encrypted: boolean;
};

type Reader = { size: number; read: (position: number, length: number) => Buffer };

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_COMMENT = 0xffff;

const bufferReader = (data: Uint8Array): Reader => {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return { size: buffer.length, read: (position, length) => buffer.subarray(position, position + length) };
};

const withReader = <T>(source: string | Uint8Array, use: (reader: Reader) => T): T => {
  if (typeof source !== "string") return use(bufferReader(source));
  const fd = openSync(source, "r");
  try {
    const read = (position: number, length: number): Buffer => {
      const buffer = Buffer.alloc(length);
      const got = readSync(fd, buffer, 0, length, position);
      return buffer.subarray(0, got);
    };
    return use({ size: fstatSync(fd).size, read });
  } finally {
    closeSync(fd);
  }
};

type Directory = { entries: number; size: number; offset: number };

const findDirectory = (reader: Reader): Directory | null => {
  const tailLength = Math.min(reader.size, MAX_COMMENT + 22);
  const tailStart = reader.size - tailLength;
  const tail = reader.read(tailStart, tailLength);
  for (let i = tail.length - 22; i >= 0; i--) {
    // A real end record is followed by its comment and nothing else.
    if (tail.readUInt32LE(i) !== EOCD || i + 22 + tail.readUInt16LE(i + 20) !== tail.length) continue;
    const directory = { entries: tail.readUInt16LE(i + 10), size: tail.readUInt32LE(i + 12), offset: tail.readUInt32LE(i + 16) };
    const needs64 = directory.entries === 0xffff || directory.size === 0xffffffff || directory.offset === 0xffffffff;
    if (!needs64) return directory;
    const locator = reader.read(tailStart + i - 20, 20);
    if (locator.length < 20 || locator.readUInt32LE(0) !== EOCD64_LOCATOR) return directory;
    const record = reader.read(Number(locator.readBigUInt64LE(8)), 56);
    if (record.length < 56 || record.readUInt32LE(0) !== EOCD64) return null;
    return { entries: Number(record.readBigUInt64LE(32)), size: Number(record.readBigUInt64LE(40)), offset: Number(record.readBigUInt64LE(48)) };
  }
  return null;
};

/** The zip64 extra field replaces each 32-bit value that is 0xFFFFFFFF, in this order: size, compressed size, offset. */
const applyZip64 = (extra: Buffer, entry: ZipEntry): ZipEntry => {
  let position = 0;
  while (position + 4 <= extra.length) {
    const id = extra.readUInt16LE(position);
    const length = extra.readUInt16LE(position + 2);
    if (id === 0x0001) {
      let at = position + 4;
      const next = (): number => {
        const value = Number(extra.readBigUInt64LE(at));
        at += 8;
        return value;
      };
      const size = entry.size === 0xffffffff ? next() : entry.size;
      const compressedSize = entry.compressedSize === 0xffffffff ? next() : entry.compressedSize;
      const offset = entry.offset === 0xffffffff ? next() : entry.offset;
      return { ...entry, size, compressedSize, offset };
    }
    position += 4 + length;
  }
  return entry;
};

const parseDirectory = (reader: Reader, directory: Directory): ZipEntry[] | null => {
  if (directory.offset + directory.size > reader.size) return null;
  const data = reader.read(directory.offset, directory.size);
  const entries: ZipEntry[] = [];
  let position = 0;
  for (let n = 0; n < directory.entries; n++) {
    if (position + 46 > data.length || data.readUInt32LE(position) !== CENTRAL) return null;
    const flags = data.readUInt16LE(position + 8);
    const nameLength = data.readUInt16LE(position + 28);
    const extraLength = data.readUInt16LE(position + 30);
    const commentLength = data.readUInt16LE(position + 32);
    const nameBytes = data.subarray(position + 46, position + 46 + nameLength);
    const name = nameBytes.toString(flags & 0x800 ? "utf8" : "latin1");
    const entry: ZipEntry = {
      name,
      crc: data.readUInt32LE(position + 16),
      method: data.readUInt16LE(position + 10),
      compressedSize: data.readUInt32LE(position + 20),
      size: data.readUInt32LE(position + 24),
      offset: data.readUInt32LE(position + 42),
      isDir: name.endsWith("/"),
      encrypted: (flags & 0x1) !== 0,
    };
    const extra = data.subarray(position + 46 + nameLength, position + 46 + nameLength + extraLength);
    entries.push(applyZip64(extra, entry));
    position += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
};

/** The entries of a zip file or zip bytes. null when the source is not a zip, or its directory is damaged. */
export const zipEntries = (source: string | Uint8Array): ZipEntry[] | null =>
  withReader(source, (reader) => {
    try {
      const directory = findDirectory(reader);
      return directory ? parseDirectory(reader, directory) : null;
    } catch (error) {
      if (error instanceof RangeError) return null; // a length field points outside the file
      throw error;
    }
  });

/** The bytes of one member. */
export const zipRead = (source: string | Uint8Array, entry: ZipEntry): Buffer =>
  withReader(source, (reader) => {
    const header = reader.read(entry.offset, 30);
    if (header.length < 30 || header.readUInt32LE(0) !== LOCAL) throw new UserError(`zip: bad local header for ${entry.name}`);
    const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const raw = reader.read(start, entry.compressedSize);
    if (entry.encrypted) throw new UserError(`zip: ${entry.name} is encrypted`);
    if (entry.method === 0) return raw;
    // The size limit stops a small member that claims to inflate to a huge one.
    if (entry.method === 8) return inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
    throw new UserError(`zip: ${entry.name} uses compression method ${entry.method}, only stored and deflated members are supported`);
  });

/** CRC32 as 8 lower-case hex digits. */
export const crcHex = (crc: number): string => (crc >>> 0).toString(16).padStart(8, "0");

/**
 * true when every member of the zip can be read and its data has the CRC the directory states.
 * false for a file that is not a zip, a damaged or encrypted member, an unsupported
 * compression method, or a member larger than `maxMemberBytes`.
 */
export const zipIsSound = (path: string, maxMemberBytes: number): boolean => {
  const entries = zipEntries(path);
  if (entries === null) return false;
  try {
    return entries.filter((entry) => !entry.isDir).every((entry) => entry.size <= maxMemberBytes && crc32(zipRead(path, entry)) === entry.crc);
  } catch {
    return false;
  }
};
