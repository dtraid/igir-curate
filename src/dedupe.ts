// Keep one version per game among the versions you own.
//
// 1. `igir report` (no 1G1R) lists the games you own and their files.
// 2. `igir report --single`, filtered to those games and run with the preferences of
//    the DAT, names the winner of each parent/clone group.
// 3. Every owned game that is not a winner is an extra. Its files move to
//    <duplicates>/<folder>/, where <folder> is the Games folder of the DAT.

import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join, parse, relative } from "node:path";
import type { Config } from "./config.ts";
import type { IndexedDat } from "./datfile.ts";
import { datReportArgs, hasDats, reportArgs, type Runner } from "./igir.ts";
import type { Owned } from "./spares.ts";
import { cmp, jsEscape, readCsv, unique, UserError } from "./util.ts";

/** What every step that calls igir needs. */
export type Context = { config: Config; run: Runner };

/** The plan for one DAT is not safe. Nothing is moved for that DAT. */
export class DedupeError extends UserError {}

const REPORT_COLUMNS = ["DAT Name", "Game Name", "Status", "ROM Files"];

/** One anchored, escaped regex per line, for igir --filter-regex <file>. */
export const ownedPatterns = (gameNames: string[]): string => gameNames.map((name) => `^${jsEscape(name)}$\n`).join("");

/** {DAT name: {game name: [file paths]}} for the FOUND rows of an igir report. */
export const parseReport = (csvPath: string): Owned => {
  const result: Owned = new Map();
  for (const row of readCsv(csvPath, REPORT_COLUMNS)) {
    if (row.Status !== "FOUND") continue;
    const games = result.get(row["DAT Name"] ?? "") ?? new Map<string, string[]>();
    games.set(row["Game Name"] ?? "", unique((row["ROM Files"] ?? "").split("|").filter(Boolean)));
    result.set(row["DAT Name"] ?? "", games);
  }
  return result;
};

/** The owned game names to set aside. Throws DedupeError when the input is not safe. */
export const plan = (owned: Map<string, string[]>, winners: ReadonlySet<string>): string[] => {
  if (winners.size === 0) throw new DedupeError("igir named no winner. Run sort first, then dedupe again.");
  const unknown = [...winners].filter((winner) => !owned.has(winner)).sort(cmp);
  if (unknown.length > 0) throw new DedupeError(`winner is not an owned game: ${JSON.stringify(unknown)}`);
  return [...owned.keys()].filter((name) => !winners.has(name)).sort(cmp);
};

/** Where a file goes. Keeps the subfolder of a multi-file game. */
export const destination = (path: string, games: string, duplicates: string, folder: string): string => {
  const inFolder = relative(join(games, folder), path);
  const kept = inFolder === "" || inFolder.startsWith("..") ? basename(path) : inFolder;
  return join(duplicates, folder, kept);
};

/** Append (1), (2), ... when the destination exists. */
export const uniquePath = (path: string): string => {
  if (!existsSync(path)) return path;
  const { dir, name, ext } = parse(path);
  for (let n = 1; n < 1000; n++) {
    const candidate = join(dir, `${name} (${n})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new DedupeError(`no free name for ${path}`);
};

/** The folders that hold the files of the owned games, sorted. */
export const ownedDirs = (owned: Map<string, string[]>): string[] => unique([...owned.values()].flat().map((path) => dirname(path))).sort(cmp);

/**
 * Run one igir report per pass into `<outDir>/report-<pass>_<stamp>.csv`.
 * Returns the owned games per DAT and the CSV paths. A pass without DATs is skipped.
 */
export const fullReports = (ctx: Context, dirs: string[], outDir: string, stamp: string): { owned: Owned; csvPaths: string[] } => {
  const owned: Owned = new Map();
  const csvPaths: string[] = [];
  for (const pass of ctx.config.passes) {
    if (!hasDats(ctx.config, pass)) continue;
    const csvPath = join(outDir, `report-${pass.name}_${stamp}.csv`);
    console.log(`igir report: ${pass.name} (all DATs, no 1G1R)`);
    ctx.run(reportArgs(ctx.config, pass, dirs, csvPath));
    csvPaths.push(csvPath);
    for (const [datName, games] of parseReport(csvPath)) owned.set(datName, new Map([...(owned.get(datName) ?? []), ...games]));
  }
  return { owned, csvPaths };
};

/** The 1G1R winners among the owned games of one DAT. */
export const winnersFor = (ctx: Context, datName: string, owned: Map<string, string[]>, dat: IndexedDat, prefs: string[], tmp: string, tag: string): Set<string> => {
  const ownedFile = join(tmp, `owned-${tag}.txt`);
  writeFileSync(ownedFile, ownedPatterns([...owned.keys()].sort(cmp)), "utf8");
  const csvPath = join(tmp, `1g1r-${tag}.csv`);
  ctx.run(datReportArgs(ctx.config, dat.pass, dat.path, ownedDirs(owned), ["--filter-regex", ownedFile, ...prefs], csvPath));
  return new Set(parseReport(csvPath).get(datName)?.keys() ?? []);
};
