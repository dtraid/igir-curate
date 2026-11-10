// End-to-end tests of the curate step with a fake igir: a small function that
// answers `report` calls from a DAT and the files on disk, as igir does.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { Config } from "../src/config.ts";
import { curate, type CurateOptions } from "../src/curate.ts";
import { parseGames } from "../src/datfile.ts";
import type { Runner } from "../src/igir.ts";
import { formatCsv, groupBy, parseCsv } from "../src/util.ts";
import { crcHex } from "../src/zip.ts";
import { datXml, makeZip, testConfig, tmpDir, write } from "./helpers.ts";

const GB = "Nintendo - Game Boy (Parent-Clone)";
const WII = "Nintendo - Wii";
const rom = (name: string): Buffer => Buffer.from(`ROM of ${name}`);
const crcOf = (name: string): string => crcHex(crc32(rom(name)));
const game = (name: string, cloneof = ""): [string, string, [string, string][]] => [name, cloneof, [[`${name}.gb`, crcOf(name)]]];

const walk = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])) : [];

const flag = (args: string[], name: string): string => args[args.indexOf(name) + 1] ?? "";
const flags = (args: string[], name: string): string[] => args.flatMap((arg, i) => (arg === name ? [args[i + 1] ?? ""] : []));

/**
 * A fake igir `report`. A file belongs to a game when its name without extension is the game name
 * and it sits in a platform folder (Games/<folder>/). Every other input file is UNUSED.
 * With --single, the winner of a parent/clone group is the member that comes first in `rank`.
 */
const fakeIgir = (config: Config, rank: string[], calls: string[][] = []): Runner => (args) => {
  calls.push(args);
  if (args[0] !== "report") throw new Error(`the curate step must only run reports, got: ${args[0]}`);
  const datArg = flag(args, "--dat");
  const datPaths = statSync(datArg).isDirectory() ? walk(datArg).filter((path) => path.endsWith(".dat")) : [datArg];
  const excluded = flags(args, "--input-exclude").filter((pattern) => pattern.endsWith("/**")).map((pattern) => pattern.slice(0, -3));
  const files = flags(args, "--input")
    .flatMap(walk)
    .filter((file) => !excluded.some((dir) => file.startsWith(`${dir}/`)));
  const filter = args.includes("--filter-regex") ? readFileSync(flag(args, "--filter-regex"), "utf8").split("\n").filter(Boolean).map((line) => new RegExp(line)) : null;
  const preferred = /^\/\^(.*)\$\/$/.exec(flag(args, "--prefer-game-regex"))?.[1]?.replace(/\\(.)/g, "$1");
  const order = preferred ? [preferred, ...rank] : rank;
  const used = new Set<string>();
  const rows = datPaths.flatMap((datPath) => {
    const text = readFileSync(datPath, "utf8");
    const datName = /<name>(.*?)<\/name>/.exec(text)?.[1] ?? "";
    const games = parseGames(text).filter((g) => filter === null || filter.some((regex) => regex.test(g.name)));
    const groups = args.includes("--single") ? [...groupBy(games, (g) => g.cloneof || g.name).values()] : games.map((g) => [g]);
    return groups.map((members) => {
      const winner = [...members].sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name))[0];
      if (!winner) throw new Error("empty group");
      const owned = files.filter((file) => file.startsWith(`${config.games}/`) && file.split("/").at(-2) !== "Games" && file.split("/").at(-1)?.replace(/\.[^.]+$/, "") === winner.name);
      owned.forEach((file) => used.add(file));
      return [datName, winner.name, owned.length > 0 ? "FOUND" : "MISSING", owned.join("|")];
    });
  });
  const unused = files.filter((file) => !used.has(file)).map((file) => ["", "", "UNUSED", file]);
  write(flag(args, "--report-output"), formatCsv([["DAT Name", "Game Name", "Status", "ROM Files"], ...rows, ...unused]));
};

const OPTIONS: CurateOptions = { dryRun: false, skipDedupe: false, skipSuggest: false, ties: false, datRegex: null };
// Europe first, newest revision first: the order the europe-first profile gives.
const RANK = ["Tetris (World) (Rev 1)", "Tetris (World)", "Kirby (Europe)", "Kirby (USA)", "Zelda (USA)", "Mario Kart Wii (Europe)", "Mario Kart Wii (USA)"];

const setup = () => {
  const base = tmpDir();
  const config = testConfig(base);
  write(join(config.processed, "No-Intro", "GB", "gb.dat"), datXml(GB, [game("Tetris (World) (Rev 1)"), game("Tetris (World)", "Tetris (World) (Rev 1)"), game("Kirby (USA)"), game("Kirby (Europe)", "Kirby (USA)"), game("Zelda (USA)")]));
  const filed = (folder: string, name: string): string => write(join(config.games, folder, `${name}.zip`), makeZip({ [`${name}.gb`]: rom(name) }));
  return {
    config,
    tetrisNew: filed("GB", "Tetris (World) (Rev 1)"),
    tetrisOld: filed("GB", "Tetris (World)"),
    kirby: filed("GB", "Kirby (USA)"),
    zelda: filed("GB", "Zelda (USA)"),
    looseZelda: write(join(config.games, "Zelda (USA).gb"), rom("Zelda (USA)")),
    junk: write(join(config.games, "junk.bin"), "junk"),
    hidden: write(join(config.duplicates, "GB", "Kirby (Europe).zip"), makeZip({ "Kirby (Europe).gb": rom("Kirby (Europe)") })),
  };
};

const csvOf = (config: Config, kind: string): string[][] => {
  const [name] = readdirSync(config.reports).filter((file) => file.startsWith(`${kind}_`));
  if (!name) throw new Error(`no ${kind} log`);
  return parseCsv(readFileSync(join(config.reports, name), "utf8")).slice(1);
};

describe("curate", () => {
  let log: ReturnType<typeof spyOn>;
  const output = (): string => log.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");
  beforeEach(() => {
    log = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  test("a dry run prints the plan and changes nothing", () => {
    const s = setup();
    const before = walk(s.config.games).sort();
    expect(curate({ config: s.config, run: fakeIgir(s.config, RANK) }, { ...OPTIONS, dryRun: true })).toBe(0);
    expect(walk(s.config.games).sort()).toEqual(before);
    const text = output();
    expect(text).toContain("== GB (europe-first): Nintendo - Game Boy (Parent-Clone), 4 games owned");
    expect(text).toContain(`   would move  Tetris (World)\n         ${s.tetrisOld}\n      -> ${join(s.config.duplicates, "GB", "Tetris (World).zip")}`);
    expect(text).toContain(`   would delete ${s.looseZelda}\n         same ROM as ${s.zelda}`);
    expect(text).toContain("dedupe dry run: 1 file(s) would move to");
    expect(text).toContain("1 spare copy(ies) would be deleted");
    expect(csvOf(s.config, "dedupe").map((row) => [row[1], row[2]])).toEqual([
      ["Kirby (USA)", "keep"],
      ["Tetris (World) (Rev 1)", "keep"],
      ["Zelda (USA)", "keep"],
      ["Tetris (World)", "planned"],
      ["Zelda (USA)", "planned delete"],
    ]);
  });

  test("applied: the extra moves to the duplicates folder, the spare copy is deleted, the rest stays", () => {
    const s = setup();
    const calls: string[][] = [];
    expect(curate({ config: s.config, run: fakeIgir(s.config, RANK, calls) }, OPTIONS)).toBe(0);
    expect(existsSync(s.tetrisOld)).toBe(false);
    expect(existsSync(join(s.config.duplicates, "GB", "Tetris (World).zip"))).toBe(true);
    expect(existsSync(s.looseZelda)).toBe(false);
    for (const kept of [s.tetrisNew, s.kirby, s.zelda, s.junk, s.hidden]) expect(existsSync(kept), kept).toBe(true);
    const text = output();
    expect(text).toContain("dedupe: moved 1 file(s) to");
    expect(text).toContain("deleted 1 spare copy(ies)");
    expect(text).toContain("   own     Kirby (USA)\n   better  Kirby (Europe)\n   why     rule 4: region: Europe before USA");
    expect(text).toContain("suggestions: 1 better version(s) you do not own. 2 owned game(s) are already the preferred version.");
    expect(text).toContain("1 other unmatched file(s) match no DAT entry by name either:");
    expect(text).toContain(`   ${s.junk}`);
    expect(csvOf(s.config, "suggest")).toEqual([["GB", GB, "Kirby (USA)", s.kirby, "Kirby (Europe)", "false", "rule 4: region: Europe before USA"]]);
    expect(calls.every((args) => args[0] === "report")).toBe(true);
    // the copy in the duplicates folder is never read: igir gets an exclude for it
    expect(calls.every((args) => flags(args, "--input-exclude").includes(`${s.config.duplicates}/**`))).toBe(true);
  });

  test("an existing file in the duplicates folder is never overwritten", () => {
    const s = setup();
    const taken = write(join(s.config.duplicates, "GB", "Tetris (World).zip"), "an older extra");
    curate({ config: s.config, run: fakeIgir(s.config, RANK) }, OPTIONS);
    expect(readFileSync(taken, "utf8")).toBe("an older extra");
    expect(existsSync(join(s.config.duplicates, "GB", "Tetris (World) (1).zip"))).toBe(true);
  });

  test("--skip-dedupe moves and deletes nothing, suggestions still print", () => {
    const s = setup();
    const before = walk(s.config.games).sort();
    expect(curate({ config: s.config, run: fakeIgir(s.config, RANK) }, { ...OPTIONS, skipDedupe: true })).toBe(0);
    expect(walk(s.config.games).sort()).toEqual(before);
    expect(output()).toContain("dedupe: skipped");
    expect(output()).toContain("better  Kirby (Europe)");
    expect(output()).toContain("spare copy, the same ROM is also at");
  });

  test("--skip-suggest writes no suggestion log", () => {
    const s = setup();
    curate({ config: s.config, run: fakeIgir(s.config, RANK) }, { ...OPTIONS, dryRun: true, skipSuggest: true });
    expect(readdirSync(s.config.reports).some((file) => file.startsWith("suggest_"))).toBe(false);
    expect(output()).not.toContain("Better versions you do not own");
  });

  test("when the preferred version is not owned, the owned versions are ranked among themselves", () => {
    const s = setup();
    const kirbyEuropeRev = write(join(s.config.games, "GB", "Kirby (Japan).zip"), makeZip({ "Kirby (Japan).gb": rom("Kirby (Japan)") }));
    write(join(s.config.processed, "No-Intro", "GB", "gb.dat"), datXml(GB, [game("Kirby (USA)"), game("Kirby (Europe)", "Kirby (USA)"), game("Kirby (Japan)", "Kirby (USA)")]));
    curate({ config: s.config, run: fakeIgir(s.config, ["Kirby (Europe)", "Kirby (USA)", "Kirby (Japan)"]) }, OPTIONS);
    expect(existsSync(s.kirby)).toBe(true);
    expect(existsSync(kirbyEuropeRev)).toBe(false);
    expect(existsSync(join(s.config.duplicates, "GB", "Kirby (Japan).zip"))).toBe(true);
    expect(output()).toContain("better  Kirby (Europe)");
  });

  test("a DAT without parent/clone info gets its groups from igir", () => {
    const base = tmpDir();
    const config = testConfig(base);
    write(join(config.processed, "Redump", "Wii", "wii.dat"), datXml(WII, [game("Mario Kart Wii (USA)"), game("Mario Kart Wii (Europe)")]));
    const usa = write(join(config.games, "Wii", "Mario Kart Wii (USA).iso"), rom("Mario Kart Wii (USA)"));
    // The fake has no groups for this DAT, so --single names every game. A real igir groups by title.
    // The test checks the wiring: no extras for one owned game, one report without the regex tiers.
    const calls: string[][] = [];
    expect(curate({ config, run: fakeIgir(config, RANK, calls) }, OPTIONS)).toBe(0);
    expect(existsSync(usa)).toBe(true);
    expect(output()).toContain("== Wii (europe-first): Nintendo - Wii, 1 games owned");
    const single = calls.filter((args) => args.includes("--single"));
    expect(single).toHaveLength(1);
    expect(single[0]).not.toContain("--prefer-game-regex");
  });

  test("a pass with rules = false is reported and left alone", () => {
    const base = tmpDir();
    const config = testConfig(base);
    write(join(config.processed, "FBNeo", "NEOGEO", "neo.dat"), datXml("FinalBurn Neo - Neo Geo Games", [game("mslug"), game("mslugx", "mslug")]));
    const files = ["mslug", "mslugx"].map((name) => write(join(config.games, "NEOGEO", `${name}.zip`), makeZip({ [`${name}.gb`]: rom(name) })));
    expect(curate({ config, run: fakeIgir(config, []) }, OPTIONS)).toBe(0);
    files.forEach((file) => expect(existsSync(file)).toBe(true));
    expect(output()).toContain("== NEOGEO: FinalBurn Neo - Neo Geo Games, 2 sets owned. The pass 'arcade' has no preference rules.");
  });

  test("--dat-regex limits the DATs, the spare-copy deletion included", () => {
    const s = setup();
    curate({ config: s.config, run: fakeIgir(s.config, RANK) }, { ...OPTIONS, datRegex: "Wii" });
    expect(output()).not.toContain("== GB");
    expect(output()).toContain("dedupe: moved 0 file(s)");
    expect(output()).toContain("deleted 0 spare copy(ies)");
    expect(existsSync(s.looseZelda)).toBe(true);
    expect(existsSync(s.tetrisOld)).toBe(true);
  });

  test("an unsafe plan for a DAT is an error for that DAT only, and nothing of it moves", () => {
    const s = setup();
    const fake = fakeIgir(s.config, RANK);
    // An igir that names no winner in the owned-only run.
    const broken: Runner = (args) => {
      fake(args);
      if (args.includes("--filter-regex")) write(flag(args, "--report-output"), formatCsv([["DAT Name", "Game Name", "Status", "ROM Files"]]));
    };
    write(join(s.config.processed, "No-Intro", "GB", "gb.dat"), datXml(GB, [game("Tetris (World) (Rev 2)"), game("Tetris (World) (Rev 1)", "Tetris (World) (Rev 2)"), game("Tetris (World)", "Tetris (World) (Rev 2)")]));
    expect(curate({ config: s.config, run: broken }, OPTIONS)).toBe(1);
    expect(existsSync(s.tetrisOld)).toBe(true);
    expect(output()).toContain("   error: igir named no winner");
    expect(output()).toContain("1 DAT(s) skipped because of errors");
  });
});
