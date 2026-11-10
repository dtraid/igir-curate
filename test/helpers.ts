// Shared test helpers: temp folders, a test config, a small zip writer.

import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { type Config, defaults, merge, toConfig } from "../src/config.ts";
import { formatCsv } from "../src/util.ts";

const created: string[] = [];
afterAll(() => created.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A new empty temp folder, removed after the test file ran. */
export const tmpDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "igir-curate-test-"));
  created.push(dir);
  return dir;
};

/** Write a file and its parent folders. Returns the path. */
export const write = (path: string, content: string | Uint8Array = ""): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

/** The default config with games = <base>/Games, plus overrides in config.toml form. */
export const testConfig = (base: string, overrides: Record<string, unknown> = {}): Config => {
  mkdirSync(join(base, "Games"), { recursive: true });
  return toConfig(merge(defaults(), { games: "Games", igir: ["igir"], ...overrides }), base);
};

export const writeCsv = (path: string, rows: string[][]): string => write(path, formatCsv(rows));

const u16 = (value: number): Buffer => {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
};
const u32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
};

/** Build a zip in memory. Members are stored, or deflated when `deflate` is set. */
export const makeZip = (members: Record<string, string | Uint8Array>, deflate = false): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(members)) {
    const data = Buffer.from(content);
    const packed = deflate ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name, "utf8");
    const common = Buffer.concat([u16(20), u16(0x800), u16(deflate ? 8 : 0), u16(0), u16(0x21), u32(crc32(data)), u32(packed.length), u32(data.length), u16(nameBytes.length), u16(0)]);
    const local = Buffer.concat([u32(0x04034b50), common, nameBytes, packed]);
    centrals.push(Buffer.concat([u32(0x02014b50), u16(20), common, u16(0), u16(0), u16(0), u32(0), u32(offset), nameBytes]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  const count = centrals.length;
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(count), u16(count), u32(directory.length), u32(offset), u16(0)]);
  return Buffer.concat([...locals, directory, end]);
};

/** A minimal Logiqx DAT. Each game: [name, cloneof or "", [[rom name, crc], ...]]. */
export const datXml = (name: string, games: [string, string, [string, string][]][] = [], version = "1"): string =>
  `<?xml version="1.0"?>\n<datafile>\n\t<header>\n\t\t<name>${name}</name>\n\t\t<description>${name}</description>\n\t\t<version>${version}</version>\n\t</header>\n` +
  games
    .map(
      ([game, cloneof, roms]) =>
        `\t<game name="${game}"${cloneof ? ` cloneof="${cloneof}"` : ""}>\n\t\t<description>${game}</description>\n` +
        roms.map(([rom, crc]) => `\t\t<rom name="${rom}" size="4" crc="${crc}"/>\n`).join("") +
        "\t</game>\n",
    )
    .join("") +
  "</datafile>\n";
