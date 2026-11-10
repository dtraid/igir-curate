import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Config, Pass } from "../src/config.ts";
import { datReportArgs, excludeArgs, hasDats, inputDirs, reportArgs, sortArgs, versionWarning } from "../src/igir.ts";
import { selectPasses, sortPasses } from "../src/sort.ts";
import { testConfig, tmpDir, write } from "./helpers.ts";

const setup = (): { config: Config; games: string; extra: string; pass: (name: string) => Pass } => {
  const base = realpathSync(tmpDir());
  const config = testConfig(base, { skip_dirs: ["NSW", "NSW2", "WiiU/*"] });
  const extra = join(base, "Incoming");
  mkdirSync(extra);
  const pass = (name: string): Pass => {
    const found = config.passes.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`no pass ${name}`);
    return found;
  };
  return { config, games: config.games, extra, pass };
};

/** The scan arguments every command shares, as the bash scripts built them. */
const scan = (config: Config, games: string, extra: string, source: string, nameExclude: string[], discs: boolean): string[] => {
  const dat = join(config.processed, source);
  const excludes = (dir: string): string[] =>
    [`${dir}/_duplicates/**`, `${dir}/NSW/**`, `${dir}/NSW2/**`, `${dir}/WiiU/*/**`, `${dir}/**/.DS_Store`, `${dir}/**/*.{nsp,nsz,xci,wux}`].flatMap((pattern) => ["--input-exclude", pattern]);
  const disc = (dir: string): string[] => ["--input-exclude", `${dir}/**/*.{iso,rvz,gcz,wia,wud,chd}`];
  return [
    "--dat", dat, "--dat-exclude", `${dat}/**/.DS_Store`, ...nameExclude,
    "--input", games, "--input", extra,
    ...excludes(games), ...excludes(extra),
    ...(discs ? [...disc(games), ...disc(extra)] : []),
    "--input-checksum-archives", "never",
  ];
};
const NOINTRO_EXCLUDE = ["--dat-name-regex-exclude", "/encrypted|headerless|byteswapped|deprecated|source code|^(unofficial|non-redump) - /i"];

describe("igir arguments", () => {
  test("the cartridge sort pass", () => {
    const { config, games, extra, pass } = setup();
    expect(sortArgs(config, pass("cartridges"), [games, extra])).toEqual([
      "move", "zip", "test",
      ...scan(config, games, extra, "No-Intro", NOINTRO_EXCLUDE, true),
      "--output", games, "--dir-dat-mirror", "--overwrite-invalid", "--cache-path", config.cache, "--reader-threads", "4", "-v",
    ]);
  });

  test("the disc sort pass keeps the image format and reads disc images", () => {
    const { config, games, extra, pass } = setup();
    expect(sortArgs(config, pass("discs"), [games, extra])).toEqual([
      "move", "test",
      ...scan(config, games, extra, "Redump", [], false),
      "--output", games, "--dir-dat-mirror", "--fix-extension", "always", "--merge-discs", "--overwrite-invalid", "--cache-path", config.cache, "--reader-threads", "2", "-v",
    ]);
  });

  test("the arcade sort pass writes nonmerged sets", () => {
    const { config, games, extra, pass } = setup();
    expect(sortArgs(config, pass("arcade"), [games, extra])).toEqual([
      "move", "zip", "test",
      ...scan(config, games, extra, "FBNeo", [], true),
      "--output", games, "--dir-dat-mirror", "--merge-roms", "nonmerged", "--overwrite-invalid", "--cache-path", config.cache, "--reader-threads", "4", "-v",
    ]);
  });

  test("the reports have no --output and no sort-only options", () => {
    const { config, games, extra, pass } = setup();
    const tail = (threads: string): string[] => ["--cache-path", config.cache, "--report-output", "/r.csv", "--reader-threads", threads];
    expect(reportArgs(config, pass("cartridges"), [games, extra], "/r.csv")).toEqual(["report", ...scan(config, games, extra, "No-Intro", NOINTRO_EXCLUDE, true), ...tail("4")]);
    expect(reportArgs(config, pass("discs"), [games, extra], "/r.csv")).toEqual(["report", ...scan(config, games, extra, "Redump", [], false), ...tail("2")]);
    expect(reportArgs(config, pass("arcade"), [games, extra], "/r.csv")).toEqual(["report", ...scan(config, games, extra, "FBNeo", [], true), "--merge-roms", "nonmerged", ...tail("4")]);
  });

  test("no command but the sort moves files", () => {
    const { config, games, pass } = setup();
    for (const name of ["cartridges", "discs", "arcade"]) {
      const report = reportArgs(config, pass(name), [games], "/r.csv");
      const single = datReportArgs(config, pass(name), "/d.dat", [games], ["--single"], "/r.csv");
      for (const args of [report, single]) {
        expect(args[0]).toBe("report");
        expect(args.some((arg) => ["move", "copy", "link", "clean", "zip", "--output"].includes(arg))).toBe(false);
      }
    }
  });

  test("a report over one DAT excludes the skipped paths of Games", () => {
    const { config, games, pass } = setup();
    expect(datReportArgs(config, pass("cartridges"), "/d.dat", [`${games}/GB`], ["--single", "--prefer-retail"], "/r.csv")).toEqual([
      "report", "--dat", "/d.dat", "--input", `${games}/GB`,
      ...excludeArgs(config, [games]),
      "--input-checksum-archives", "never", "--single", "--prefer-retail", "--cache-path", config.cache, "--report-output", "/r.csv",
    ]);
  });

  test("the duplicates folder is always excluded, and a WiiU/* entry keeps files at the WiiU root", () => {
    const { config, games } = setup();
    const patterns = excludeArgs(config, [games]).filter((arg) => arg !== "--input-exclude");
    expect(patterns).toContain(`${games}/_duplicates/**`);
    expect(patterns).toContain(`${games}/WiiU/*/**`);
    expect(patterns).not.toContain(`${games}/WiiU/**`);
  });

  test("a missing input folder stops the run", () => {
    const { config, games, extra } = setup();
    expect(inputDirs(config, [extra])).toEqual([games, extra]);
    expect(() => inputDirs(config, [join(extra, "missing")])).toThrow(/input is not a directory/);
  });

  test("an extra input folder that holds Games stops the run, a repeated folder counts once", () => {
    const { config, games, extra } = setup();
    expect(() => inputDirs(config, [join(games, "..")])).toThrow(/holds the Games folder/);
    expect(inputDirs(config, [extra, games, extra])).toEqual([games, extra]);
    mkdirSync(join(games, "New"));
    expect(inputDirs(config, [join(games, "New")])).toEqual([games, join(games, "New")]);
  });

  test("hasDats is true only when the processed folder of the pass holds a DAT", () => {
    const { config, pass } = setup();
    mkdirSync(join(config.processed, "FBNeo", "NEOGEO"), { recursive: true });
    expect(hasDats(config, pass("arcade"))).toBe(false);
    write(join(config.processed, "FBNeo", "NEOGEO", "x.dat"), "<datafile/>");
    expect(hasDats(config, pass("arcade"))).toBe(true);
  });
});

describe("igir version", () => {
  test("a tested major gives no warning", () => {
    expect(versionWarning("5.8.0")).toBeNull();
    expect(versionWarning("4.3.2")).toBeNull();
  });

  test("a newer major warns with the pin line", () => {
    expect(versionWarning("6.0.0")).toContain('igir = ["bunx", "--bun", "igir@5"]');
  });

  test("an unknown version warns", () => {
    expect(versionWarning(null)).toContain("did not print its version");
  });
});

describe("sort passes", () => {
  test("--only selects one pass, an unknown name lists the passes", () => {
    const { config } = setup();
    expect(selectPasses(config, null)).toHaveLength(3);
    expect(selectPasses(config, "discs").map((pass) => pass.name)).toEqual(["discs"]);
    expect(() => selectPasses(config, "tapes")).toThrow(/The passes are: cartridges, discs, arcade/);
  });

  test("a pass without DATs is skipped, the others run in order with the terminal attached", () => {
    const { config, games } = setup();
    write(join(config.processed, "No-Intro", "GB", "gb.dat"), "<datafile/>");
    write(join(config.processed, "FBNeo", "ARCADE", "a.dat"), "<datafile/>");
    const calls: { command: string; dat: string; inherit: boolean }[] = [];
    sortPasses(config, (args, options) => calls.push({ command: args[0] ?? "", dat: args[args.indexOf("--dat") + 1] ?? "", inherit: options?.inherit ?? false }), config.passes, [games]);
    expect(calls).toEqual([
      { command: "move", dat: join(config.processed, "No-Intro"), inherit: true },
      { command: "move", dat: join(config.processed, "FBNeo"), inherit: true },
    ]);
  });
});
