import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { indexDats } from "../src/datfile.ts";
import { DedupeError, destination, ownedPatterns, parseReport, plan, uniquePath } from "../src/dedupe.ts";
import { anyRereleaseRegex, preferencesFor, profilePrefs, rereleaseRegex } from "../src/rules.ts";
import { jsEscape } from "../src/util.ts";
import { testConfig, tmpDir, write, writeCsv } from "./helpers.ts";

const config = testConfig(tmpDir());
const [cartridges, , arcade] = config.passes;
if (!cartridges || !arcade) throw new Error("the default config must have three passes");
const MODERN = rereleaseRegex(config.rules.modernTags, config.rules);
const CLASSIC = rereleaseRegex(config.rules.classicTags, config.rules);
const compile = (source: string): RegExp => {
  expect(source.startsWith("/") && source.endsWith("/")).toBe(true); // no flags: the match must stay case-sensitive
  return new RegExp(source.slice(1, -1));
};

describe("jsEscape", () => {
  test("escapes regex specials only", () => {
    expect(jsEscape("Kirby's Dream Land (USA, Europe)")).toBe("Kirby's Dream Land \\(USA, Europe\\)");
    expect(jsEscape("Dr. Mario [b]")).toBe("Dr\\. Mario \\[b\\]");
    expect(jsEscape("Mario & Luigi - 2+1")).toBe("Mario & Luigi - 2\\+1");
  });

  test("owned patterns are anchored, one per line", () => {
    expect(ownedPatterns(["A (USA)", "B"])).toBe("^A \\(USA\\)$\n^B$\n");
  });
});

describe("parseReport", () => {
  test("FOUND rows grouped by DAT with pipe-joined files", () => {
    const path = writeCsv(join(tmpDir(), "r.csv"), [
      ["DAT Name", "Game Name", "Status", "ROM Files", "Patched"],
      ["Nintendo - SNES", "Game A (USA, Europe)", "FOUND", "/g/snes/a.zip", "false"],
      ["Nintendo - SNES", "Game B (USA)", "MISSING", "", "false"],
      ["Nintendo - GC", "Disc Game (USA)", "FOUND", "/g/gc/d1.rvz|/g/gc/d2.rvz|/g/gc/d1.rvz", "false"],
      ["", "", "UNUSED", "/g/junk.bin", "false"],
    ]);
    const result = parseReport(path);
    expect(Object.fromEntries(result.get("Nintendo - SNES") ?? [])).toEqual({ "Game A (USA, Europe)": ["/g/snes/a.zip"] });
    expect(Object.fromEntries(result.get("Nintendo - GC") ?? [])).toEqual({ "Disc Game (USA)": ["/g/gc/d1.rvz", "/g/gc/d2.rvz"] });
    expect(result.has("")).toBe(false);
  });

  test("a report without a needed column stops with a clear error", () => {
    const path = writeCsv(join(tmpDir(), "r.csv"), [
      ["DAT", "Game", "State"],
      ["Nintendo - SNES", "Game A", "FOUND"],
    ]);
    expect(() => parseReport(path)).toThrow(/no column 'DAT Name', 'Game Name', 'Status', 'ROM Files'.*Pin a tested version/);
  });
});

describe("plan", () => {
  const owned = new Map([
    ["X (USA)", ["/a"]],
    ["X (Europe)", ["/b"]],
    ["Y (Japan)", ["/c"]],
  ]);

  test("extras are owned minus winners", () => {
    expect(plan(owned, new Set(["X (USA)", "Y (Japan)"]))).toEqual(["X (Europe)"]);
  });

  test("no winner is an error", () => {
    expect(() => plan(owned, new Set())).toThrow(DedupeError);
  });

  test("an unknown winner is an error", () => {
    expect(() => plan(owned, new Set(["X (USA)", "Z (World)"]))).toThrow(DedupeError);
  });
});

describe("destination", () => {
  const games = "/Volumes/Disk/Games";
  const dups = `${games}/_duplicates`;

  test("file in the DAT folder", () => {
    expect(destination(`${games}/SNES/Game (Europe).zip`, games, dups, "SNES")).toBe(`${dups}/SNES/Game (Europe).zip`);
  });

  test("keeps the game subfolder", () => {
    expect(destination(`${games}/GC/Game (Europe)/Game (Europe) (Disc 1).rvz`, games, dups, "GC")).toBe(`${dups}/GC/Game (Europe)/Game (Europe) (Disc 1).rvz`);
  });

  test("file outside the DAT folder uses the base name", () => {
    expect(destination("/Volumes/Disk/Incoming/Game (Europe).zip", games, dups, "SNES")).toBe(`${dups}/SNES/Game (Europe).zip`);
  });

  test("folder with qualifiers", () => {
    expect(destination(`${games}/DSi (Digital) (CDN)/g.zip`, games, dups, "DSi (Digital) (CDN)")).toBe(`${dups}/DSi (Digital) (CDN)/g.zip`);
  });
});

describe("uniquePath", () => {
  test("appends (1), (2) when the destination exists", () => {
    const dir = tmpDir();
    expect(uniquePath(join(dir, "g.zip"))).toBe(join(dir, "g.zip"));
    write(join(dir, "g.zip"));
    expect(uniquePath(join(dir, "g.zip"))).toBe(join(dir, "g (1).zip"));
    write(join(dir, "g (1).zip"));
    expect(uniquePath(join(dir, "g.zip"))).toBe(join(dir, "g (2).zip"));
  });
});

describe("preferences", () => {
  test("handhelds, GameCube, Wii and Wii U are europe-first", () => {
    for (const name of [
      "Nintendo - Game Boy Advance (Parent-Clone)",
      "Nintendo - Nintendo DS (Decrypted) (Parent-Clone)",
      "Nintendo - Nintendo 3DS (Decrypted) (Parent-Clone)",
      "Sega - Game Gear (Parent-Clone)",
      "Nintendo - GameCube",
      "Nintendo - Nintendo GameCube (Memory Card) (Parent-Clone)",
      "Nintendo - Wii",
      "Nintendo - Wii U",
      "Nintendo - Wii (Digital) (CDN) (Parent-Clone)",
      "Nintendo - Wii U (Digital) (CDN) (Parent-Clone)",
    ]) {
      const { label, prefs } = preferencesFor(name, cartridges, config);
      expect(label).toBe("europe-first");
      expect(prefs).toContain("EUR,WORLD,USA,JPN");
      expect(prefs).toContain("EN,ES");
    }
  });

  test("a pass with rules = false has no rules", () => {
    expect(preferencesFor("FinalBurn Neo - Neo Geo Games", arcade, config)).toEqual({ label: "no rules", prefs: [] });
  });

  test("older home consoles are usa-first", () => {
    for (const name of [
      "Nintendo - Super Nintendo Entertainment System (Parent-Clone)",
      "Sega - Mega Drive - Genesis (Parent-Clone)",
      "Nintendo - Nintendo Entertainment System (Headered) (Parent-Clone)",
      "Nintendo - Nintendo 64 (BigEndian) (Parent-Clone)",
    ]) {
      const { label, prefs } = preferencesFor(name, cartridges, config);
      expect(label).toBe("usa-first");
      expect(prefs).toContain("WORLD,USA,EUR,JPN");
      expect(prefs[prefs.indexOf("--prefer-language") + 1]).toBe("EN");
    }
  });

  test("the default profiles give the igir options the Python scripts used", () => {
    const modern =
      "/\\([^)]*\\b(USA|World|Europe)\\b[^)]*\\)(?! \\((?![^)]*\\bEn\\b)[A-Z][a-z](,[A-Z][a-z])*\\))" +
      ".*(Switch Online|\\(Switch\\)|Collection|Classics|Classic Games|Anthology|Anniversary|Compilation|Museum|Sega Ages|Smash Pack|Evercade|Remastered)/";
    const classic = "/\\([^)]*\\b(USA|World|Europe)\\b[^)]*\\)(?! \\((?![^)]*\\bEn\\b)[A-Z][a-z](,[A-Z][a-z])*\\)).*(Virtual Console|Classic Mini)/";
    const head = ["--single", "--prefer-game-regex", modern, "--prefer-rom-regex", classic];
    const tail = ["--prefer-revision", "newer", "--prefer-retail"];
    expect(preferencesFor("Nintendo - Super Nintendo Entertainment System", cartridges, config).prefs).toEqual([...head, "--prefer-language", "EN", "--prefer-region", "WORLD,USA,EUR,JPN", ...tail]);
    expect(preferencesFor("Nintendo - Game Boy", cartridges, config).prefs).toEqual([...head, "--prefer-language", "EN,ES", "--prefer-region", "EUR,WORLD,USA,JPN", ...tail]);
  });

  test("empty tag lists and profile values leave their options out", () => {
    const rules = { ...config.rules, modernTags: [], classicTags: [] };
    expect(profilePrefs({ name: "p", languages: [], regions: ["USA"], revision: "", retail: false, dats: [] }, rules)).toEqual(["--single", "--prefer-region", "USA"]);
    expect(anyRereleaseRegex(rules)).toBeNull();
  });

  test("a profile of the user claims its DATs before the default", () => {
    const custom = testConfig(tmpDir(), { profile: { "japan-first": { languages: ["JA"], regions: ["JPN"], dats: ["PC Engine"] } } });
    const [pass] = custom.passes;
    if (!pass) throw new Error("no pass");
    expect(preferencesFor("NEC - PC Engine - TurboGrafx-16", pass, custom).label).toBe("japan-first");
    expect(preferencesFor("Nintendo - Game Boy", pass, custom).label).toBe("europe-first");
  });
});

describe("re-release regex", () => {
  test("the modern tier matches Switch Online and compilation dumps", () => {
    const regex = compile(MODERN);
    for (const name of [
      "Donkey Kong Country 2 - Diddy's Kong Quest (USA, Europe) (En,Fr) (Rev 1) (Switch Online)",
      "Super Mario World (USA, Europe) (Virtual Console, Classic Mini, Switch Online)",
      "Pokemon - FireRed Version (USA, Europe) (Rev 10) (Switch)",
      "Shinobi III - Return of the Ninja Master (USA) (Mega Drive Mini, Genesis Mini, Nintendo Classics)",
      "Castlevania - Harmony of Dissonance (Europe) (Castlevania Advance Collection)",
      "Castlevania - Aria of Sorrow (Europe) (En,Fr,De) (Castlevania Advance Collection)",
      "Probotector (World) (Contra Anniversary Collection)",
      "Mega Man Battle Network (USA) (Mega Man Battle Network Legacy Collection)",
      "Teenage Mutant Ninja Turtles (USA) (The Cowabunga Collection)",
      "Columns (World) (Sega Ages)",
      "Dig Dug (World) (Namcot Collection, Namco Museum Archives Vol 1)",
      "Golden Axe (USA) (Rev B) (Sega Smash Pack)",
      "Blaster Master Boy (World) (Evercade)",
      "Castlevania (World) (40th Anniversary)",
      "Aladdin (World) (Disney Classic Games)",
      "Lion King, The (World) (En) (Disney Classic Games)",
      "Shadowgate (World) (8-bit Adventure Anthology - Volume I)",
    ]) {
      expect(regex.test(name), name).toBe(true);
    }
    for (const name of [
      "Donkey Kong Country 2 - Diddy's Kong Quest (USA) (En,Fr) (Rev 1) (Virtual Console)",
      "Super Mario World (USA)",
      "Castlevania - Harmony of Dissonance (Europe)",
      "Panel de Pon (World) (Ja) (Rev 1) (Virtual Console, Switch Online)",
      "Shining Force II - Inishie no Fuuin (Japan) (Switch Online)",
      "Battle Network - Rockman EXE 2 (World) (Ja) (Mega Man Battle Network Legacy Collection)",
      "Wan Nyan Doubutsu Byouin (Akogare Girls Collection) (Japan)",
      "Avenging Spirit (USA, Europe) (Retro-Bit)",
      "Bubsy II (World) (Steam)",
      "Mario Bros. (Europe) (PAL-MC-0, Classic Series)",
      "Super Monaco GP (USA) (En,Ja) (Sega Classic)",
      "Dragon View (USA) (Limited Run Games)",
      "Excitebike (Japan, USA) (En) (Virtual Console, Classic Mini)",
    ]) {
      expect(regex.test(name), name).toBe(false);
    }
  });

  test("a region list with USA, World or Europe anywhere counts", () => {
    const any = anyRereleaseRegex(config.rules);
    if (!any) throw new Error("the default rules have tags");
    for (const [regex, tag] of [
      [compile(MODERN), "Switch Online"],
      [compile(CLASSIC), "Virtual Console"],
      [any, "Virtual Console"],
    ] as const) {
      expect(regex.test(`Punch-Out!! (Japan, USA) (En) (${tag})`)).toBe(true);
      expect(regex.test(`Excitebike (Japan, USA) (En) (${tag}, Classic Mini)`)).toBe(true);
      expect(regex.test(`Wave Race 64 (Europe, Australia) (En,Fr,De) (${tag})`)).toBe(true);
      expect(regex.test(`Punch-Out!! (Japan, USA) (Ja) (${tag})`)).toBe(false); // Japanese text never counts
      expect(regex.test(`Punch-Out!! (Japan, Korea) (En) (${tag})`)).toBe(false); // no USA, World or Europe in the list
    }
  });

  test("the classic tier matches only Virtual Console and Classic Mini dumps", () => {
    const regex = compile(CLASSIC);
    for (const name of [
      "Punch-Out!! (Japan, USA) (En) (Virtual Console)",
      "Donkey Kong Country 2 - Diddy's Kong Quest (USA) (En,Fr) (Rev 1) (Virtual Console)",
      "Super Mario All-Stars (USA) (Virtual Console)",
      "Legend of Zelda, The - Majora's Mask (Europe) (En,Fr,De,Es) (Rev 1) (Wii Virtual Console)",
      "Super Mario World (USA, Europe) (Virtual Console, Classic Mini, Switch Online)",
    ]) {
      expect(regex.test(name), name).toBe(true);
    }
    for (const name of ["Super Mario All-Stars (USA, Europe) (Switch Online)", "Super Mario World (Japan) (Virtual Console)", "Super Mario World (USA)"]) {
      expect(regex.test(name), name).toBe(false);
    }
  });

  test("English re-releases match, others do not", () => {
    const regex = anyRereleaseRegex(config.rules);
    if (!regex) throw new Error("the default rules have tags");
    for (const name of [
      "Super Mario World (USA, Europe) (Virtual Console, Classic Mini, Switch Online)",
      "Donkey Kong Country 2 - Diddy's Kong Quest (USA, Europe) (En,Fr) (Rev 1) (Switch Online)",
      "Super Metroid (USA, Europe) (En,Ja) (Virtual Console, Classic Mini, Switch Online)",
      "Pokemon - FireRed Version (USA, Europe) (Rev 10) (Switch)",
      "Shining Force II (USA, Europe) (Switch Online)",
      "Mario Kart 64 (Europe) (En,Fr,De) (Virtual Console)",
      "Tetris (World) (Rev 1) (Switch Online)",
    ]) {
      expect(regex.test(name), name).toBe(true);
    }
    for (const name of [
      "Panel de Pon (World) (Ja) (Rev 1) (Virtual Console, Switch Online)",
      "Shining Force II - Inishie no Fuuin (Japan) (Switch Online)",
      "Super Mario World (Japan) (Virtual Console)",
      "Super Mario World (USA)",
      "Tetris Attack (USA) (En,Ja)",
      "Super Mario World (Japan) (En) (Arcade)",
      "Super Mario World (Europe) (Rev 1)",
    ]) {
      expect(regex.test(name), name).toBe(false);
    }
  });
});

describe("indexDats", () => {
  test("reads DAT names from the processed folders", () => {
    const base = tmpDir();
    const local = testConfig(base);
    const header = (name: string): string => `<?xml version="1.0"?><datafile><header><name>${name}</name></header></datafile>`;
    const smd = write(join(local.processed, "No-Intro", "SMD", "Sega - Mega Drive - Genesis (Parent-Clone) (20260101-000000).dat"), header("Sega - Mega Drive &amp; Genesis"));
    const wii = write(join(local.processed, "Redump", "Wii", "Nintendo - Wii - Datfile (1).dat"), header("Nintendo - Wii"));
    write(join(local.processed, "No-Intro", "index.txt"), "not a dat");
    const index = indexDats(local);
    expect([...index.keys()]).toEqual(["Sega - Mega Drive & Genesis", "Nintendo - Wii"]);
    expect(index.get("Sega - Mega Drive & Genesis")).toMatchObject({ path: smd, folder: "SMD" });
    expect(index.get("Nintendo - Wii")).toMatchObject({ path: wii, folder: "Wii" });
    expect(index.get("Nintendo - Wii")?.pass.name).toBe("discs");
  });
});
