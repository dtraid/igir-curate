// Run igir and build its arguments. Every igir call of the tool goes through this file.

import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config, Pass } from "./config.ts";
import { datFiles, passDatDir } from "./datfile.ts";
import { UserError } from "./util.ts";

/** The igir major version the tool was tested with. A newer major prints a warning. */
export const TESTED_MAJOR = 5;

export type RunOptions = {
  /** true: igir writes to the terminal (the sort passes). false: output is shown only when igir fails. */
  inherit?: boolean;
};

/** Runs igir with the given arguments. Throws a UserError when igir fails. */
export type Runner = (args: string[], options?: RunOptions) => void;

const offlineHint = 'When the cause is no network, set igir = ["igir"] in config.toml to use your own install.';

const spawn = (config: Config, args: string[], inherit: boolean): { code: number; output: string } => {
  const mode = inherit ? "inherit" : "pipe";
  try {
    const result = Bun.spawnSync({ cmd: [...config.igir, ...args], stdin: "ignore", stdout: mode, stderr: mode });
    const output = inherit ? "" : `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}`;
    return { code: result.exitCode, output };
  } catch (error) {
    throw new UserError(`cannot start igir with '${config.igir.join(" ")}': ${(error as Error).message}. Check the igir key in config.toml.`);
  }
};

export const makeRunner =
  (config: Config): Runner =>
  (args, options = {}) => {
    const { code, output } = spawn(config, args, options.inherit ?? false);
    if (code === 0) return;
    if (output) process.stderr.write(output.slice(-8000));
    throw new UserError(`igir failed with exit code ${code}. ${offlineHint}`);
  };

/** The igir version, from the banner of --help. null when the banner has none. */
export const igirVersion = (config: Config): string | null => /v(\d+\.\d+\.\d+)/.exec(spawn(config, ["--help"], false).output)?.[1] ?? null;

/** The warning for an igir release that is newer than the tested major, or null. */
export const versionWarning = (version: string | null): string | null => {
  if (version === null) return "warning: igir did not print its version. The tool continues.";
  const major = Number(version.split(".")[0]);
  return major > TESTED_MAJOR
    ? `warning: igir ${version} is newer than the tested major version ${TESTED_MAJOR}. If a run fails, pin igir in config.toml: igir = ["bunx", "--bun", "igir@${TESTED_MAJOR}"]`
    : null;
};

/**
 * Games plus the extra input folders, as real paths. A missing folder stops the run.
 * So does an extra folder that holds Games: the excludes are written per input folder,
 * so igir would read the duplicates folder through the parent.
 */
export const inputDirs = (config: Config, extra: string[] = []): string[] => {
  const dirs = [config.games, ...extra].map((dir) => {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UserError(`input is not a directory: ${dir}`);
    return realpathSync(dir);
  });
  const [games = "", ...others] = dirs;
  const parent = others.find((dir) => `${games}/`.startsWith(`${dir}/`) && dir !== games);
  if (parent !== undefined) throw new UserError(`input folder ${parent} holds the Games folder. Name a folder next to Games, or a folder inside it.`);
  return [...new Set(dirs)];
};

export const inputArgs = (dirs: string[]): string[] => dirs.flatMap((dir) => ["--input", dir]);

/** --input-exclude for the duplicates folder, skip_dirs, .DS_Store and skip_files, per input folder. */
export const excludeArgs = (config: Config, dirs: string[]): string[] => {
  const duplicates = config.duplicates.slice(config.games.length + 1);
  return dirs.flatMap((dir) =>
    [...[duplicates, ...config.skipDirs].map((skip) => `${dir}/${skip}/**`), `${dir}/**/.DS_Store`, ...(config.skipFiles ? [`${dir}/**/${config.skipFiles}`] : [])].flatMap(
      (pattern) => ["--input-exclude", pattern],
    ),
  );
};

/** --input-exclude for disc images, per input folder. Empty when the pass reads them. */
export const discExcludeArgs = (config: Config, pass: Pass, dirs: string[]): string[] =>
  pass.skipDiscFiles && config.discFiles ? dirs.flatMap((dir) => ["--input-exclude", `${dir}/**/${config.discFiles}`]) : [];

/**
 * --dat must be the folder itself, not a glob: --dir-dat-mirror strips the --dat path from each
 * DAT's path and uses what is left (the folder from folders.tsv) as the output folder in Games.
 */
export const datArgs = (config: Config, pass: Pass): string[] => {
  const dir = passDatDir(config, pass);
  return ["--dat", dir, "--dat-exclude", `${dir}/**/.DS_Store`, ...(pass.datNameExclude ? ["--dat-name-regex-exclude", pass.datNameExclude] : [])];
};

const scanArgs = (config: Config, pass: Pass, dirs: string[]): string[] => [
  ...datArgs(config, pass),
  ...inputArgs(dirs),
  ...excludeArgs(config, dirs),
  ...discExcludeArgs(config, pass, dirs),
  "--input-checksum-archives",
  "never",
];

/**
 * The sort command of a pass: move matched files into Games/<folder>/.
 * No `report`, `clean` or `playlist` here: with --output set, igir walks all of Games
 * for those commands and ignores --input-exclude.
 */
export const sortArgs = (config: Config, pass: Pass, dirs: string[]): string[] => [
  "move",
  ...(pass.zip ? ["zip"] : []),
  "test",
  ...scanArgs(config, pass, dirs),
  "--output",
  config.games,
  "--dir-dat-mirror",
  ...pass.igirArgs,
  ...pass.sortArgs,
  "--overwrite-invalid",
  "--cache-path",
  config.cache,
  "--reader-threads",
  String(pass.threads),
  "-v",
];

/** The report command of a pass over all its DATs, no 1G1R. Read-only. */
export const reportArgs = (config: Config, pass: Pass, dirs: string[], csvPath: string): string[] => [
  "report",
  ...scanArgs(config, pass, dirs),
  ...pass.igirArgs,
  "--cache-path",
  config.cache,
  "--report-output",
  csvPath,
  "--reader-threads",
  String(pass.threads),
];

/** A report over one DAT file with extra options (1G1R preferences, a filter). Read-only. */
export const datReportArgs = (config: Config, pass: Pass, datFile: string, dirs: string[], extra: string[], csvPath: string): string[] => [
  "report",
  "--dat",
  datFile,
  ...inputArgs(dirs),
  ...excludeArgs(config, [config.games]),
  "--input-checksum-archives",
  "never",
  ...pass.igirArgs,
  ...extra,
  "--cache-path",
  config.cache,
  "--report-output",
  csvPath,
];

/** true when the processed folder of the pass holds at least one DAT. */
export const hasDats = (config: Config, pass: Pass): boolean => datFiles(passDatDir(config, pass)).length > 0;

/** Checks before any igir run: the Games folder exists, the reports folder exists. */
export const requireGames = (config: Config): void => {
  if (!existsSync(config.games) || !statSync(config.games).isDirectory()) throw new UserError(`Games folder not found: ${config.games}`);
  mkdirSync(config.reports, { recursive: true });
};

/** The DAT source folders of the passes, without repeats: {source: dats/<source>}. */
export const packDirs = (config: Config): Map<string, string> => new Map(config.passes.map((pass) => [pass.source, join(config.dats, pass.source)]));
