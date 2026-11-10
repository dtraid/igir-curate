// Unpack the DAT packs into <dats>/processed/<source>/<folder>/, one folder per platform.
//
// igir --dir-dat-mirror names each output folder in Games after the folder that
// holds the DAT. folders.tsv maps DAT names to No-Intro's official abbreviations
// (SNES, SMD, GBA, ...). All variants of a platform share one folder. A DAT with
// no entry keeps its full name without " (Parent-Clone)".
//
// platforms.tsv lists the systems to unpack. When the same DAT exists in two
// files, the newest version wins.
//
// boards.tsv splits a DAT whose games carry a sourcefile attribute (the FBNeo
// arcade DAT) into one DAT per board. Each derived DAT gets its own folder.
//
// separate.tsv names clones that are different games from their parent. The
// processed DAT loses their cloneof, so igir treats each as its own game.
//
// Every command runs this before igir. It unpacks again only when a pack, a
// table or an exclude regex changed. Delete the processed folder to force it.
//
// DAT text is handled as latin1 strings: one character per byte, so an edit
// leaves every other byte of the file as it was.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config } from "./config.ts";
import { datHeader, readHead } from "./datfile.ts";
import { packDirs } from "./igir.ts";
import { cmp, groupBy, htmlEscape, htmlUnescape, jsRegex, readTable, unique, UserError } from "./util.ts";
import { type ZipEntry, zipEntries, zipRead } from "./zip.ts";

const PARENT_CLONE = " (Parent-Clone)";
const LAST_GROUP_RE = /^(.+) (\([^()]*\))$/;
const GAME_RE = /[ \t]*<game\b([^>]*)>.*?<\/game>[ \t]*\r?\n?/gs;
const GAME_TAG_RE = /<game\b([^>]*)>/g;
const CLONEOF_RE = /[ \t\r\n\f\v]+cloneof="[^"]*"/;
const ATTR_RE = /(\w+)="([^"]*)"/g;
const HEADER_NAME_RE = /<name>.*?<\/name>/;
const HEADER_DESCRIPTION_RE = /<description>.*?<\/description>/;
const SOURCEFILE = 'sourcefile="';
const STAMP_NAME = ".stamp.json";
const STAMP_VERSION = 5;

export const SKIP_EXCLUDED = "excluded by regex";
export const SKIP_PLATFORM = "not in platforms.tsv";
export const SKIP_OLDER = "older copy";

/** The input is not safe. Nothing was written. */
export class PrepareError extends UserError {}

export type Entry = {
  pack: string;
  /** A zip, or a plain .dat file when member is null. */
  file: string;
  member: ZipEntry | null;
  datName: string;
  version: string;
  folder: string;
  mapped: boolean;
  skip: string;
  mtime: number;
  /** The games carry a sourcefile attribute (FBNeo). */
  splittable: boolean;
  /** A changed or derived DAT, written from memory (latin1 text). */
  content: string | null;
  derivedName: string;
  note: string;
};

export type Platform = { source: string; name: string; code: string };
/** driver: a glob on the sourcefile attribute, for example neogeo/d_neogeo.cpp or capcom/*. */
export type Board = { driver: string; datName: string };
/** datName: without " (Parent-Clone)". game: the clone to detach from its parent. */
export type Separate = { datName: string; game: string };

const utf8 = (latin1: string): string => Buffer.from(latin1, "latin1").toString("utf8");
const latin1 = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

export const fileName = (entry: Entry): string => entry.derivedName || basename(entry.member ? entry.member.name : entry.file);

/** Where the DAT goes, relative to the processed root. */
export const outputPath = (entry: Entry): string => join(entry.pack, entry.folder, fileName(entry));

export const stripParentClone = (datName: string): string => (datName.endsWith(PARENT_CLONE) ? datName.slice(0, -PARENT_CLONE.length) : datName);

/** Folder names must not hold path separators or start or end with a space or dot. */
export const sanitize = (folder: string): string => {
  const clean = folder.replace(/[\\/]/g, "_").replace(/^[ .]+|[ .]+$/g, "");
  if (clean === "") throw new PrepareError(`folder name is empty after sanitizing: '${folder}'`);
  return clean;
};

/** Read `DAT name<TAB>folder` lines. */
export const loadFolders = (path: string): Map<string, string> => {
  const folders = new Map<string, string>();
  for (const { line, cells } of readTable(path, 2)) {
    const [name = "", folder = ""] = cells;
    if (folders.has(name)) throw new PrepareError(`${path}:${line}: duplicate entry for '${name}'`);
    folders.set(name, folder);
  }
  return folders;
};

/** Read `source<TAB>DAT name[<TAB>code]` lines. */
export const loadPlatforms = (path: string): Platform[] => readTable(path, 2).map(({ cells }) => ({ source: cells[0] ?? "", name: cells[1] ?? "", code: cells[2] ?? "" }));

/** Read `driver glob<TAB>DAT name` lines. The first matching row wins, `*` matches every driver. */
export const loadBoards = (path: string): Board[] => readTable(path, 2).map(({ cells }) => ({ driver: cells[0] ?? "", datName: cells[1] ?? "" }));

/** Read `DAT name<TAB>game name` lines: clones that become their own game. */
export const loadSeparate = (path: string): Separate[] => readTable(path, 2).map(({ cells }) => ({ datName: stripParentClone(cells[0] ?? ""), game: cells[1] ?? "" }));

/** A shell glob (`*`, `?`, `[abc]`) as an anchored, case-sensitive regex. `*` also matches `/`. */
export const globRegex = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/[\\^$.|+(){}]/g, "\\$&").replace(/\*/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]").replace(/\[!/g, "[^")}$`);

export const boardFor = (driver: string, boards: Board[]): Board | null => boards.find((board) => globRegex(board.driver).test(driver)) ?? null;

/** {source: DAT names} of the platforms table. */
export const platformNames = (platforms: Platform[]): Map<string, Set<string>> =>
  new Map([...groupBy(platforms, (platform) => platform.source)].map(([source, group]) => [source, new Set(group.map((platform) => platform.name))]));

/** The folder from the table, or null. Trailing (...) groups are dropped until an entry matches. */
export const folderFor = (datName: string, folders: Map<string, string>): string | null => {
  let name = stripParentClone(datName);
  while (!folders.has(name)) {
    const match = LAST_GROUP_RE.exec(name);
    if (!match) return null;
    name = match[1] ?? "";
  }
  return folders.get(name) ?? null;
};

/** The folder from the table (mapped), or the full DAT name (not mapped). */
export const folderName = (datName: string, folders: Map<string, string>): { folder: string; mapped: boolean } => {
  const folder = folderFor(datName, folders);
  return folder === null ? { folder: sanitize(stripParentClone(datName)), mapped: false } : { folder: sanitize(folder), mapped: true };
};

/** The DAT zips and plain .dat files of a pack folder. A missing folder has none. */
export const packFiles = (datDir: string): string[] => {
  if (!existsSync(datDir)) return [];
  const names = readdirSync(datDir).sort(cmp);
  const withExtension = (extension: string): string[] => names.filter((name) => name.endsWith(extension)).map((name) => join(datDir, name));
  return [...withExtension(".zip"), ...withExtension(".dat")];
};

const isDatMember = (name: string): boolean => /\.(dat|xml)$/i.test(name);

/** One Entry per DAT in the zips and .dat files of `datDir`. `wanted` is null for 'every DAT'. */
export const scanPack = (pack: string, datDir: string, folders: Map<string, string>, exclude: RegExp | null, wanted: ReadonlySet<string> | null): Entry[] => {
  const toEntry = (file: string, member: ZipEntry | null, head: Buffer): Entry[] => {
    const header = datHeader(head);
    if (header === null) return [];
    const skip = exclude?.test(header.name) ? SKIP_EXCLUDED : wanted !== null && !wanted.has(stripParentClone(header.name)) ? SKIP_PLATFORM : "";
    return [
      {
        pack,
        file,
        member,
        datName: header.name,
        version: header.version,
        ...folderName(header.name, folders),
        skip,
        mtime: statSync(file).mtimeMs,
        splittable: head.includes(SOURCEFILE),
        content: null,
        derivedName: "",
        note: "",
      },
    ];
  };
  return packFiles(datDir).flatMap((file) => {
    if (file.toLowerCase().endsWith(".dat")) return toEntry(file, null, readHead(file));
    const members = zipEntries(file);
    if (members === null) throw new PrepareError(`${file} is not a zip file`);
    return members.filter((member) => !member.isDir && isDatMember(member.name)).flatMap((member) => toEntry(file, member, zipRead(file, member).subarray(0, 8192)));
  });
};

const isNewer = (a: Entry, b: Entry): boolean => a.version > b.version || (a.version === b.version && a.mtime > b.mtime);

/** When one DAT name appears in several files, keep the newest version only (newest file on a tie). */
export const dropOlderCopies = (entries: Entry[]): Entry[] => {
  const newest = new Map<string, Entry>();
  const key = (entry: Entry): string => `${entry.pack}\u0000${entry.datName}`;
  for (const entry of entries) {
    const best = newest.get(key(entry));
    if (!entry.skip && (best === undefined || isNewer(entry, best))) newest.set(key(entry), entry);
  }
  return entries.map((entry) => (entry.skip || newest.get(key(entry)) === entry ? entry : { ...entry, skip: SKIP_OLDER }));
};

/** The DAT of an entry as latin1 text. */
export const readDat = (entry: Entry): string => (entry.member ? zipRead(entry.file, entry.member) : readFileSync(entry.file)).toString("latin1");

const attributes = (source: string, decode: (value: string) => string): Record<string, string> =>
  Object.fromEntries([...source.matchAll(ATTR_RE)].map((match) => [match[1] ?? "", decode(match[2] ?? "")]));

/** One derived Entry per board that has sets in `text`, in table order, and the number of sets no row matched. */
export const splitByBoard = (entry: Entry, text: string, boards: Board[], folders: Map<string, string>): { derived: Entry[]; dropped: number } => {
  const games = [...text.matchAll(GAME_RE)];
  const first = games[0];
  const last = games[games.length - 1];
  if (first === undefined || last === undefined) throw new PrepareError(`${entry.datName}: no <game> entries to split`);
  const head = text.slice(0, first.index);
  const tail = text.slice(last.index + last[0].length);
  const placed = games.map((game) => ({ text: game[0], board: boardFor(attributes(game[1] ?? "", utf8).sourcefile ?? "", boards) }));
  const sets = groupBy(
    placed.filter(({ board }) => board !== null),
    ({ board }) => board?.datName ?? "",
  );
  const derived = unique(boards.map((board) => board.datName))
    .filter((datName) => sets.has(datName))
    .map((datName) => {
      const group = sets.get(datName) ?? [];
      const nameXml = latin1(htmlEscape(datName));
      const newHead = head.replace(HEADER_NAME_RE, () => `<name>${nameXml}</name>`).replace(HEADER_DESCRIPTION_RE, () => `<description>${nameXml}</description>`);
      return {
        ...entry,
        datName,
        ...folderName(datName, folders),
        splittable: false,
        content: newHead + group.map((game) => game.text).join("") + tail,
        derivedName: `${sanitize(datName)}.dat`,
        note: `${group.length} sets from ${stripParentClone(entry.datName)}`,
      };
    });
  return { derived, dropped: placed.filter(({ board }) => board === null).length };
};

/** Remove the cloneof attribute of the named games. `parents` holds the named games that have no cloneof. */
export const detachClones = (text: string, games: ReadonlySet<string>): { text: string; detached: Set<string>; parents: Set<string> } => {
  const detached = new Set<string>();
  const parents = new Set<string>();
  const fixed = text.replace(GAME_TAG_RE, (tag: string, attrText: string) => {
    const attrs = attributes(attrText, (value) => htmlUnescape(utf8(value)));
    const name = attrs.name ?? "";
    if (!games.has(name)) return tag;
    if (!("cloneof" in attrs)) {
      parents.add(name);
      return tag;
    }
    detached.add(name);
    return tag.replace(CLONEOF_RE, "");
  });
  return { text: fixed, detached, parents };
};

/** Detach the listed clones in the DATs in use. */
export const separateEntries = (entries: Entry[], separate: Separate[]): { entries: Entry[]; warnings: string[] } => {
  const wanted = new Map([...groupBy(separate, (row) => row.datName)].map(([datName, rows]) => [datName, new Set(rows.map((row) => row.game))]));
  const seen = new Set<string>();
  const warnings: string[] = [];
  const result = entries.map((entry) => {
    const games = wanted.get(stripParentClone(entry.datName));
    if (entry.skip || games === undefined) return entry;
    seen.add(stripParentClone(entry.datName));
    const { text, detached, parents } = detachClones(entry.content ?? readDat(entry), games);
    const unknown = [...games].filter((game) => !detached.has(game) && !parents.has(game)).sort(cmp);
    warnings.push(...unknown.map((game) => `separate.tsv: '${game}' is not in '${entry.datName}'. Check the spelling against the DAT.`));
    warnings.push(...[...parents].sort(cmp).map((game) => `separate.tsv: '${game}' in '${entry.datName}' has no cloneof. It is already its own game.`));
    if (detached.size === 0) return entry;
    const note = `${detached.size} clone(s) made separate games`;
    return { ...entry, content: text, note: entry.note ? `${entry.note}, ${note}` : note };
  });
  const unused = [...wanted.keys()].filter((datName) => !seen.has(datName)).sort(cmp);
  return { entries: result, warnings: [...warnings, ...unused.map((datName) => `separate.tsv: '${datName}' is not a DAT in use. Check the name against platforms.tsv.`)] };
};

/** Replace every splittable DAT in use by its per-board DATs. */
export const splitEntries = (entries: Entry[], boards: Board[], folders: Map<string, string>): { entries: Entry[]; warnings: string[] } => {
  const warnings: string[] = [];
  const result = entries.flatMap((entry) => {
    if (entry.skip || !entry.splittable) return [entry];
    const { derived, dropped } = splitByBoard(entry, readDat(entry), boards, folders);
    if (dropped > 0) warnings.push(`${dropped} sets of '${entry.datName}' match no driver in boards.tsv and are not unpacked.`);
    return derived;
  });
  return { entries: dropOlderCopies(result), warnings };
};

/** Listed systems with no DAT in the packs, per source. */
export const missingPlatforms = (entries: Entry[], wanted: Map<string, Set<string>>): Map<string, string[]> => {
  const found = new Map([...groupBy(entries, (entry) => entry.pack)].map(([pack, group]) => [pack, new Set(group.map((entry) => stripParentClone(entry.datName)))]));
  const missing = [...wanted].map(([pack, names]) => [pack, [...names].filter((name) => !found.get(pack)?.has(name)).sort(cmp)] as const);
  return new Map(missing.filter(([, names]) => names.length > 0));
};

type Stamp = { version: number; packs: Record<string, [string, number, number][]>; tables: Record<string, string>; excludes: Record<string, string>; summary?: string };

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** What the processed folder was built from. */
export const stampFor = (packs: Map<string, string>, tables: string[], excludes: Record<string, string>): Stamp => ({
  version: STAMP_VERSION,
  packs: Object.fromEntries([...packs].map(([pack, datDir]) => [pack, packFiles(datDir).map((file) => [basename(file), statSync(file).size, statSync(file).mtimeMs] as [string, number, number])])),
  tables: Object.fromEntries(tables.map((path) => [path, sha256(path)])),
  excludes,
});

export const readStamp = (out: string): Stamp | null => {
  try {
    return JSON.parse(readFileSync(join(out, STAMP_NAME), "utf8")) as Stamp;
  } catch {
    return null;
  }
};

export const isUpToDate = (out: string, stamp: Stamp): boolean => {
  const stored = readStamp(out);
  if (stored === null) return false;
  const { summary: _summary, ...built } = stored;
  return Object.keys(stamp.packs).every((pack) => existsSync(join(out, pack))) && JSON.stringify(built) === JSON.stringify(stamp);
};

/** Unpack into `<out>.tmp`, then swap it in. A failed run leaves the old folder in place. */
export const writeProcessed = (entries: Entry[], out: string, packs: string[]): void => {
  const tmp = `${out}.tmp`;
  const old = `${out}.old`;
  [tmp, old].forEach((stale) => rmSync(stale, { recursive: true, force: true }));
  packs.forEach((pack) => mkdirSync(join(tmp, pack), { recursive: true }));
  for (const entry of entries) {
    const dest = join(tmp, outputPath(entry));
    mkdirSync(dirname(dest), { recursive: true });
    if (entry.content !== null) writeFileSync(dest, Buffer.from(entry.content, "latin1"));
    else if (entry.member) writeFileSync(dest, zipRead(entry.file, entry.member));
    else copyFileSync(entry.file, dest);
  }
  if (existsSync(out)) renameSync(out, old);
  renameSync(tmp, out);
  rmSync(old, { recursive: true, force: true });
};

/** "No-Intro 25, Redump 4" */
export const summary = (entries: Entry[]): string =>
  [...groupBy(entries, (entry) => entry.pack)].map(([pack, group]) => `${pack} ${group.length}`).join(", ");

const byPackFolderName = (a: Entry, b: Entry): number => cmp(a.pack, b.pack) || cmp(a.folder.toLowerCase(), b.folder.toLowerCase()) || cmp(a.datName, b.datName);

/** The table that `folders` prints: one line per DAT in use, then counts, missing systems and warnings. */
export const tableLines = (entries: Entry[], missing: Map<string, string[]>, warnings: string[]): string[] => {
  const kept = entries.filter((entry) => !entry.skip);
  return [
    ...[...kept]
      .sort(byPackFolderName)
      .map((entry) => `${entry.pack.padEnd(9)} ${entry.folder.padEnd(12)} ${entry.mapped ? " " : "*"} ${entry.datName}  [${entry.version}]${entry.note ? `  (${entry.note})` : ""}`),
    `\n${kept.length} DATs in use, ${kept.filter((entry) => !entry.mapped).length} without an entry in folders.tsv (*): they keep their full name.`,
    ...[SKIP_PLATFORM, SKIP_EXCLUDED, SKIP_OLDER].flatMap((reason) => {
      const n = entries.filter((entry) => entry.skip === reason).length;
      return n > 0 ? [`${n} DATs skipped: ${reason}.`] : [];
    }),
    ...[...missing].flatMap(([pack, names]) => names.map((name) => `missing: no ${pack} DAT for '${name}'. Run update-dats or add the file to the ${pack} folder of dats.`)),
    ...warnings.map((warning) => `warning: ${warning}`),
  ];
};

export type Scan = { entries: Entry[]; missing: Map<string, string[]>; warnings: string[] };

/** Read the packs and tables and decide what to unpack. Writes nothing. */
export const scanAll = (config: Config): Scan => {
  const folders = loadFolders(config.tables.folders);
  const wanted = platformNames(loadPlatforms(config.tables.platforms));
  const excludeOf = new Map(config.passes.filter((pass) => pass.datNameExclude).map((pass) => [pass.source, jsRegex(pass.datNameExclude)]));
  const scanned = [...packDirs(config)].flatMap(([pack, datDir]) => scanPack(pack, datDir, folders, excludeOf.get(pack) ?? null, wanted.get(pack) ?? new Set()));
  const newest = dropOlderCopies(scanned);
  const missing = missingPlatforms(newest, wanted);
  const split = splitEntries(newest, loadBoards(config.tables.boards), folders);
  const separated = separateEntries(split.entries, loadSeparate(config.tables.separate));
  return { entries: separated.entries, missing, warnings: [...split.warnings, ...separated.warnings] };
};

const stampOf = (config: Config): Stamp =>
  stampFor(packDirs(config), Object.values(config.tables), Object.fromEntries(config.passes.map((pass) => [pass.source, pass.datNameExclude])));

/** Unpack the DATs when a pack, a table or an exclude regex changed. Returns the lines to print. */
export const prepareDats = (config: Config, force = false): string[] => {
  const out = config.processed;
  const stamp = stampOf(config);
  if (!force && isUpToDate(out, stamp)) return [`dats: up to date in ${out} (${readStamp(out)?.summary ?? ""})`];
  const { entries, missing, warnings } = scanAll(config);
  const kept = entries.filter((entry) => !entry.skip);
  mkdirSync(dirname(out), { recursive: true });
  writeProcessed(kept, out, [...packDirs(config).keys()]);
  writeFileSync(join(out, STAMP_NAME), JSON.stringify({ ...stamp, summary: summary(kept) }, null, 1), "utf8");
  const unmapped = kept.filter((entry) => !entry.mapped).length;
  return [
    `dats: unpacked ${summary(kept)} DATs into ${out}`,
    ...(unmapped > 0 ? [`dats: ${unmapped} DAT(s) have no entry in ${config.tables.folders} and keep their full name. Run folders to list them.`] : []),
    ...[...missing].flatMap(([pack, names]) => names.map((name) => `dats: missing ${pack} DAT for '${name}'. Run update-dats or add the file to ${join(config.dats, pack)}.`)),
    ...warnings.map((warning) => `dats: ${warning}`),
  ];
};
