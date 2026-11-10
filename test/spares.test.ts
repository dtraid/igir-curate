import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { extrasFromWinners } from "../src/curate.ts";
import { classify, type Entry, fileCrcs, isExact, isSafeToDelete, nameIndex, type Owned, planSpares, type Unmatched, unmatchedFiles, verdict } from "../src/spares.ts";
import { crcHex, zipEntries, zipIsSound, zipRead } from "../src/zip.ts";
import { makeZip, tmpDir, write, writeCsv } from "./helpers.ts";

const DAT = "Nintendo - Game Boy Advance (Parent-Clone)";
const GOOD = Buffer.from("GOOD ROM".repeat(100));
const BAD = Buffer.from("BAD ROM!".repeat(100));
const GOOD_CRC = crcHex(crc32(GOOD));

const setup = () => {
  const root = tmpDir();
  const games = join(root, "Games");
  const dat = write(
    join(root, "gba.dat"),
    `<?xml version="1.0"?><datafile><header><name>${DAT}</name></header>` +
      `<game name="Foo (USA)"><rom name="Foo (USA).gba" size="${GOOD.length}" crc="${GOOD_CRC}"/></game>` +
      '<game name="Two Disc (USA)"><rom name="Two Disc (USA) (Track 1).bin" crc="11111111"/><rom name="Two Disc (USA) (Track 2).bin" crc="22222222"/></game>' +
      "</datafile>",
  );
  return {
    root,
    games,
    index: nameIndex(new Map([[DAT, dat]])),
    filedZip: write(join(games, "GBA", "Foo (USA).zip"), makeZip({ "Foo (USA).gba": GOOD })),
    loose: write(join(games, "Foo (USA).gba"), GOOD),
    bad: write(join(games, "bad", "Foo (USA).zip"), makeZip({ "Foo (USA).gba": BAD })),
    withExtra: write(join(games, "extra", "Foo (USA).zip"), makeZip({ "Foo (USA).gba": GOOD, "Vimm's Lair.txt": "hi" })),
    unrelated: write(join(games, "Something Else.zip"), makeZip({ "Something Else.gba": BAD })),
  };
};

const ownedBy = (file: string): Owned => new Map([[DAT, new Map([["Foo (USA)", [file]]])]]);
const folders = new Map([[DAT, "GBA"]]);
const must = (u: Unmatched | null): Unmatched => {
  if (u === null) throw new Error("expected a classified file");
  return u;
};

describe("zip reader", () => {
  test("lists members and reads stored and deflated data", () => {
    for (const deflate of [false, true]) {
      const zip = makeZip({ "a/Foo (USA).gba": GOOD, "ünï.txt": "hi" }, deflate);
      const entries = zipEntries(zip) ?? [];
      expect(entries.map((entry) => entry.name)).toEqual(["a/Foo (USA).gba", "ünï.txt"]);
      expect(crcHex(entries[0]?.crc ?? 0)).toBe(GOOD_CRC);
      const [first] = entries;
      if (!first) throw new Error("no entry");
      expect(zipRead(zip, first).equals(GOOD)).toBe(true);
    }
  });

  test("a file that is not a zip gives null", () => {
    expect(zipEntries(Buffer.from("not a zip"))).toBeNull();
    expect(zipEntries(write(join(tmpDir(), "empty.zip")))).toBeNull();
  });
});

describe("spares", () => {
  test("DAT entries are keyed by game name and ROM stem", () => {
    const { index } = setup();
    expect(index.has("foo (usa)")).toBe(true);
    expect(index.has("two disc (usa) (track 1)")).toBe(true);
    expect([...(index.get("two disc (usa)")?.[0]?.crcs ?? [])].sort()).toEqual(["11111111", "22222222"]);
  });

  test("fileCrcs for a zip and a loose file", () => {
    const { filedZip, loose } = setup();
    expect([...(fileCrcs(filedZip) ?? [])]).toEqual([GOOD_CRC]);
    expect([...(fileCrcs(loose) ?? [])]).toEqual([GOOD_CRC]);
  });

  test("classify kinds", () => {
    const s = setup();
    const owned = ownedBy(s.loose);
    const spare = must(classify(s.filedZip, s.index, owned));
    expect([spare.game, spare.kind, isExact(spare)]).toEqual(["Foo (USA)", "spare", true]);
    expect(verdict(spare)).toContain("spare copy, the same ROM is also at");
    expect(must(classify(s.loose, s.index, new Map())).kind).toBe("good-unused");
    const bad = must(classify(s.bad, s.index, owned));
    expect([bad.kind, verdict(bad)]).toEqual(["bad", "bad dump, the CRC does not match the DAT entry"]);
    const extra = must(classify(s.withExtra, s.index, owned));
    expect([extra.kind, isExact(extra)]).toEqual(["spare", false]);
    expect(verdict(extra)).toContain("extra files");
    expect(classify(s.unrelated, s.index, owned)).toBeNull();
  });

  test("classify a partial match", () => {
    const s = setup();
    const path = write(join(s.games, "Two Disc (USA).zip"), makeZip({ "Two Disc (USA) (Track 1).bin": "x" }));
    const entry: Entry = { datName: "Redump", game: "Two Disc (USA)", crcs: new Set([crcHex(crc32(Buffer.from("x"))), "22222222"]) };
    const result = must(classify(path, new Map([["two disc (usa)", [entry]]]), new Map()));
    expect([result.kind, verdict(result)]).toEqual(["partial", "bad dump, 1 of 2 ROMs match the DAT"]);
  });

  test("unmatched files are UNUSED minus FOUND", () => {
    const s = setup();
    const header = ["DAT Name", "Game Name", "Status", "ROM Files", "Patched"];
    const a = writeCsv(join(s.root, "a.csv"), [header, [DAT, "Foo (USA)", "FOUND", s.loose, "false"], ["", "", "UNUSED", s.filedZip, "false"], ["", "", "UNUSED", "/g/Wii/Game.rvz", "false"]]);
    const b = writeCsv(join(s.root, "b.csv"), [header, ["Wii", "Game", "FOUND", "/g/Wii/Game.rvz", "false"], ["", "", "UNUSED", s.loose, "false"]]);
    expect(unmatchedFiles([a, b])).toEqual([s.filedZip]);
  });

  test("planSpares keeps the filed zip and deletes the loose copy", () => {
    // igir used the loose file and called the filed zip unused, as it does in practice
    const s = setup();
    const actions = planSpares([must(classify(s.filedZip, s.index, ownedBy(s.loose)))], s.games, folders);
    expect(actions).toEqual([{ delete: s.loose, keep: s.filedZip, game: "Foo (USA)", datName: DAT, datCrcs: new Set([GOOD_CRC]) }]);
  });

  test("planSpares deletes the unmatched file when the filed copy was used", () => {
    const s = setup();
    const actions = planSpares([must(classify(s.loose, s.index, ownedBy(s.filedZip)))], s.games, folders);
    expect(actions.map((action) => [action.delete, action.keep])).toEqual([[s.loose, s.filedZip]]);
  });

  test("planSpares skips files with extra members and games not filed yet", () => {
    const s = setup();
    expect(planSpares([must(classify(s.withExtra, s.index, ownedBy(s.filedZip)))], s.games, folders)).toEqual([]);
    const otherLoose = write(join(s.games, "Incoming", "Foo (USA).gba"), GOOD);
    // no copy in the platform folder: nothing to delete
    expect(planSpares([must(classify(s.loose, s.index, ownedBy(otherLoose)))], s.games, folders)).toEqual([]);
  });

  test("planSpares ignores copies that no longer exist", () => {
    const s = setup();
    const gone = join(s.games, "GBA", "moved away", "Foo (USA).zip");
    // a kept copy that is gone must not be chosen
    expect(planSpares([must(classify(s.loose, s.index, ownedBy(gone)))], s.games, folders)).toEqual([]);
  });

  test("planSpares never touches bad dumps", () => {
    const s = setup();
    expect(planSpares([must(classify(s.bad, s.index, ownedBy(s.filedZip)))], s.games, folders)).toEqual([]);
  });

  test("planSpares ignores a DAT without a folder", () => {
    const s = setup();
    expect(planSpares([must(classify(s.filedZip, s.index, ownedBy(s.loose)))], s.games, new Map())).toEqual([]);
  });
});

/** A zip whose directory states the CRC of GOOD, but whose data is something else. */
const corruptZip = (): Buffer => {
  const zip = makeZip({ "Foo (USA).gba": GOOD });
  zip.write("XXXX", zip.indexOf("GOOD ROM"));
  return zip;
};

describe("spares: one file, two paths, and unproven copies", () => {
  test("a file reached through a folder link is not the spare copy of itself", () => {
    const s = setup();
    symlinkSync(join(s.games, "GBA"), join(s.games, "Alias"));
    const alias = join(s.games, "Alias", "Foo (USA).zip");
    const u: Unmatched = { ...must(classify(alias, s.index, ownedBy(s.filedZip))) };
    expect(u.kind).toBe("spare");
    expect(planSpares([u], s.games, folders)).toEqual([]);
    expect(planSpares([must(classify(s.filedZip, s.index, ownedBy(alias)))], s.games, folders)).toEqual([]);
  });

  test("a link in the platform folder is never the kept copy, and its target is not deleted", () => {
    const s = setup();
    const outside = write(join(s.games, "Incoming", "Foo (USA).zip"), makeZip({ "Foo (USA).gba": GOOD }));
    const emptyGames = join(s.root, "Games2");
    mkdirSync(join(emptyGames, "GBA"), { recursive: true });
    const link = join(emptyGames, "GBA", "Foo (USA).zip");
    symlinkSync(outside, link);
    expect(planSpares([must(classify(outside, s.index, ownedBy(link)))], emptyGames, folders)).toEqual([]);
    expect(planSpares([must(classify(link, s.index, ownedBy(outside)))], emptyGames, folders)).toEqual([]);
  });

  test("another spelling of the path on a case-insensitive disk is the same file", () => {
    const s = setup();
    const variant = join(s.games, "gba", "FOO (USA).ZIP");
    if (!existsSync(variant)) return; // a case-sensitive disk: the spelling names no file
    expect(planSpares([must(classify(variant, s.index, ownedBy(s.filedZip)))], s.games, folders)).toEqual([]);
  });

  test("the file igir used in the platform folder is kept, an unused zip next to it is the spare", () => {
    const s = setup();
    const filedLoose = write(join(s.games, "GBA", "Foo (USA).gba"), GOOD);
    const actions = planSpares([must(classify(s.filedZip, s.index, ownedBy(filedLoose)))], s.games, folders);
    expect(actions.map((action) => [action.delete, action.keep])).toEqual([[s.filedZip, filedLoose]]);
  });

  test("a zip whose data does not match its own CRC is never the kept copy", () => {
    const s = setup();
    write(s.filedZip, corruptZip());
    expect([...(fileCrcs(s.filedZip) ?? [])]).toEqual([GOOD_CRC]); // the directory still looks right
    expect(zipIsSound(s.filedZip, 1 << 20)).toBe(false);
    // igir used the loose file outside the folder, the damaged zip is the only copy in the folder
    expect(planSpares([must(classify(s.filedZip, s.index, ownedBy(s.loose)))], s.games, folders)).toEqual([]);
    expect(planSpares([must(classify(s.loose, s.index, ownedBy(s.filedZip)))], s.games, folders)).toEqual([]);
  });

  test("zipIsSound: a good zip passes, a member above the size limit does not", () => {
    const s = setup();
    expect(zipIsSound(s.filedZip, 1 << 20)).toBe(true);
    expect(zipIsSound(s.filedZip, 10)).toBe(false);
    expect(zipIsSound(s.loose, 1 << 20)).toBe(false);
  });

  test("the last check refuses when the disk changed after the plan", () => {
    const s = setup();
    const [action] = planSpares([must(classify(s.loose, s.index, ownedBy(s.filedZip)))], s.games, folders);
    if (!action) throw new Error("expected one action");
    expect(isSafeToDelete(action)).toBe(true);
    expect(isSafeToDelete({ ...action, delete: action.keep })).toBe(false); // the same file
    write(s.filedZip, corruptZip());
    expect(isSafeToDelete(action)).toBe(false); // the kept copy went bad
    write(s.filedZip, makeZip({ "Foo (USA).gba": BAD }));
    expect(isSafeToDelete(action)).toBe(false); // the kept copy holds another ROM
  });

  test("a loose file with zip end bytes in its data is not read as a zip", () => {
    const s = setup();
    const data = Buffer.concat([GOOD, Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(40, 7)]);
    const path = write(join(s.games, "tricky.gba"), data);
    expect(zipEntries(path)).toBeNull();
    expect([...(fileCrcs(path) ?? [])]).toEqual([crcHex(crc32(data))]);
  });

  test("a zip with a directory that points outside the file is not a zip", () => {
    const zip = makeZip({ "a.bin": "abc" });
    zip.writeUInt32LE(0x7fffffff, zip.length - 22 + 12); // directory size
    expect(zipEntries(zip)).toBeNull();
  });
});

describe("extrasFromWinners", () => {
  const groups = new Map([
    ["Tetris (World) (Rev 1)", "Tetris (World) (Rev 1)"],
    ["Tetris (World)", "Tetris (World) (Rev 1)"],
    ["Tetris (Japan)", "Tetris (World) (Rev 1)"],
    ["Kirby (USA)", "Kirby (USA)"],
    ["Kirby (Europe)", "Kirby (USA)"],
  ]);
  const owned = (...names: string[]): Map<string, string[]> => new Map(names.map((name) => [name, ["/x"]]));

  test("an owned winner decides its group", () => {
    const winners = new Map([
      ["Tetris (World) (Rev 1)", "FOUND"],
      ["Kirby (USA)", "FOUND"],
    ]);
    expect(extrasFromWinners(owned("Tetris (World) (Rev 1)", "Tetris (World)", "Kirby (USA)"), groups, winners)).toEqual({ extras: ["Tetris (World)"], needsOwnedRun: false });
  });

  test("an unowned winner needs the owned-only run", () => {
    const winners = new Map([
      ["Tetris (World) (Rev 1)", "MISSING"],
      ["Kirby (USA)", "FOUND"],
    ]);
    expect(extrasFromWinners(owned("Tetris (World)", "Tetris (Japan)", "Kirby (USA)", "Kirby (Europe)"), groups, winners)).toEqual({ extras: ["Kirby (Europe)"], needsOwnedRun: true });
  });

  test("single owned versions need nothing", () => {
    const winners = new Map([
      ["Tetris (World) (Rev 1)", "MISSING"],
      ["Kirby (USA)", "MISSING"],
    ]);
    expect(extrasFromWinners(owned("Tetris (World)", "Kirby (Europe)"), groups, winners)).toEqual({ extras: [], needsOwnedRun: false });
  });
});
