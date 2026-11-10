// Suggest better versions of the games you own, per the 1G1R preferences.
//
// `igir report --single` with the preferences of the DAT, over the whole DAT, names
// the preferred version of every parent/clone group. Every owned game whose group
// prefers a version you do not own is a suggestion. The module then replays igir's
// preference tiers on the two names and reports the first tier that separates them
// as the reason (the rule numbers of README.md).
//
// No-Intro Parent/Clone DATs carry the groups (cloneof). A DAT without them (Redump)
// gets its groups from igir: the module prefers each owned game in turn and watches
// which winner it replaces. The re-release rules do not apply there.

import { join } from "node:path";
import { type IndexedDat, readGames } from "./datfile.ts";
import { type Context, DedupeError, ownedDirs } from "./dedupe.ts";
import { datReportArgs } from "./igir.ts";
import { type Unmatched, verdict } from "./spares.ts";
import { cmp, cmpLower, groupBy, jsEscape, readCsv } from "./util.ts";

// igir's name parsing, mirrored for the explanation (igir: models/dats/game.js
// and internationalization.js). Long region name -> [igir region code, language].
const REGIONS: Record<string, [string, string]> = {
  Argentina: ["ARG", "ES"], Australia: ["AUS", "EN"], Belgium: ["BEL", "FR"], Brazil: ["BRA", "PT"],
  Canada: ["CAN", "EN"], China: ["CHN", "ZH"], Denmark: ["DAN", "DA"], France: ["FRA", "FR"],
  Finland: ["FYN", "FI"], Germany: ["GER", "DE"], Greece: ["GRE", "EL"], "Hong Kong": ["HK", "ZH"],
  Netherlands: ["HOL", "NL"], Italy: ["ITA", "IT"], Japan: ["JPN", "JA"], Korea: ["KOR", "KO"],
  Mexico: ["MEX", "ES"], Norway: ["NOR", "NO"], "New Zealand": ["NZ", "EN"], Portugal: ["POR", "PT"],
  Russia: ["RUS", "RU"], Spain: ["SPA", "ES"], Sweden: ["SWE", "SV"], Taiwan: ["TAI", "ZH"],
  "United Kingdom": ["UK", "EN"], Unknown: ["UNK", "EN"], USA: ["USA", "EN"], Asia: ["ASI", "ZH"],
  Europe: ["EUR", "EN"], World: ["WORLD", "EN"],
};
const REGION_NAMES: Record<string, string> = Object.fromEntries(Object.entries(REGIONS).map(([long, [code]]) => [code, long]));
const REGION_LANGUAGE: Record<string, string> = Object.fromEntries(Object.values(REGIONS).map(([code, language]) => [code, language]));
const TWO_LETTER_LANGUAGES = /\(([a-zA-Z]{2}([,+-][a-zA-Z]{2})*)\)/;
const PAREN_GROUP = /\(([^()]*)\)/g;
const REVISION_NUMBER = /\((Rev|Version)\s*([0-9.]+)\)/i;
const REVISION_LETTER = /\(Rev\s*([A-Z])\)/i;
const TOSEC_VERSION = /\Wv([0-9]+\.[0-9]+)\W/i;
const RING_CODE = /\(RE?-?([0-9]*)\)/i;
const NOT_RETAIL = new RegExp(
  "\\((Alpha|Beta|Debug|Demo|Aftermarket|Homebrew|Pirate|Enhancement Chip|Bung|Hack)[a-z0-9. ]*\\)" +
    "|\\([^)]*(Proto|Sample|Kiosk|Taikenban|Trial)[a-z0-9. ]*\\)" +
    "|\\([a-z0-9. ]*Program\\)|(Check|Sample) Program" +
    "|\\[(b|cr|f|o|p|t|h)[^\\]]*\\]|\\[T[+-][^\\]]+\\]|\\[MIA\\]|\\[bf\\]|\\[!p\\]",
  "i",
);

export const RULES: Record<number, string> = {
  1: "Switch Online, Nintendo Classics or modern compilation dump of an English release",
  2: "Virtual Console or Classic Mini dump of an English release",
  3: "language",
  4: "region",
  5: "revision",
  6: "retail release before beta, demo or prototype",
  7: "same rank on every rule, a tie (igir keeps the parent entry, your copy is as good)",
};

export type Suggestion = {
  datName: string;
  folder: string;
  ownedGame: string;
  ownedFiles: string[];
  betterGame: string;
  betterOwned: boolean;
  reason: string;
};

/** igir region codes from the first "(USA, Europe)" style group. */
export const nameRegions = (name: string): string[] => {
  const groups = [...name.matchAll(PAREN_GROUP)].map((match) => (match[1] ?? "").split(",").map((part) => part.trim()));
  const regions = groups.find((parts) => parts.every((part) => part in REGIONS));
  return (regions ?? []).map((part) => REGIONS[part]?.[0] ?? "");
};

/** Upper-case language codes: the first "(En,Fr)" style group, else the languages of the regions. */
export const nameLanguages = (name: string): string[] => {
  const match = TWO_LETTER_LANGUAGES.exec(name);
  if (match) return (match[1] ?? "").split(/[,+-]/).map((code) => code.toUpperCase());
  return nameRegions(name).map((code) => REGION_LANGUAGE[code] ?? "");
};

/** igir's revision number: (Rev 1), (Rev A), v1.2, (RE). */
export const revision = (name: string): number => {
  const number = REVISION_NUMBER.exec(name);
  if (number) return Number.parseFloat(number[2] ?? "0");
  const letter = REVISION_LETTER.exec(name);
  if (letter) return (letter[1] ?? "A").toUpperCase().charCodeAt(0) - 64;
  const tosec = TOSEC_VERSION.exec(name);
  if (tosec) return Number.parseFloat(tosec[1] ?? "0");
  const ring = RING_CODE.exec(name);
  if (ring) return ring[1] === "" ? 1 : Number.parseFloat(ring[1] ?? "1");
  return 0;
};

export const isRetail = (name: string): boolean => !NOT_RETAIL.test(name);

/** The value of an igir option in a preference list, or null. */
export const prefValue = (prefs: string[], option: string): string | null => {
  const at = prefs.indexOf(option);
  return at >= 0 ? (prefs[at + 1] ?? null) : null;
};

/** "EN" -> "En", "EN,JA" -> "En,Ja". */
const title = (text: string): string => text.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_, before: string, letter: string) => before + letter.toUpperCase());

type Verdict = string | null;

const regexTier = (number: number, source: string | null, owned: string, better: string): Verdict => {
  if (source === null) return null;
  const regex = new RegExp(source.slice(1, -1));
  const ownedHit = regex.test(owned);
  const betterHit = regex.test(better);
  if (ownedHit === betterHit) return null;
  return betterHit ? `rule ${number}: ${RULES[number]}` : `unclear: rule ${number} favors the owned game`;
};

/** Walk a preference list: the first value that only one side has decides. A value both have ends the tier. */
const listTier = (preferred: string[], ownedValues: string[], betterValues: string[], better: (value: string) => string, unclear: string): Verdict => {
  for (const value of preferred) {
    const inOwned = ownedValues.includes(value);
    const inBetter = betterValues.includes(value);
    if (inOwned && inBetter) return null;
    if (inOwned || inBetter) return inBetter ? better(value) : unclear;
  }
  return null;
};

const languageTier = (prefs: string[], owned: string, better: string): Verdict => {
  const languages = prefValue(prefs, "--prefer-language");
  if (!languages) return null;
  const ownedLanguages = nameLanguages(owned);
  const loser = title(ownedLanguages.join(",")) || "none";
  return listTier(languages.split(","), ownedLanguages, nameLanguages(better), (language) => `rule 3: language: ${title(language)} before ${loser}`, "unclear: rule 3 favors the owned game");
};

const regionTier = (prefs: string[], owned: string, better: string): Verdict => {
  const regions = prefValue(prefs, "--prefer-region");
  if (!regions) return null;
  const ownedRegions = nameRegions(owned);
  const loser = ownedRegions.map((code) => REGION_NAMES[code]).join(", ") || "none";
  return listTier(regions.split(","), ownedRegions, nameRegions(better), (region) => `rule 4: region: ${REGION_NAMES[region] ?? region} before ${loser}`, "unclear: rule 4 favors the owned game");
};

const revisionTier = (prefs: string[], owned: string, better: string): Verdict => {
  const mode = prefValue(prefs, "--prefer-revision");
  if (mode !== "newer" && mode !== "older") return null;
  const ownedRevision = revision(owned);
  const betterRevision = revision(better);
  if (ownedRevision === betterRevision) return null;
  const newerWins = betterRevision > ownedRevision;
  return newerWins === (mode === "newer") ? `rule 5: revision: ${betterRevision} is ${mode} than ${ownedRevision}` : "unclear: rule 5 favors the owned game";
};

const retailTier = (prefs: string[], owned: string, better: string): Verdict => {
  if (!prefs.includes("--prefer-retail") || isRetail(owned) === isRetail(better)) return null;
  return isRetail(better) ? `rule 6: ${RULES[6]}` : "unclear: rule 6 favors the owned game";
};

/** Why igir prefers `better` over `owned`: the first preference tier that separates them. */
export const explain = (owned: string, better: string, prefs: string[]): string =>
  regexTier(1, prefValue(prefs, "--prefer-game-regex"), owned, better) ??
  regexTier(2, prefValue(prefs, "--prefer-rom-regex"), owned, better) ??
  languageTier(prefs, owned, better) ??
  regionTier(prefs, owned, better) ??
  revisionTier(prefs, owned, better) ??
  retailTier(prefs, owned, better) ??
  `rule 7: ${RULES[7]}`;

export type Groups = { groups: Map<string, string>; hasCloneof: boolean };

/** {game: parent} of a DAT, and whether the DAT has parent/clone info. A parent is its own parent. */
export const parseGroups = (datPath: string): Groups => {
  const games = readGames(datPath);
  return { groups: new Map(games.map((game) => [game.name, game.cloneof || game.name])), hasCloneof: games.some((game) => game.cloneof !== "") };
};

/** {DAT name: {game name: status}} for the FOUND and MISSING rows of an igir report. */
export const reportStatus = (csvPath: string): Map<string, Map<string, string>> => {
  const rows = readCsv(csvPath, ["DAT Name", "Game Name", "Status"]).filter((row) => row.Status === "FOUND" || row.Status === "MISSING");
  return new Map([...groupBy(rows, (row) => row["DAT Name"] ?? "")].map(([dat, group]) => [dat, new Map(group.map((row) => [row["Game Name"] ?? "", row.Status ?? ""]))]));
};

const REGEX_TIERS = ["--prefer-game-regex", "--prefer-rom-regex"];

/** The preferences minus the --prefer-game-regex and --prefer-rom-regex tiers. */
export const withoutRegexTiers = (prefs: string[]): string[] => prefs.filter((item, i) => !REGEX_TIERS.includes(item) && !REGEX_TIERS.includes(prefs[i - 1] ?? ""));

/** The preferences with one game as the only regex match. */
export const preferring = (prefs: string[], game: string): string[] => {
  const [first, ...rest] = withoutRegexTiers(prefs);
  return [...(first === undefined ? [] : [first]), "--prefer-game-regex", `/^${jsEscape(game)}$/`, ...rest];
};

/** The one winner that disappeared, or null when the sets differ by more than that. */
export const replacedWinner = (before: ReadonlySet<string>, after: ReadonlySet<string>): string | null => {
  const removed = [...before].filter((game) => !after.has(game));
  return removed.length === 1 ? (removed[0] ?? null) : null;
};

/** Owned games whose group prefers another version. `winners` maps each winner to FOUND or MISSING. */
export const planSuggestions = (datName: string, folder: string, owned: Map<string, string[]>, groups: Map<string, string>, winners: Map<string, string>, prefs: string[]): Suggestion[] => {
  const groupWinner = new Map([...winners.keys()].map((winner) => [groups.get(winner) ?? winner, winner]));
  return [...owned.keys()].sort(cmp).flatMap((game) => {
    const winner = groupWinner.get(groups.get(game) ?? game);
    if (winner === undefined || winner === game) return [];
    return [{ datName, folder, ownedGame: game, ownedFiles: owned.get(game) ?? [], betterGame: winner, betterOwned: winners.get(winner) === "FOUND", reason: explain(game, winner, prefs) }];
  });
};

/** {winner: FOUND or MISSING} from a 1G1R igir report over the whole DAT. */
export const singleReport = (ctx: Context, datName: string, dat: IndexedDat, inputDirs: string[], prefs: string[], tmp: string, tag: string): Map<string, string> => {
  const csvPath = join(tmp, `single-${tag}.csv`);
  ctx.run(datReportArgs(ctx.config, dat.pass, dat.path, inputDirs, prefs, csvPath));
  return reportStatus(csvPath).get(datName) ?? new Map();
};

/** Ask igir for the group of each owned non-winner: prefer it, see which winner it replaces. */
export const suggestionsWithoutGroups = (ctx: Context, datName: string, dat: IndexedDat, owned: Map<string, string[]>, prefs: string[], tmp: string, tag: string): Suggestion[] => {
  const inputDirs = ownedDirs(owned);
  const basePrefs = withoutRegexTiers(prefs);
  const baseline = singleReport(ctx, datName, dat, inputDirs, basePrefs, tmp, `${tag}-base`);
  return [...owned.keys()].sort(cmp).flatMap((game, i) => {
    if (baseline.has(game)) return [];
    const after = singleReport(ctx, datName, dat, inputDirs, preferring(prefs, game), tmp, `${tag}-${i}`);
    const winner = replacedWinner(new Set(baseline.keys()), new Set(after.keys()));
    if (winner === null) throw new DedupeError(`igir did not name the group of '${game}'`);
    return [{ datName, folder: dat.folder, ownedGame: game, ownedFiles: owned.get(game) ?? [], betterGame: winner, betterOwned: baseline.get(winner) === "FOUND", reason: explain(game, winner, basePrefs) }];
  });
};

/** No rule separates the two versions. igir keeps the parent entry. */
export const isTie = (s: Suggestion): boolean => s.reason.startsWith("rule 7");

const MAX_OTHER = 30;

/** The text for the unmatched files, one line per array item. */
export const unmatchedLines = (checked: Unmatched[], other: string[]): string[] => [
  "",
  ...(checked.length > 0
    ? [
        "Unmatched files named like a DAT entry:",
        ...checked.map((u) => `   file     ${u.path}\n   entry    ${u.game}  [${u.datName}]\n   verdict  ${verdict(u)}`),
        ...(checked.some((u) => u.kind === "spare") ? ["   dedupe --apply deletes a spare copy when the same ROM sits in its platform folder."] : []),
      ]
    : ["No unmatched file is named like a DAT entry."]),
  ...(other.length > 0
    ? [
        `${other.length} other unmatched file(s) match no DAT entry by name either:`,
        ...other.slice(0, MAX_OTHER).map((path) => `   ${path}`),
        ...(other.length > MAX_OTHER ? [`   ... and ${other.length - MAX_OTHER} more. The report CSVs list them as UNUSED.`] : []),
      ]
    : []),
];

/** The suggestions you can act on, grouped by Games folder. Ties are hidden unless showTies is set. */
export const suggestionLines = (suggestions: Suggestion[], labelsOf: Map<string, Set<string>>, showTies = false): string[] => {
  const actionable = suggestions.filter((s) => !s.betterOwned);
  const shown = actionable.filter((s) => showTies || !isTie(s));
  const hiddenTies = actionable.length - shown.length;
  const byFolder = groupBy(shown, (s) => s.folder);
  return [
    "",
    "Better versions you do not own, by platform. The rule numbers are the rows of the preferences table in README.md.",
    ...(showTies ? ["A 'tie' line is a version that ranks the same as yours on every rule: nothing to do."] : []),
    ...[...byFolder.keys()].sort(cmpLower).flatMap((folder) => [
      `\n== ${folder} (${[...(labelsOf.get(folder) ?? [])].sort(cmp).join(", ")})`,
      ...[...(byFolder.get(folder) ?? [])]
        .sort((a, b) => cmpLower(a.ownedGame, b.ownedGame))
        .map((s) => `   own     ${s.ownedGame}\n   ${isTie(s) ? "tie   " : "better"}  ${s.betterGame}\n   why     ${s.reason}`),
    ]),
    ...(hiddenTies > 0 ? [`\n${hiddenTies} owned game(s) tie with another version on every rule (igir keeps the parent entry). Add --ties to list them.`] : []),
  ];
};
