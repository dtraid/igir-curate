#!/usr/bin/env bun
// igir-curate: sort a ROM collection with igir, keep one preferred version per game,
// and suggest better versions. See README.md.

import { parseArgs } from "node:util";
import { type Config, findConfig, loadConfig } from "./config.ts";
import { curate, type CurateOptions } from "./curate.ts";
import { prepareDats, scanAll, tableLines } from "./dats.ts";
import { fullReports } from "./dedupe.ts";
import { igirVersion, inputDirs, makeRunner, requireGames, type Runner, versionWarning } from "./igir.ts";
import { selectPasses, sortPasses } from "./sort.ts";
import { unpackSets } from "./unpack.ts";
import { updateDats } from "./update.ts";
import { timestamp, UserError } from "./util.ts";

export const USAGE = `igir-curate: sort a ROM collection with igir and keep one preferred version per game.

Usage: igir-curate <command> [options]

Commands:
  sort [DIR ...]     Move matched games from the Games folder and each DIR into Games/<platform>/,
                     then dedupe, suggest and check unmatched files.
                       --only PASS      run one sort pass (cartridges, discs, arcade), no dedupe or suggestions
                       --dry-run        move and delete nothing: skip the sort passes, print the dedupe plan
  dedupe             Move the non-preferred versions you own to the duplicates folder and delete
                     spare copies. A dry run unless you add --apply.
  suggest            List better versions you do not own, and judge unmatched files. Read-only.
  report [DIR ...]   Write one igir report CSV per pass to the reports folder. Read-only.
  folders            List the Games folder of every DAT in use, the config paths and the igir version.
  update-dats        Download the newest Redump and FBNeo DATs. --check lists the stored files.
  unpack DIR         Unpack full-set archives (a zip that holds one zip per game) one level.

Options for sort, dedupe and suggest:
  --ties             also list versions that tie with yours on every rule
  --dat-regex REGEX  only DATs whose name matches this JavaScript regex
  --skip-dedupe      no dedupe, no spare-copy deletion
  --skip-suggest     no suggestions

Options for every command:
  --config PATH      the config file (default: $IGIR_CURATE_CONFIG, then ./config.toml)
  --help             print this text
`;

const OPTIONS = {
  config: { type: "string" },
  help: { type: "boolean", short: "h" },
  "dry-run": { type: "boolean" },
  apply: { type: "boolean" },
  only: { type: "string" },
  ties: { type: "boolean" },
  "dat-regex": { type: "string" },
  "skip-dedupe": { type: "boolean" },
  "skip-suggest": { type: "boolean" },
  check: { type: "boolean" },
  force: { type: "boolean" },
} as const;

type Flags = ReturnType<typeof parseFlags>["values"];

const parseFlags = (argv: string[]) => {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UserError(`${(error as Error).message}\nRun igir-curate --help for the options.`);
  }
};

const curateOptions = (flags: Flags, dryRun: boolean): CurateOptions => {
  const datRegex = flags["dat-regex"] ?? null;
  if (datRegex !== null) {
    try {
      new RegExp(datRegex);
    } catch (error) {
      throw new UserError(`--dat-regex: ${(error as Error).message}`);
    }
  }
  return { dryRun, skipDedupe: flags["skip-dedupe"] ?? false, skipSuggest: flags["skip-suggest"] ?? false, ties: flags.ties ?? false, datRegex };
};

/** Print what runs, check the Games folder, bring the processed DATs up to date. */
const startIgir = (config: Config): Runner => {
  requireGames(config);
  const version = igirVersion(config);
  console.log(`igir: ${config.igir.join(" ")} (${version ? `v${version}` : "version unknown"})`);
  const warning = versionWarning(version);
  if (warning) console.log(warning);
  console.log(`games: ${config.games}`);
  prepareDats(config).forEach((line) => console.log(line));
  return makeRunner(config);
};

type Command = (config: Config, flags: Flags, positionals: string[]) => number | Promise<number>;

const COMMANDS: Record<string, Command> = {
  sort: (config, flags, extra) => {
    const dryRun = flags["dry-run"] ?? false;
    const dirs = inputDirs(config, extra);
    const passes = selectPasses(config, flags.only ?? null);
    const run = startIgir(config);
    dirs.slice(1).forEach((dir) => console.log(`extra input: ${dir}`));
    if (dryRun) console.log("sort: dry run, the sort passes are skipped. Nothing moves.");
    else sortPasses(config, run, passes, dirs);
    if (flags.only !== undefined) return 0;
    return curate({ config, run }, curateOptions(flags, dryRun));
  },
  dedupe: (config, flags) => curate({ config, run: startIgir(config) }, { ...curateOptions(flags, !(flags.apply ?? false)), skipSuggest: true }),
  suggest: (config, flags) => curate({ config, run: startIgir(config) }, { ...curateOptions(flags, true), skipDedupe: true }),
  report: (config, _flags, extra) => {
    const dirs = inputDirs(config, extra);
    const { csvPaths } = fullReports({ config, run: startIgir(config) }, dirs, config.reports, timestamp());
    csvPaths.forEach((path) => console.log(`report: ${path}`));
    return 0;
  },
  folders: (config) => {
    const { entries, missing, warnings } = scanAll(config);
    tableLines(entries, missing, warnings).forEach((line) => console.log(line));
    const version = igirVersion(config);
    console.log(`\nconfig:  ${config.file}\ngames:   ${config.games}\ndats:    ${config.dats}\nreports: ${config.reports}\ntables:  ${Object.values(config.tables).join(", ")}`);
    console.log(`igir:    ${config.igir.join(" ")} (${version ? `v${version}` : "version unknown"})`);
    const warning = versionWarning(version);
    if (warning) console.log(warning);
    return 0;
  },
  "update-dats": (config, flags) => updateDats(config, flags.check ?? false),
  unpack: (_config, _flags, [folder]) => {
    if (folder === undefined) throw new UserError("usage: igir-curate unpack DIR");
    const { unpacked, skipped, lines } = unpackSets(folder);
    lines.forEach((line) => console.log(line));
    console.log(`unpacked ${unpacked} set(s), skipped ${skipped}. Now run: igir-curate sort "${folder}"`);
    return 0;
  },
};

/** Commands that work without a config file. */
const NO_CONFIG = new Set(["unpack"]);

export const main = async (argv: string[]): Promise<number> => {
  try {
    const { values: flags, positionals } = parseFlags(argv);
    const [name, ...rest] = positionals;
    if (flags.help || name === undefined) {
      console.log(USAGE);
      return name === undefined && !flags.help ? 2 : 0;
    }
    const command = COMMANDS[name];
    if (!command) throw new UserError(`unknown command '${name}'. Run igir-curate --help for the commands.`);
    const config = NO_CONFIG.has(name) ? (undefined as unknown as Config) : loadConfig(findConfig(flags.config));
    return await command(config, flags, rest);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    console.error(`error: ${error.message}`);
    return 2;
  }
};

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
