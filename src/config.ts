// Settings: config/defaults.toml of the package, overridden by the user's config.toml.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { UserError } from "./util.ts";

export type Pass = {
  name: string;
  /** Subfolder of dats/ and of dats/processed/, and the source column of platforms.tsv. */
  source: string;
  update: "redump" | "fbneo" | "";
  zip: boolean;
  skipDiscFiles: boolean;
  rules: boolean;
  threads: number;
  datNameExclude: string;
  igirArgs: string[];
  sortArgs: string[];
};

export type Profile = {
  name: string;
  languages: string[];
  regions: string[];
  revision: "newer" | "older" | "";
  retail: boolean;
  /** Regex fragments matched against the DAT name. Empty for the default profile. */
  dats: string[];
};

export type Rules = {
  modernTags: string[];
  classicTags: string[];
  rereleaseRegions: string[];
  rereleaseLanguage: string;
  defaultProfile: string;
};

export type Tables = { folders: string; platforms: string; boards: string; separate: string };

export type Config = {
  /** The user's config file, or "" when only defaults are loaded. */
  file: string;
  games: string;
  duplicates: string;
  dats: string;
  processed: string;
  reports: string;
  cache: string;
  tables: Tables;
  skipDirs: string[];
  skipFiles: string;
  discFiles: string;
  igir: string[];
  passes: Pass[];
  rules: Rules;
  profiles: Profile[];
};

export const PACKAGE_ROOT = resolve(import.meta.dir, "..");
export const DEFAULTS_FILE = join(PACKAGE_ROOT, "config", "defaults.toml");

type Raw = Record<string, unknown>;

const isTable = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);

/** Tables merge key by key. Every other value, lists included, is replaced. */
export const merge = (base: Raw, over: Raw): Raw =>
  Object.entries(over).reduce<Raw>(
    (out, [key, value]) => ({ ...out, [key]: isTable(value) && isTable(out[key]) ? merge(out[key], value) : value }),
    base,
  );

const TOP_KEYS = ["games", "duplicates", "dats", "reports", "cache", "tables", "skip_dirs", "skip_files", "disc_files", "igir", "pass", "rules", "profile"];
const PASS_KEYS = ["source", "update", "zip", "skip_disc_files", "rules", "threads", "dat_name_exclude", "igir_args", "sort_args"];
const RULES_KEYS = ["modern_tags", "classic_tags", "rerelease_regions", "rerelease_language", "default_profile"];
const PROFILE_KEYS = ["languages", "regions", "revision", "retail", "dats"];

const checkKeys = (where: string, table: Raw, known: string[]): void => {
  const unknown = Object.keys(table).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new UserError(`config: unknown key ${unknown.map((k) => `'${k}'`).join(", ")} in ${where}. Known keys: ${known.join(", ")}.`);
};

const text = (where: string, value: unknown, fallback = ""): string => {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new UserError(`config: ${where} must be a string`);
  return value;
};

const flag = (where: string, value: unknown, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new UserError(`config: ${where} must be true or false`);
  return value;
};

const list = (where: string, value: unknown): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new UserError(`config: ${where} must be a list of strings`);
  return value as string[];
};

const oneOf = <T extends string>(where: string, value: unknown, allowed: readonly T[], fallback: T): T => {
  const got = text(where, value, fallback);
  if (!allowed.includes(got as T)) throw new UserError(`config: ${where} must be one of ${allowed.map((a) => `"${a}"`).join(", ")}`);
  return got as T;
};

const table = (where: string, value: unknown): Raw => {
  if (value === undefined) return {};
  if (!isTable(value)) throw new UserError(`config: ${where} must be a table`);
  return value;
};

/** A plain folder name: not empty, not "." or "..", no path separator. */
const isFolderName = (name: string): boolean => name !== "" && name !== "." && name !== ".." && !/[\\/]/.test(name);

const toPass = (name: string, raw: Raw): Pass => {
  const where = `[pass.${name}]`;
  checkKeys(where, raw, PASS_KEYS);
  const source = text(`${where} source`, raw.source);
  if (source === "") throw new UserError(`config: ${where} needs a source, the subfolder of dats/ with its DAT packs`);
  if (!isFolderName(source) || source === "processed") throw new UserError(`config: ${where} source must be a folder name, without a path separator, and not "processed"`);
  const threads = raw.threads ?? 4;
  if (typeof threads !== "number" || !Number.isInteger(threads) || threads < 1) throw new UserError(`config: ${where} threads must be a whole number above 0`);
  return {
    name,
    source,
    update: oneOf(`${where} update`, raw.update, ["redump", "fbneo", ""] as const, ""),
    zip: flag(`${where} zip`, raw.zip, false),
    skipDiscFiles: flag(`${where} skip_disc_files`, raw.skip_disc_files, false),
    rules: flag(`${where} rules`, raw.rules, true),
    threads,
    datNameExclude: text(`${where} dat_name_exclude`, raw.dat_name_exclude),
    igirArgs: list(`${where} igir_args`, raw.igir_args),
    sortArgs: list(`${where} sort_args`, raw.sort_args),
  };
};

const toProfile = (name: string, raw: Raw): Profile => {
  const where = `[profile.${name}]`;
  checkKeys(where, raw, PROFILE_KEYS);
  return {
    name,
    languages: list(`${where} languages`, raw.languages),
    regions: list(`${where} regions`, raw.regions),
    revision: oneOf(`${where} revision`, raw.revision, ["newer", "older", ""] as const, "newer"),
    retail: flag(`${where} retail`, raw.retail, true),
    dats: list(`${where} dats`, raw.dats),
  };
};

const checkRegex = (where: string, source: string): void => {
  try {
    new RegExp(source);
  } catch (error) {
    throw new UserError(`config: ${where} is not a valid regex: ${(error as Error).message}`);
  }
};

/** Build a Config from merged raw settings. `base` is the folder that relative paths start at. */
export const toConfig = (raw: Raw, base: string, file = ""): Config => {
  checkKeys("config.toml", raw, TOP_KEYS);
  const at = (path: string): string => (isAbsolute(path) ? path : resolve(base, path));
  const games = text("games", raw.games);
  if (games === "") throw new UserError('config: games is not set. Add a line such as games = "/path/to/Games" to config.toml.');
  const duplicates = text("duplicates", raw.duplicates, "_duplicates");
  if (!isFolderName(duplicates)) throw new UserError("config: duplicates must be a folder name inside games, without a path separator");
  const igir = list("igir", raw.igir);
  if (igir.length === 0) throw new UserError('config: igir must name a command, for example igir = ["igir"]');

  const rulesRaw = table("[rules]", raw.rules);
  checkKeys("[rules]", rulesRaw, RULES_KEYS);
  const rules: Rules = {
    modernTags: list("[rules] modern_tags", rulesRaw.modern_tags),
    classicTags: list("[rules] classic_tags", rulesRaw.classic_tags),
    rereleaseRegions: list("[rules] rerelease_regions", rulesRaw.rerelease_regions),
    rereleaseLanguage: text("[rules] rerelease_language", rulesRaw.rerelease_language, "En"),
    defaultProfile: text("[rules] default_profile", rulesRaw.default_profile),
  };
  [...rules.modernTags, ...rules.classicTags].forEach((tag) => checkRegex(`[rules] tag '${tag}'`, tag));

  const profiles = Object.entries(table("[profile]", raw.profile)).map(([name, value]) => toProfile(name, table(`[profile.${name}]`, value)));
  profiles.forEach((profile) => profile.dats.forEach((dat) => checkRegex(`[profile.${profile.name}] dats entry '${dat}'`, dat)));
  if (!profiles.some((profile) => profile.name === rules.defaultProfile)) {
    throw new UserError(`config: [rules] default_profile is '${rules.defaultProfile}', but there is no [profile.${rules.defaultProfile}]`);
  }

  const passes = Object.entries(table("[pass]", raw.pass)).map(([name, value]) => toPass(name, table(`[pass.${name}]`, value)));
  if (passes.length === 0) throw new UserError("config: no [pass.*] table");

  const dats = at(text("dats", raw.dats, "dats"));
  const tablesDir = text("tables", raw.tables);
  const tableFile = (name: string): string => {
    const own = tablesDir === "" ? "" : join(at(tablesDir), name);
    return own !== "" && existsSync(own) ? own : join(PACKAGE_ROOT, "config", name);
  };
  const gamesDir = at(games);
  return {
    file,
    games: gamesDir,
    duplicates: join(gamesDir, duplicates),
    dats,
    processed: join(dats, "processed"),
    reports: at(text("reports", raw.reports, "reports")),
    cache: at(text("cache", raw.cache, "igir.cache")),
    tables: { folders: tableFile("folders.tsv"), platforms: tableFile("platforms.tsv"), boards: tableFile("boards.tsv"), separate: tableFile("separate.tsv") },
    skipDirs: list("skip_dirs", raw.skip_dirs),
    skipFiles: text("skip_files", raw.skip_files),
    discFiles: text("disc_files", raw.disc_files),
    igir,
    passes,
    rules,
    profiles,
  };
};

const parseToml = (path: string): Raw => {
  try {
    return Bun.TOML.parse(readFileSync(path, "utf8")) as Raw;
  } catch (error) {
    throw new UserError(`config: cannot read ${path}: ${(error as Error).message}`);
  }
};

export const defaults = (): Raw => parseToml(DEFAULTS_FILE);

/** Where the user's config is: --config, $IGIR_CURATE_CONFIG, ./config.toml, then config.toml next to the package. */
export const findConfig = (explicit: string | undefined, env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): string => {
  const named = explicit ?? env.IGIR_CURATE_CONFIG;
  if (named) {
    const path = resolve(cwd, named);
    if (!existsSync(path)) throw new UserError(`config: ${path} does not exist`);
    return path;
  }
  const found = [join(cwd, "config.toml"), join(PACKAGE_ROOT, "config.toml")].find((path) => existsSync(path));
  if (!found) {
    throw new UserError(
      `config: no config.toml in ${cwd}. Create one with a line such as games = "/path/to/Games", ` +
        "or name a file with --config. config.example.toml of igir-curate shows every key.",
    );
  }
  return found;
};

export const loadConfig = (path: string): Config => toConfig(merge(defaults(), parseToml(path)), dirname(path), path);
