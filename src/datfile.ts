// Read DAT files (Logiqx XML): the header name, and the games with their ROMs.

import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config, Pass } from "./config.ts";
import { cmp, htmlUnescape } from "./util.ts";

export type DatHeader = { name: string; version: string };

const NAME_RE = /<name>(.*?)<\/name>/;
const VERSION_RE = /<version>(.*?)<\/version>/;
const HEAD_BYTES = 8192;

/** The name and version from the start of a DAT. null when there is no name. */
export const datHeader = (head: Uint8Array): DatHeader | null => {
  const text = Buffer.from(head.buffer, head.byteOffset, Math.min(head.byteLength, HEAD_BYTES)).toString("utf8");
  const name = NAME_RE.exec(text);
  if (!name) return null;
  return { name: htmlUnescape(name[1] ?? ""), version: htmlUnescape(VERSION_RE.exec(text)?.[1] ?? "") };
};

/** The first bytes of a file, enough for the DAT header. */
export const readHead = (path: string): Buffer => {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.subarray(0, readSync(fd, buffer, 0, HEAD_BYTES, 0));
  } finally {
    closeSync(fd);
  }
};

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => cmp(a.name, b.name))
    .flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));

/** Every .dat file under a folder, in path order. A missing folder has none. */
export const datFiles = (dir: string): string[] => {
  try {
    return walk(dir).filter((path) => path.toLowerCase().endsWith(".dat"));
  } catch {
    return [];
  }
};

/** The processed DAT folder of a pass. igir --dat points here. */
export const passDatDir = (config: Config, pass: Pass): string => join(config.processed, pass.source);

export type IndexedDat = { path: string; pass: Pass; folder: string };

/** {DAT name: file, pass and Games folder} for every processed DAT. The Games folder is the folder that holds the DAT. */
export const indexDats = (config: Config): Map<string, IndexedDat> => {
  const index = new Map<string, IndexedDat>();
  for (const pass of config.passes) {
    for (const path of datFiles(passDatDir(config, pass))) {
      const header = datHeader(readHead(path));
      if (header && !index.has(header.name)) index.set(header.name, { path, pass, folder: basename(dirname(path)) });
    }
  }
  return index;
};

export type Rom = { name: string; crc: string };
export type Game = { name: string; cloneof: string; roms: Rom[] };

const GAME_RE = /<(game|machine)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
const ROM_RE = /<rom\b([^>]*?)\/?>/g;
const ATTR_RE = /([\w:-]+)\s*=\s*"([^"]*)"/g;

const attributes = (source: string): Record<string, string> =>
  Object.fromEntries([...source.matchAll(ATTR_RE)].map((match) => [match[1] ?? "", htmlUnescape(match[2] ?? "")]));

/** The games (or machines) of DAT text, each with its parent and ROMs. Games without a name are left out. */
export const parseGames = (text: string): Game[] =>
  [...text.matchAll(GAME_RE)]
    .map((match) => {
      const attrs = attributes(match[2] ?? "");
      const roms = [...(match[3] ?? "").matchAll(ROM_RE)].map((rom) => {
        const romAttrs = attributes(rom[1] ?? "");
        return { name: romAttrs.name ?? "", crc: (romAttrs.crc ?? "").toLowerCase() };
      });
      return { name: attrs.name ?? "", cloneof: attrs.cloneof ?? "", roms };
    })
    .filter((game) => game.name !== "");

export const readGames = (path: string): Game[] => parseGames(readFileSync(path, "utf8"));
