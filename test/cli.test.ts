import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main, USAGE } from "../src/cli.ts";
import { unpackSets } from "../src/unpack.ts";
import { datXml, makeZip, tmpDir, write } from "./helpers.ts";

describe("unpack", () => {
  test("a zip of zips is unpacked one level, other zips are skipped", () => {
    const folder = tmpDir();
    const inner = makeZip({ "Game (USA).gba": "rom" });
    write(join(folder, "Set A.zip"), makeZip({ "Set A/Game (USA).zip": inner, "Set A/Other (USA).7z": "7z bytes" }, true));
    write(join(folder, "Single Game.zip"), makeZip({ "Single Game.gba": "rom" }));
    write(join(folder, "Mixed.zip"), makeZip({ "a.zip": inner, "readme.txt": "hi" }));
    write(join(folder, "Empty.zip"), makeZip({}));
    write(join(folder, "Done.zip"), makeZip({ "x.zip": inner }));
    write(join(folder, "Done", "kept.txt"), "x");
    const result = unpackSets(folder);
    expect([result.unpacked, result.skipped]).toEqual([1, 4]);
    expect(readdirSync(join(folder, "Set A")).sort()).toEqual(["Game (USA).zip", "Other (USA).7z"]);
    expect(readFileSync(join(folder, "Set A", "Game (USA).zip")).equals(inner)).toBe(true);
    expect(existsSync(join(folder, "Set A.zip"))).toBe(true); // the outer zip is kept
    expect(readdirSync(join(folder, "Done"))).toEqual(["kept.txt"]);
    expect(result.lines).toEqual([
      "skip (folder exists): Done",
      "skip (empty): Empty",
      "skip (not a set of archives, 1/2 entries are archives): Mixed",
      `unpack 2 archives: Set A -> ${join(folder, "Set A")}/`,
      "skip (not a set of archives, 0/1 entries are archives): Single Game",
    ]);
  });

  test("a set with two entries of the same name is skipped whole, and no folder is left", () => {
    const folder = tmpDir();
    const inner = makeZip({ "Game (USA).gba": "rom" });
    write(join(folder, "Set.zip"), makeZip({ "A/Game (USA).zip": inner, "B/Game (USA).zip": inner }));
    const result = unpackSets(folder);
    expect(result.lines).toEqual(["skip (two entries are named Game (USA).zip, unpack this set by hand): Set"]);
    expect(readdirSync(folder)).toEqual(["Set.zip"]);
  });

  test("a folder that does not exist is an error", () => {
    expect(() => unpackSets(join(tmpDir(), "missing"))).toThrow(/not a folder/);
  });
});

describe("cli", () => {
  let log: ReturnType<typeof spyOn>;
  let error: ReturnType<typeof spyOn>;
  const text = (spy: ReturnType<typeof spyOn>): string => spy.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");
  beforeEach(() => {
    log = spyOn(console, "log").mockImplementation(() => {});
    error = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
    error.mockRestore();
  });

  /** A collection in a temp folder and a fake igir executable that records its arguments and writes an empty report. */
  const collection = () => {
    const base = tmpDir();
    const calls = join(base, "calls.txt");
    const igir = write(
      join(base, "fake-igir"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nif [ "$1" = "--help" ]; then echo "igir v5.8.0"; exit 0; fi\nwhile [ $# -gt 0 ]; do if [ "$1" = "--report-output" ]; then echo "DAT Name,Game Name,Status,ROM Files" > "$2"; fi; shift; done\n`,
    );
    chmodSync(igir, 0o755);
    write(join(base, "Games", "keep.txt"));
    write(join(base, "dats", "No-Intro", "gb.dat"), datXml("Nintendo - Game Boy", [["Tetris (World)", "", [["t.gb", "00000001"]]]]));
    const config = write(join(base, "config.toml"), `games = "Games"\nigir = ["${igir}"]\n`);
    const calledWith = (): string[] => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
    return { base, config, calledWith };
  };

  test("--help prints the usage, no command is exit code 2", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(text(log)).toContain("Usage: igir-curate <command> [options]");
    expect(await main([])).toBe(2);
    for (const command of ["sort", "dedupe", "suggest", "report", "folders", "update-dats", "unpack"]) expect(USAGE).toContain(`  ${command}`);
  });

  test("an unknown command, an unknown option and a missing config are errors with exit code 2", async () => {
    expect(await main(["explode"])).toBe(2);
    expect(text(error)).toContain("unknown command 'explode'");
    expect(await main(["sort", "--frobnicate"])).toBe(2);
    expect(text(error)).toContain("--frobnicate");
    expect(await main(["folders", "--config", join(tmpDir(), "nope.toml")])).toBe(2);
    expect(text(error)).toContain("nope.toml does not exist");
  });

  test("folders prints the DAT table, the paths and the igir version, and unpacks nothing", async () => {
    const { base, config } = collection();
    expect(await main(["folders", "--config", config])).toBe(0);
    expect(text(log)).toContain("No-Intro  GB             Nintendo - Game Boy  [1]");
    expect(text(log)).toContain(`games:   ${join(base, "Games")}`);
    expect(text(log)).toContain("(v5.8.0)");
    expect(existsSync(join(base, "dats", "processed"))).toBe(false);
  });

  test("sort runs one move per pass with DATs, then the reports", async () => {
    const { base, config, calledWith } = collection();
    expect(await main(["sort", "--config", config])).toBe(0);
    const commands = calledWith().map((line) => line.split(" ")[0]);
    expect(commands).toEqual(["--help", "move", "report"]);
    expect(calledWith()[1]).toStartWith(`move zip test --dat ${join(base, "dats", "processed", "No-Intro")} `);
    expect(text(log)).toContain("sort: pass 'discs' skipped, no DAT in");
    expect(existsSync(join(base, "dats", "processed", "No-Intro", "GB", "gb.dat"))).toBe(true);
  });

  test("sort --dry-run and suggest never run a move", async () => {
    const { config, calledWith } = collection();
    expect(await main(["sort", "--dry-run", "--config", config])).toBe(0);
    expect(await main(["suggest", "--config", config])).toBe(0);
    expect(await main(["dedupe", "--config", config])).toBe(0);
    expect(calledWith().filter((line) => line.startsWith("move"))).toEqual([]);
    expect(text(log)).toContain("sort: dry run, the sort passes are skipped. Nothing moves.");
    expect(text(log)).toContain("dedupe dry run: 0 file(s) would move");
  });

  test("sort --only runs that pass and no reports", async () => {
    const { config, calledWith } = collection();
    expect(await main(["sort", "--only", "cartridges", "--config", config])).toBe(0);
    expect(calledWith().map((line) => line.split(" ")[0])).toEqual(["--help", "move"]);
    expect(await main(["sort", "--only", "tapes", "--config", config])).toBe(2);
  });

  test("an igir that fails stops the run with exit code 2", async () => {
    const { base, config } = collection();
    const failing = write(join(base, "failing-igir"), '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "igir v5.8.0"; exit 0; fi\necho boom >&2\nexit 3\n');
    chmodSync(failing, 0o755);
    write(config, `games = "Games"\nigir = ["${failing}"]\n`);
    expect(await main(["suggest", "--config", config])).toBe(2);
    expect(text(error)).toContain("igir failed with exit code 3");
  });

  test("a newer igir major prints the warning and continues", async () => {
    const { base, config } = collection();
    const next = write(join(base, "next-igir"), '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "igir v6.1.0"; exit 0; fi\nwhile [ $# -gt 0 ]; do if [ "$1" = "--report-output" ]; then echo "DAT Name,Game Name,Status,ROM Files" > "$2"; fi; shift; done\n');
    chmodSync(next, 0o755);
    write(config, `games = "Games"\nigir = ["${next}"]\n`);
    expect(await main(["suggest", "--config", config])).toBe(0);
    expect(text(log)).toContain("warning: igir 6.1.0 is newer than the tested major version 5");
  });

  test("unpack needs no config", async () => {
    const folder = tmpDir();
    write(join(folder, "Set.zip"), makeZip({ "g.zip": makeZip({ "g.gba": "rom" }) }));
    expect(await main(["unpack", folder])).toBe(0);
    expect(existsSync(join(folder, "Set", "g.zip"))).toBe(true);
    expect(await main(["unpack"])).toBe(2);
  });
});
