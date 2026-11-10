// One pass over Games after sorting: dedupe, suggestions and the unmatched-file check.
//
// 1. `igir report` once per pass, saved to the reports folder. This lists every
//    owned game and every unmatched file.
// 2. Dedupe. For each DAT, one `igir report --single` over the whole DAT names the
//    preferred version of every parent/clone group. When you own two or more
//    versions of a game and the preferred one is among them, the others are extras.
//    When the preferred one is not owned, a second igir run limited to the owned
//    versions decides. Extras move to <games>/<duplicates>/<folder>/.
// 3. Suggestions. Every owned game whose group prefers a version you do not own,
//    with the rule that decides (see suggest.ts).
// 4. Unmatched files named like a DAT entry: bad dump, or spare copy. A spare copy
//    whose content already sits in the platform folder is deleted (see spares.ts).
//
// A dry run prints the dedupe and spare plans and changes nothing.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { indexDats, type IndexedDat } from "./datfile.ts";
import { type Context, DedupeError, destination, fullReports, ownedDirs, plan, uniquePath, winnersFor } from "./dedupe.ts";
import { anyRereleaseRegex, preferencesFor } from "./rules.ts";
import { checkUnmatched, isSafeToDelete, planSpares, type SpareAction, type Unmatched, verdict } from "./spares.ts";
import { isTie, parseGroups, planSuggestions, singleReport, type Suggestion, suggestionLines, suggestionsWithoutGroups, unmatchedLines } from "./suggest.ts";
import { cmp, formatCsv, groupBy, timestamp } from "./util.ts";

export type CurateOptions = {
  /** Print the dedupe and spare plans, move and delete nothing. */
  dryRun: boolean;
  skipDedupe: boolean;
  skipSuggest: boolean;
  /** Also list versions that tie with the owned one on every rule. */
  ties: boolean;
  /** Only DATs whose name matches this JavaScript regex. */
  datRegex: string | null;
};

/**
 * Extras decided by the whole-DAT winners. `needsOwnedRun` is true when a group
 * with two or more owned versions has a preferred version that is not owned.
 */
export const extrasFromWinners = (owned: Map<string, string[]>, groups: Map<string, string>, winners: Map<string, string>): { extras: string[]; needsOwnedRun: boolean } => {
  const groupWinner = new Map([...winners.keys()].map((winner) => [groups.get(winner) ?? winner, winner]));
  const crowded = [...groupBy(owned.keys(), (game) => groups.get(game) ?? game)].filter(([, members]) => members.length >= 2);
  const decided = crowded.filter(([group, members]) => members.includes(groupWinner.get(group) ?? ""));
  return {
    extras: decided.flatMap(([group, members]) => members.filter((member) => member !== groupWinner.get(group))).sort(cmp),
    needsOwnedRun: decided.length < crowded.length,
  };
};

/** Move a file. Falls back to copy and delete when the destination is on another disk. */
const moveFile = (source: string, dest: string): void => {
  try {
    renameSync(source, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(source, dest, { recursive: true, errorOnExist: true, force: false });
    rmSync(source, { recursive: true });
  }
};

const removeIfEmpty = (dir: string, games: string): void => {
  if (dir !== games && existsSync(dir) && statSync(dir).isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir);
};

type DatPlan = { extras: string[]; winners: Map<string, string>; groups: Map<string, string>; hasCloneof: boolean };

const planDat = (ctx: Context, options: CurateOptions, datName: string, dat: IndexedDat, owned: Map<string, string[]>, prefs: string[], tmp: string, tag: string): DatPlan => {
  const { groups, hasCloneof } = parseGroups(dat.path);
  const ownedOnly = (): string[] => plan(owned, winnersFor(ctx, datName, owned, dat, prefs, tmp, tag));
  if (!hasCloneof) return { extras: !options.skipDedupe && owned.size > 1 ? ownedOnly() : [], winners: new Map(), groups, hasCloneof };
  const winners = singleReport(ctx, datName, dat, ownedDirs(owned), prefs, tmp, tag);
  const { extras, needsOwnedRun } = extrasFromWinners(owned, groups, winners);
  return { extras: needsOwnedRun && !options.skipDedupe ? ownedOnly() : extras, winners, groups, hasCloneof };
};

/** The curate step. Returns the exit code: 1 when a DAT was skipped because of an error. */
export const curate = (ctx: Context, options: CurateOptions): number => {
  const { config } = ctx;
  mkdirSync(config.reports, { recursive: true });
  const stamp = timestamp();
  const logPath = (kind: string): string => join(config.reports, `${kind}_${stamp}.csv`);
  const act = !options.dryRun && !options.skipDedupe;
  const datFilter = options.datRegex ? new RegExp(options.datRegex) : null;
  const dedupeRows: string[][] = [["DAT Name", "Game Name", "Action", "Source", "Destination"]];
  const suggestions: Suggestion[] = [];
  const labelsOf = new Map<string, Set<string>>();
  const counts = { errors: 0, moved: 0, plannedMoves: 0, deleted: 0, plannedDeletes: 0, alreadyBest: 0 };
  const tmp = mkdtempSync(join(tmpdir(), "igir-curate-"));
  let checked: Unmatched[] = [];
  let other: string[] = [];

  try {
    const { owned: ownedByDat, csvPaths } = fullReports(ctx, [config.games], config.reports, stamp);
    const index = indexDats(config);

    [...ownedByDat.keys()].sort(cmp).forEach((datName, n) => {
      if (datFilter && !datFilter.test(datName)) return;
      const owned = ownedByDat.get(datName) ?? new Map<string, string[]>();
      const dat = index.get(datName);
      if (dat === undefined) {
        counts.errors += 1;
        console.log(`   error: ${datName}: DAT not found in the processed folders`);
        return;
      }
      const { label, prefs } = preferencesFor(datName, dat.pass, config);
      const folder = dat.folder;
      labelsOf.set(folder, new Set([...(labelsOf.get(folder) ?? []), label]));
      if (prefs.length === 0) {
        console.log(`== ${folder}: ${datName}, ${owned.size} sets owned. The pass '${dat.pass.name}' has no preference rules.`);
        counts.alreadyBest += owned.size;
        return;
      }
      console.log(`== ${folder} (${label}): ${datName}, ${owned.size} games owned`);

      let datPlan: DatPlan;
      try {
        datPlan = planDat(ctx, options, datName, dat, owned, prefs, tmp, String(n));
      } catch (error) {
        if (!(error instanceof DedupeError)) throw error;
        counts.errors += 1;
        console.log(`   error: ${error.message}`);
        return;
      }
      const extras = options.skipDedupe ? [] : datPlan.extras;

      [...owned.keys()]
        .sort(cmp)
        .filter((game) => !extras.includes(game))
        .forEach((game) => dedupeRows.push([datName, game, "keep", (owned.get(game) ?? []).join("|"), ""]));
      for (const game of extras) {
        const emptied = new Set<string>();
        for (const source of owned.get(game) ?? []) {
          if (!existsSync(source)) {
            // One file can hold two games. An earlier move of this run took it.
            console.log(`   skipped  ${game}\n         ${source} is no longer there`);
            dedupeRows.push([datName, game, "skipped", source, ""]);
            continue;
          }
          const planned = destination(source, config.games, config.duplicates, folder);
          const dest = act ? uniquePath(planned) : planned;
          if (act) {
            mkdirSync(dirname(dest), { recursive: true });
            moveFile(source, dest);
            emptied.add(dirname(source));
            counts.moved += 1;
          } else counts.plannedMoves += 1;
          console.log(`   ${act ? "moved" : "would move"}  ${game}\n         ${source}\n      -> ${dest}`);
          dedupeRows.push([datName, game, act ? "moved" : "planned", source, dest]);
        }
        emptied.forEach((dir) => removeIfEmpty(dir, config.games));
      }
      const remaining = new Map([...owned].filter(([game]) => !extras.includes(game)));
      ownedByDat.set(datName, remaining);

      if (options.skipSuggest) return;
      try {
        const rerelease = anyRereleaseRegex(config.rules);
        if (!datPlan.hasCloneof && rerelease && [...datPlan.groups.keys()].some((game) => rerelease.test(game))) {
          console.log(`   note: ${datName} has no parent/clone info, so rules 1 and 2 are not applied to it`);
        }
        const found = datPlan.hasCloneof
          ? planSuggestions(datName, folder, remaining, datPlan.groups, datPlan.winners, prefs)
          : suggestionsWithoutGroups(ctx, datName, dat, remaining, prefs, tmp, String(n));
        counts.alreadyBest += remaining.size - found.length;
        suggestions.push(...found);
      } catch (error) {
        if (!(error instanceof DedupeError)) throw error;
        counts.errors += 1;
        console.log(`   error: ${error.message}`);
      }
    });

    const unmatched = checkUnmatched(csvPaths, new Map([...index].map(([name, dat]) => [name, dat.path])), ownedByDat);
    const planned: SpareAction[] = options.skipDedupe ? [] : planSpares(unmatched.checked, config.games, new Map([...index].map(([name, dat]) => [name, dat.folder])));
    const actions = planned.filter((action) => !datFilter || datFilter.test(action.datName));
    if (actions.length > 0) console.log(`== spare copies: ${actions.length} file(s) whose content already sits in the platform folder`);
    const deletedPaths = new Set<string>();
    for (const action of actions) {
      // The plan is checked again on the disk as it is now: an earlier deletion can change it.
      if (act && !isSafeToDelete(action)) {
        console.log(`   not deleted ${action.delete}\n         the copy to keep is not proven: ${action.keep}`);
        dedupeRows.push([action.datName, action.game, "not deleted", action.delete, action.keep]);
        continue;
      }
      console.log(`   ${act ? "deleted" : "would delete"} ${action.delete}\n         same ROM as ${action.keep}`);
      if (act) {
        rmSync(action.delete);
        deletedPaths.add(action.delete);
        counts.deleted += 1;
      } else counts.plannedDeletes += 1;
      dedupeRows.push([action.datName, action.game, act ? "deleted" : "planned delete", action.delete, action.keep]);
    }
    checked = unmatched.checked.filter((u) => !deletedPaths.has(u.path));
    other = unmatched.other;
  } finally {
    writeFileSync(logPath("dedupe"), formatCsv(dedupeRows), "utf8");
    rmSync(tmp, { recursive: true, force: true });
  }

  if (!options.skipSuggest) {
    suggestionLines(suggestions, labelsOf, options.ties).forEach((line) => console.log(line));
    const rows = suggestions.map((s) => [s.folder, s.datName, s.ownedGame, s.ownedFiles.join("|"), s.betterGame, String(s.betterOwned), s.reason]);
    writeFileSync(logPath("suggest"), formatCsv([["Folder", "DAT Name", "Owned Game", "Owned Files", "Better Game", "Better Owned", "Reason"], ...rows]), "utf8");
  }
  unmatchedLines(checked, other).forEach((line) => console.log(line));
  const unmatchedRows = checked.map((u) => [u.path, u.datName, u.game, verdict(u), [...u.fileCrcs].sort(cmp).join(" "), [...u.datCrcs].sort(cmp).join(" ")]);
  writeFileSync(logPath("unmatched"), formatCsv([["File", "DAT Name", "Game Name", "Verdict", "File CRCs", "DAT CRCs"], ...unmatchedRows]), "utf8");

  console.log("");
  if (options.skipDedupe) console.log("dedupe: skipped");
  else if (act) console.log(`dedupe: moved ${counts.moved} file(s) to ${config.duplicates}, deleted ${counts.deleted} spare copy(ies)`);
  else console.log(`dedupe dry run: ${counts.plannedMoves} file(s) would move to ${config.duplicates}, ${counts.plannedDeletes} spare copy(ies) would be deleted`);
  if (!options.skipSuggest) {
    const suggested = suggestions.filter((s) => !s.betterOwned && !isTie(s)).length;
    console.log(`suggestions: ${suggested} better version(s) you do not own. ${counts.alreadyBest} owned game(s) are already the preferred version.`);
  }
  console.log(`logs: ${logPath("dedupe")}${options.skipSuggest ? "" : `, ${logPath("suggest")}`}, ${logPath("unmatched")}`);
  if (counts.errors > 0) {
    console.log(`${counts.errors} DAT(s) skipped because of errors (see above)`);
    return 1;
  }
  return 0;
};
