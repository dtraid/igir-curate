// Unmatched files that look like a DAT entry: bad dumps, spare copies, unused good dumps.
//
// igir lists every file that matched no DAT as UNUSED. This module takes the ones
// whose name (or whose zip member name) equals a DAT game or ROM name, reads their
// CRCs and compares them with the DAT. A spare copy is a file whose content is the
// same ROM that igir already uses elsewhere. curate deletes a spare copy when a copy
// sits in the platform folder. This is the only thing the tool ever deletes.

import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { join, parse, sep } from "node:path";
import { crc32 } from "node:zlib";
import { readGames } from "./datfile.ts";
import { cmp, readCsv, unique } from "./util.ts";
import { crcHex, zipEntries, zipIsSound } from "./zip.ts";

export const MAX_CRC_BYTES = 512 * 1024 * 1024;

export type Kind = "spare" | "good-unused" | "partial" | "bad" | "large";

export type Entry = { datName: string; game: string; crcs: ReadonlySet<string> };

export type Unmatched = {
  path: string;
  datName: string;
  game: string;
  kind: Kind;
  /** The files igir used for this game. */
  copies: string[];
  fileCrcs: ReadonlySet<string>;
  datCrcs: ReadonlySet<string>;
};

export type SpareAction = { delete: string; keep: string; game: string; datName: string; datCrcs: ReadonlySet<string> };

/** Owned games: {DAT name: {game name: [file paths]}}. */
export type Owned = Map<string, Map<string, string[]>>;

const isSubset = (small: ReadonlySet<string>, big: ReadonlySet<string>): boolean => [...small].every((value) => big.has(value));
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && isSubset(a, b);
const common = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => [...a].filter((value) => b.has(value)).length;

/** The file holds exactly the game's ROMs, nothing else. */
export const isExact = (u: Unmatched): boolean => u.datCrcs.size > 0 && sameSet(u.fileCrcs, u.datCrcs);

export const verdict = (u: Unmatched): string => {
  if (u.kind === "large") return "not checked, the file is larger than 512 MB";
  if (u.kind === "spare") return `spare copy, the same ROM is also at ${u.copies[0]}${isExact(u) ? "" : " (this file holds extra files too)"}`;
  if (u.kind === "good-unused") return "good dump that igir did not use, run sort again";
  if (u.kind === "partial") return `bad dump, ${common(u.datCrcs, u.fileCrcs)} of ${u.datCrcs.size} ROMs match the DAT`;
  return "bad dump, the CRC does not match the DAT entry";
};

const stem = (path: string): string => parse(path).name.toLowerCase();

/** {lower-case name: entries} of one DAT, keyed by game name and by ROM name without extension. */
export const datEntries = (datPath: string, datName: string): Map<string, Entry[]> => {
  const index = new Map<string, Entry[]>();
  for (const game of readGames(datPath)) {
    const entry: Entry = { datName, game: game.name, crcs: new Set(game.roms.map((rom) => rom.crc).filter(Boolean)) };
    const keys = unique([game.name.toLowerCase(), ...game.roms.filter((rom) => rom.name).map((rom) => stem(rom.name))]);
    for (const key of keys) index.set(key, [...(index.get(key) ?? []), entry]);
  }
  return index;
};

/** The entries of every DAT, keyed by lower-case game and ROM name stems. */
export const nameIndex = (dats: Map<string, string>): Map<string, Entry[]> => {
  const names = new Map<string, Entry[]>();
  for (const [datName, datPath] of dats) {
    for (const [key, entries] of datEntries(datPath, datName)) names.set(key, [...(names.get(key) ?? []), ...entries]);
  }
  return names;
};

const crcOfFile = (path: string): string => {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(1 << 20);
    let crc = 0;
    for (let got = readSync(fd, buffer, 0, buffer.length, null); got > 0; got = readSync(fd, buffer, 0, buffer.length, null)) {
      crc = crc32(buffer.subarray(0, got), crc);
    }
    return crcHex(crc);
  } finally {
    closeSync(fd);
  }
};

/** CRC32 of a loose file, or of every member of a zip. null when the file is too large to read. */
export const fileCrcs = (path: string): ReadonlySet<string> | null => {
  const entries = zipEntries(path);
  if (entries) return new Set(entries.filter((entry) => !entry.isDir).map((entry) => crcHex(entry.crc)));
  if (statSync(path).size > MAX_CRC_BYTES) return null;
  return new Set([crcOfFile(path)]);
};

/** The names a file could be matched by: its own stem, and the stems of its zip members. */
export const nameKeys = (path: string): string[] =>
  unique([stem(path), ...(zipEntries(path) ?? []).filter((entry) => !entry.isDir).map((entry) => stem(entry.name))]);

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

/** Judge one unmatched file against the DAT entries that share its name. null when no entry does. */
export const classify = (path: string, index: Map<string, Entry[]>, owned: Owned): Unmatched | null => {
  const [first] = nameKeys(path).flatMap((key) => index.get(key) ?? []);
  if (!first) return null;
  const crcs = fileCrcs(path);
  const copies = owned.get(first.datName)?.get(first.game) ?? [];
  const kind: Kind =
    crcs === null
      ? "large"
      : first.crcs.size > 0 && isSubset(first.crcs, crcs)
        ? copies.length > 0
          ? "spare"
          : "good-unused"
        : common(first.crcs, crcs) > 0
          ? "partial"
          : "bad";
  return { path, datName: first.datName, game: first.game, kind, copies, fileCrcs: crcs ?? new Set(), datCrcs: first.crcs };
};

const REPORT_COLUMNS = ["Status", "ROM Files"];

/** UNUSED files of the igir reports that no report lists as a FOUND file. */
export const unmatchedFiles = (csvPaths: string[]): string[] => {
  const rows = csvPaths.flatMap((path) => readCsv(path, REPORT_COLUMNS));
  const filesOf = (status: string): string[] => rows.filter((row) => row.Status === status).flatMap((row) => (row["ROM Files"] ?? "").split("|").filter(Boolean));
  const found = new Set(filesOf("FOUND"));
  return unique(filesOf("UNUSED"))
    .filter((file) => !found.has(file))
    .sort(cmp);
};

/** Classify the unmatched files whose name equals a DAT entry. `other` holds the unmatched paths that match no entry. */
export const checkUnmatched = (csvPaths: string[], dats: Map<string, string>, owned: Owned): { checked: Unmatched[]; other: string[] } => {
  const names = nameIndex(dats);
  const results = unmatchedFiles(csvPaths)
    .filter(isFile)
    .map((path) => ({ path, result: classify(path, names, owned) }));
  return {
    checked: results.flatMap(({ result }) => (result ? [result] : [])),
    other: results.filter(({ result }) => result === null).map(({ path }) => path),
  };
};

/** One id per file on disk: two paths with the same id are the same file (a link, or another spelling of the path). */
const fileId = (path: string): string => {
  const { dev, ino } = statSync(path);
  return `${dev}:${ino}`;
};

const isSymlink = (path: string): boolean => lstatSync(path).isSymbolicLink();

/** The content of the file is proven: a zip is read in full and checked against its own CRCs. */
const isSound = (path: string): boolean => zipEntries(path) === null || zipIsSound(path, MAX_CRC_BYTES);

/**
 * The last check before a spare copy is deleted, on the state of the disk at that moment:
 * both files exist, they are two different files, and the kept one still holds the game's ROMs.
 */
export const isSafeToDelete = (action: SpareAction): boolean => {
  if (!isFile(action.delete) || !isFile(action.keep) || isSymlink(action.keep)) return false;
  if (fileId(action.delete) === fileId(action.keep)) return false;
  const keepCrcs = fileCrcs(action.keep);
  return keepCrcs !== null && isSubset(action.datCrcs, keepCrcs) && isSound(action.keep);
};

/**
 * Which spare copies to delete: every other copy whose content is exactly the game's ROMs.
 *
 * The kept copy is a file in Games/<folder>/ that igir used for the game. When igir used a file
 * outside that folder, the kept copy is a file in the folder with the same content, a zip when
 * there is one, and a zip is kept only after its data is read and checked. When no copy sits
 * in the folder yet, nothing is deleted: sort files one first.
 *
 * Two paths to one file (a link, or another spelling on a case-insensitive disk) count as
 * one copy, so a file is never deleted as the spare copy of itself. A link is never the kept copy.
 */
export const planSpares = (checked: Unmatched[], games: string, folderOfDat: Map<string, string>): SpareAction[] =>
  checked.flatMap((u) => {
    const folder = folderOfDat.get(u.datName);
    if (u.kind !== "spare" || folder === undefined) return [];
    const folderDir = join(existsSync(games) ? realpathSync(games) : games, folder);
    const copies = u.copies.filter(isFile);
    const candidates = unique([...copies, u.path]).filter(isFile);
    const isFiled = (candidate: string): boolean => !isSymlink(candidate) && realpathSync(candidate).startsWith(folderDir + sep);
    const filed = candidates.filter(isFiled);
    const usedByIgir = filed.filter((candidate) => copies.includes(candidate));
    const pool = usedByIgir.length > 0 ? usedByIgir : filed;
    const keep = pool.find((candidate) => candidate.toLowerCase().endsWith(".zip")) ?? pool[0];
    if (keep === undefined) return [];
    const keepCrcs = fileCrcs(keep);
    if (keepCrcs === null || !isSubset(u.datCrcs, keepCrcs) || !isSound(keep)) return [];
    const keepId = fileId(keep);
    return candidates
      .filter((candidate) => candidate !== keep && fileId(candidate) !== keepId)
      .filter((candidate) => {
        const crcs = fileCrcs(candidate);
        return crcs !== null && sameSet(crcs, u.datCrcs);
      })
      .map((candidate) => ({ delete: candidate, keep, game: u.game, datName: u.datName, datCrcs: u.datCrcs }));
  });
