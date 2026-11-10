import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { defaults, findConfig, loadConfig, merge, PACKAGE_ROOT, toConfig } from "../src/config.ts";
import { UserError } from "../src/util.ts";
import { tmpDir, write } from "./helpers.ts";

const load = (toml: string) => {
  const base = tmpDir();
  return { base, config: loadConfig(write(join(base, "config.toml"), toml)) };
};

describe("config", () => {
  test("a config with only games gets every default, with paths next to the config file", () => {
    const { base, config } = load('games = "/roms/Games"\n');
    expect(config.games).toBe("/roms/Games");
    expect(config.duplicates).toBe("/roms/Games/_duplicates");
    expect(config.dats).toBe(join(base, "dats"));
    expect(config.processed).toBe(join(base, "dats", "processed"));
    expect(config.reports).toBe(join(base, "reports"));
    expect(config.cache).toBe(join(base, "igir.cache"));
    expect(config.igir).toEqual(["bunx", "--bun", "igir@latest"]);
    expect(config.skipDirs).toEqual([]);
    expect(config.passes.map((pass) => [pass.name, pass.source, pass.zip, pass.rules, pass.update])).toEqual([
      ["cartridges", "No-Intro", true, true, ""],
      ["discs", "Redump", false, true, "redump"],
      ["arcade", "FBNeo", true, false, "fbneo"],
    ]);
    expect(config.profiles.map((profile) => profile.name)).toEqual(["usa-first", "europe-first"]);
    expect(config.tables.folders).toBe(join(PACKAGE_ROOT, "config", "folders.tsv"));
  });

  test("relative games and absolute work folders", () => {
    const { base, config } = load('games = "../Games"\nreports = "/var/reports"\nduplicates = "_spare"\n');
    expect(config.games).toBe(join(base, "..", "Games"));
    expect(config.duplicates).toBe(join(base, "..", "Games", "_spare"));
    expect(config.reports).toBe("/var/reports");
  });

  test("tables merge key by key, lists are replaced, new passes and profiles are added", () => {
    const { config } = load(`games = "/g"
skip_dirs = ["NSW", "WiiU/*"]
igir = ["igir"]
[pass.discs]
threads = 1
[pass.psx]
source = "Redump-Sony"
sort_args = ["--merge-discs"]
[rules]
classic_tags = []
[profile.europe-first]
languages = ["EN", "FR"]
[profile.japan-first]
regions = ["JPN"]
dats = ["PC Engine"]
`);
    expect(config.skipDirs).toEqual(["NSW", "WiiU/*"]);
    expect(config.igir).toEqual(["igir"]);
    const discs = config.passes.find((pass) => pass.name === "discs");
    expect(discs).toMatchObject({ threads: 1, source: "Redump", sortArgs: ["--fix-extension", "always", "--merge-discs"] });
    expect(config.passes.at(-1)).toMatchObject({ name: "psx", source: "Redump-Sony", zip: false, rules: true, threads: 4, sortArgs: ["--merge-discs"] });
    expect(config.rules.classicTags).toEqual([]);
    expect(config.rules.modernTags.length).toBeGreaterThan(5);
    const europe = config.profiles.find((profile) => profile.name === "europe-first");
    expect(europe?.languages).toEqual(["EN", "FR"]);
    expect(europe?.regions).toEqual(["EUR", "WORLD", "USA", "JPN"]);
    expect(config.profiles.at(-1)).toMatchObject({ name: "japan-first", regions: ["JPN"], revision: "newer", retail: true });
  });

  test("your own table replaces the shipped one, a missing table falls back", () => {
    const base = tmpDir();
    const own = write(join(base, "my-tables", "folders.tsv"), "Nintendo - Game Boy\tGameBoy\n");
    const config = loadConfig(write(join(base, "config.toml"), 'games = "/g"\ntables = "my-tables"\n'));
    expect(config.tables.folders).toBe(own);
    expect(config.tables.platforms).toBe(join(PACKAGE_ROOT, "config", "platforms.tsv"));
  });

  test("errors name the key and the fix", () => {
    const bad = (toml: string): (() => unknown) => () => load(toml);
    expect(bad("")).toThrow(/games is not set/);
    expect(bad('games = "/g"\ngamez = 1\n')).toThrow(/unknown key 'gamez' in config\.toml/);
    expect(bad('games = "/g"\n[pass.discs]\nthreadz = 2\n')).toThrow(/unknown key 'threadz' in \[pass\.discs\]/);
    expect(bad('games = "/g"\n[pass.new]\nzip = true\n')).toThrow(/\[pass\.new\] needs a source/);
    expect(bad('games = "/g"\n[pass.discs]\nthreads = 0\n')).toThrow(/threads must be a whole number above 0/);
    expect(bad('games = "/g"\n[pass.discs]\nupdate = "ftp"\n')).toThrow(/update must be one of "redump", "fbneo", ""/);
    expect(bad('games = "/g"\nskip_dirs = "NSW"\n')).toThrow(/skip_dirs must be a list of strings/);
    expect(bad('games = "/g"\nigir = []\n')).toThrow(/igir must name a command/);
    for (const name of ["a/b", ".", "..", ""]) expect(bad(`games = "/g"\nduplicates = "${name}"\n`), name).toThrow(/duplicates must be a folder name/);
    for (const name of ["../x", "..", ".", "processed"]) expect(bad(`games = "/g"\n[pass.discs]\nsource = "${name}"\n`), name).toThrow(/source must be a folder name/);
    expect(bad('games = "/g"\n[rules]\ndefault_profile = "nope"\n')).toThrow(/no \[profile\.nope\]/);
    expect(bad('games = "/g"\n[rules]\nmodern_tags = ["(Switch"]\n')).toThrow(/not a valid regex/);
    expect(bad('games = "/g"\n[profile.x]\ndats = ["["]\n')).toThrow(/\[profile\.x\] dats entry '\[' is not a valid regex/);
    expect(bad('games = "/g"\n[profile.x]\nrevision = "latest"\n')).toThrow(/revision must be one of/);
    expect(bad("games = \n")).toThrow(UserError);
  });

  test("merge leaves its arguments unchanged", () => {
    const base = { a: { b: 1, c: [1] }, d: 2 };
    expect(merge(base, { a: { c: [2] }, e: 3 })).toEqual({ a: { b: 1, c: [2] }, d: 2, e: 3 });
    expect(base).toEqual({ a: { b: 1, c: [1] }, d: 2 });
  });

  test("the shipped defaults are a valid config once games is set", () => {
    expect(() => toConfig(merge(defaults(), { games: "/g" }), "/base")).not.toThrow();
  });
});

describe("findConfig", () => {
  test("--config, then the environment, then ./config.toml", () => {
    const cwd = tmpDir();
    const local = write(join(cwd, "config.toml"), 'games = "/g"\n');
    const other = write(join(cwd, "other.toml"), 'games = "/g"\n');
    const env = write(join(cwd, "env.toml"), 'games = "/g"\n');
    expect(findConfig(undefined, {}, cwd)).toBe(local);
    expect(findConfig(undefined, { IGIR_CURATE_CONFIG: env }, cwd)).toBe(env);
    expect(findConfig("other.toml", { IGIR_CURATE_CONFIG: env }, cwd)).toBe(other);
  });

  test("a named file that does not exist is an error", () => {
    expect(() => findConfig("missing.toml", {}, tmpDir())).toThrow(/missing\.toml does not exist/);
  });
});
