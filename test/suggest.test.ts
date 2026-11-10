import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { profilePrefs, rereleaseRegex } from "../src/rules.ts";
import {
  explain,
  isRetail,
  nameLanguages,
  nameRegions,
  parseGroups,
  planSuggestions,
  preferring,
  replacedWinner,
  reportStatus,
  revision,
  RULES,
  type Suggestion,
  suggestionLines,
  withoutRegexTiers,
} from "../src/suggest.ts";
import { testConfig, tmpDir, write, writeCsv } from "./helpers.ts";

const config = testConfig(tmpDir());
const profile = (name: string): string[] => {
  const found = config.profiles.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no profile ${name}`);
  return profilePrefs(found, config.rules);
};
const USA_FIRST = profile("usa-first");
const EUROPE_FIRST = profile("europe-first");

const PC_DAT = `<?xml version="1.0"?>
<datafile>
  <header><name>Nintendo - Game Boy (Parent-Clone)</name></header>
  <game name="Tetris (World) (Rev 1)"><rom name="t.gb" size="1" crc="00000001"/></game>
  <game name="Tetris (World)" cloneof="Tetris (World) (Rev 1)"><rom name="t0.gb" size="1" crc="00000002"/></game>
  <game name="Tetris (Japan) (En)" cloneof="Tetris (World) (Rev 1)"><rom name="tj.gb" size="1" crc="00000003"/></game>
  <game name="Kirby's Dream Land (USA, Europe)"><rom name="k.gb" size="1" crc="00000004"/></game>
</datafile>
`;

const REDUMP_DAT = `<?xml version="1.0"?>
<datafile>
  <header><name>Nintendo - Wii</name></header>
  <game name="Mario Kart Wii (USA) (En,Fr,Es)"><rom name="m.iso" size="1" crc="00000001"/></game>
  <game name="Mario Kart Wii (Europe, Australia) (En,Fr,De,Es,It)"><rom name="me.iso" size="1" crc="00000002"/></game>
</datafile>
`;

describe("parseGroups", () => {
  test("cloneof groups", () => {
    const { groups, hasCloneof } = parseGroups(write(join(tmpDir(), "gb.dat"), PC_DAT));
    expect(hasCloneof).toBe(true);
    expect(Object.fromEntries(groups)).toEqual({
      "Tetris (World) (Rev 1)": "Tetris (World) (Rev 1)",
      "Tetris (World)": "Tetris (World) (Rev 1)",
      "Tetris (Japan) (En)": "Tetris (World) (Rev 1)",
      "Kirby's Dream Land (USA, Europe)": "Kirby's Dream Land (USA, Europe)",
    });
  });

  test("a DAT without cloneof", () => {
    const { groups, hasCloneof } = parseGroups(write(join(tmpDir(), "wii.dat"), REDUMP_DAT));
    expect(hasCloneof).toBe(false);
    expect(groups.size).toBe(2);
  });

  test("names with XML entities are decoded, machines count as games", () => {
    const dat = '<datafile><machine name="Mario &amp; Luigi (USA)" cloneof="Mario &amp; Luigi (Europe)"><rom name="m.bin" crc="AABBCCDD"/></machine></datafile>';
    const { groups } = parseGroups(write(join(tmpDir(), "m.dat"), dat));
    expect(Object.fromEntries(groups)).toEqual({ "Mario & Luigi (USA)": "Mario & Luigi (Europe)" });
  });
});

describe("reportStatus", () => {
  test("FOUND and MISSING rows", () => {
    const path = writeCsv(join(tmpDir(), "r.csv"), [
      ["DAT Name", "Game Name", "Status", "ROM Files", "Patched"],
      ["GB", "A (USA)", "FOUND", "/g/a.zip", "false"],
      ["GB", "B (USA)", "MISSING", "", "false"],
      ["", "", "UNUSED", "/g/junk.bin", "false"],
    ]);
    const status = reportStatus(path);
    expect([...status.keys()]).toEqual(["GB"]);
    expect(Object.fromEntries(status.get("GB") ?? [])).toEqual({ "A (USA)": "FOUND", "B (USA)": "MISSING" });
  });
});

describe("preference lists", () => {
  test("withoutRegexTiers drops both regex tiers", () => {
    const prefs = withoutRegexTiers(USA_FIRST);
    expect(prefs).not.toContain("--prefer-game-regex");
    expect(prefs).not.toContain("--prefer-rom-regex");
    expect(prefs).not.toContain(rereleaseRegex(config.rules.modernTags, config.rules));
    expect(prefs).not.toContain(rereleaseRegex(config.rules.classicTags, config.rules));
    expect(prefs.slice(0, 3)).toEqual(["--single", "--prefer-language", "EN"]);
  });

  test("preferring one game makes it the only regex", () => {
    const prefs = preferring(EUROPE_FIRST, "Tetris (World) (Rev 1)");
    expect(prefs.slice(0, 3)).toEqual(["--single", "--prefer-game-regex", "/^Tetris \\(World\\) \\(Rev 1\\)$/"]);
    expect(prefs.filter((item) => item === "--prefer-game-regex")).toHaveLength(1);
    expect(prefs).not.toContain("--prefer-rom-regex");
    expect(prefs).toContain("EN,ES");
  });

  test("replacedWinner names the one winner that disappeared", () => {
    expect(replacedWinner(new Set(["A", "B"]), new Set(["A", "C"]))).toBe("B");
    expect(replacedWinner(new Set(["A", "B"]), new Set(["A", "B"]))).toBeNull();
    expect(replacedWinner(new Set(["A", "B"]), new Set(["C"]))).toBeNull();
  });
});

describe("planSuggestions", () => {
  const groups = new Map([
    ["Tetris (World) (Rev 1)", "Tetris (World) (Rev 1)"],
    ["Tetris (World)", "Tetris (World) (Rev 1)"],
    ["Tetris (Japan) (En)", "Tetris (World) (Rev 1)"],
    ["Kirby's Dream Land (USA, Europe)", "Kirby's Dream Land (USA, Europe)"],
  ]);
  const DAT = "Nintendo - Game Boy (Parent-Clone)";

  test("an owned clone with an unowned winner is a suggestion", () => {
    const owned = new Map([
      ["Tetris (World)", ["/g/GB/Tetris (World).zip"]],
      ["Kirby's Dream Land (USA, Europe)", ["/g/GB/k.zip"]],
    ]);
    const winners = new Map([
      ["Tetris (World) (Rev 1)", "MISSING"],
      ["Kirby's Dream Land (USA, Europe)", "FOUND"],
    ]);
    expect(planSuggestions(DAT, "GB", owned, groups, winners, EUROPE_FIRST)).toEqual([
      { datName: DAT, folder: "GB", ownedGame: "Tetris (World)", ownedFiles: ["/g/GB/Tetris (World).zip"], betterGame: "Tetris (World) (Rev 1)", betterOwned: false, reason: "rule 5: revision: 1 is newer than 0" },
    ]);
  });

  test("an owned winner marks betterOwned", () => {
    const owned = new Map([
      ["Tetris (World)", ["/a"]],
      ["Tetris (World) (Rev 1)", ["/b"]],
    ]);
    const result = planSuggestions(DAT, "GB", owned, groups, new Map([["Tetris (World) (Rev 1)", "FOUND"]]), EUROPE_FIRST);
    expect(result.map((s) => [s.ownedGame, s.betterGame, s.betterOwned])).toEqual([["Tetris (World)", "Tetris (World) (Rev 1)", true]]);
  });

  test("a game unknown to the groups is its own group", () => {
    const owned = new Map([["New Game (USA)", ["/n"]]]);
    expect(planSuggestions(DAT, "GB", owned, groups, new Map([["New Game (USA)", "FOUND"]]), EUROPE_FIRST)).toEqual([]);
    expect(planSuggestions(DAT, "GB", owned, groups, new Map(), EUROPE_FIRST)).toEqual([]);
  });
});

describe("name parsing", () => {
  test("regions", () => {
    expect(nameRegions("Mario Kart Wii (Europe, Australia) (En,Fr,De,Es,It)")).toEqual(["EUR", "AUS"]);
    expect(nameRegions("Donkey Kong (Japan, USA) (En) (SGB Enhanced)")).toEqual(["JPN", "USA"]);
    expect(nameRegions("Tetris (World) (Rev 1)")).toEqual(["WORLD"]);
    expect(nameRegions("Game (Rev 1)")).toEqual([]);
  });

  test("languages from the tag or the region", () => {
    expect(nameLanguages("Zelda (Europe) (En,Fr,De,Es,It)")).toEqual(["EN", "FR", "DE", "ES", "IT"]);
    expect(nameLanguages("Panel de Pon (World) (Ja) (Rev 1) (Virtual Console, Switch Online)")).toEqual(["JA"]);
    expect(nameLanguages("Castlevania (USA)")).toEqual(["EN"]);
    expect(nameLanguages("Pokemon - Edicion Platino (Spain)")).toEqual(["ES"]);
    expect(nameLanguages("Game (Japan, USA)")).toEqual(["JA", "EN"]);
  });

  test("revision", () => {
    expect(revision("Tetris (World) (Rev 1)")).toBe(1);
    expect(revision("Game (USA) (Rev B)")).toBe(2);
    expect(revision("Game (USA) (v1.2)")).toBe(1.2);
    expect(revision("Game (USA)")).toBe(0);
  });

  test("retail", () => {
    for (const name of ["Game (USA)", "Game (Europe) (En,Fr) (Virtual Console)", "Game (USA) (Rev 1) (SGB Enhanced)"]) expect(isRetail(name), name).toBe(true);
    for (const name of ["Game (USA) (Beta)", "Game (USA) (Proto)", "Game (USA) (Demo)", "Game (USA) (Sample)", "Game (USA) [b]", "Game (USA) (Kiosk Demo)"]) expect(isRetail(name), name).toBe(false);
  });
});

describe("explain", () => {
  test("each rule", () => {
    const rule1 = "rule 1: Switch Online, Nintendo Classics or modern compilation dump of an English release";
    const cases: [string, string, string[], string][] = [
      ["Shantae (USA)", "Shantae (World) (Switch)", EUROPE_FIRST, rule1],
      ["Castlevania - Harmony of Dissonance (Europe)", "Castlevania - Harmony of Dissonance (Europe) (Castlevania Advance Collection)", EUROPE_FIRST, rule1],
      ["Castlevania (Europe) (Virtual Console)", "Castlevania (Europe) (Castlevania Advance Collection)", EUROPE_FIRST, rule1],
      ["Castlevania - Aria of Sorrow (USA)", "Castlevania - Aria of Sorrow (Europe) (En,Fr,De) (Virtual Console)", EUROPE_FIRST, "rule 2: Virtual Console or Classic Mini dump of an English release"],
      ["Panel de Pon (World) (Ja) (Rev 1) (Virtual Console, Switch Online)", "Tetris Attack (USA) (En,Ja)", USA_FIRST, "rule 3: language: En before Ja"],
      ["Legend of Zelda, The - The Minish Cap (USA)", "Legend of Zelda, The - The Minish Cap (Europe) (En,Fr,De,Es,It)", EUROPE_FIRST, "rule 4: region: Europe before USA"],
      ["Donkey Kong (Japan, USA) (En) (SGB Enhanced)", "Donkey Kong (World) (Rev 1) (SGB Enhanced)", EUROPE_FIRST, "rule 4: region: World before Japan, USA"],
      ["Mario Kart Wii (Europe, Australia) (En,Fr,De,Es,It)", "Mario Kart Wii (USA) (En,Fr,Es)", USA_FIRST, "rule 4: region: USA before Europe, Australia"],
      ["Mega Man X (USA) (Mega Man X Collection)", "Mega Man X (World) (En) (Mega Man X Legacy Collection)", USA_FIRST, "rule 4: region: World before USA"],
      ["Super Mario Land 2 (USA, Europe) (Rev 1)", "Super Mario Land 2 (USA, Europe) (Rev 2)", EUROPE_FIRST, "rule 5: revision: 2 is newer than 1"],
      ["Game (USA) (Beta)", "Game (USA)", USA_FIRST, "rule 6: retail release before beta, demo or prototype"],
      ["Game (USA) (Alt)", "Game (USA)", USA_FIRST, `rule 7: ${RULES[7]}`],
    ];
    for (const [owned, better, prefs, expected] of cases) expect(explain(owned, better, prefs), `${owned} / ${better}`).toBe(expected);
  });

  test("a tier that favors the owned game is reported as unclear", () => {
    expect(explain("Game (USA)", "Game (Japan)", USA_FIRST)).toStartWith("unclear: rule 3");
  });

  test("a Japan, USA Virtual Console dump is a rule 2 match and wins on region", () => {
    const owned = "Punch-Out!! (Japan, USA) (En) (Virtual Console)";
    const better = "Punch-Out!! (Europe) (Virtual Console)";
    expect(explain(owned, better, USA_FIRST)).toStartWith("unclear: rule 4");
    expect(explain(better, owned, USA_FIRST)).toStartWith("rule 4: region");
  });
});

describe("suggestionLines", () => {
  const suggestion = (datName: string, ownedGame: string, betterGame: string, betterOwned: boolean, reason: string): Suggestion => ({ datName, folder: datName, ownedGame, ownedFiles: ["/a"], betterGame, betterOwned, reason });
  const SUGGESTIONS = [
    suggestion("GBA", "Zelda (USA)", "Zelda (Europe) (En,Fr,De,Es,It)", false, "rule 4: region: Europe before USA"),
    suggestion("SMD", "Bloodlines (USA, Europe) (Switch Online)", "Bloodlines (USA) (Castlevania Anniversary Collection)", false, `rule 7: ${RULES[7]}`),
    suggestion("GBA", "Owned both (USA)", "Owned both (Europe)", true, "rule 4: region: Europe before USA"),
  ];
  const labels = new Map([
    ["GBA", new Set(["europe-first"])],
    ["SMD", new Set(["usa-first"])],
  ]);
  const output = (showTies?: boolean): string => suggestionLines(SUGGESTIONS, labels, showTies).join("\n");

  test("--ties lists ties, and better versions you own are not listed", () => {
    const text = output(true);
    expect(text).toContain("== GBA (europe-first)");
    expect(text).toContain("why     rule 4: region: Europe before USA");
    expect(text).toContain("== SMD (usa-first)");
    expect(text).toContain("   tie     Bloodlines (USA) (Castlevania Anniversary Collection)");
    expect(text).toContain("   better  Zelda (Europe) (En,Fr,De,Es,It)");
    expect(text).not.toContain("better  Bloodlines");
    expect(text).toContain("why     rule 7: same rank on every rule, a tie");
    expect(text).not.toContain("Owned both");
    expect(text).not.toContain("tie with another version");
  });

  test("ties are hidden by default", () => {
    const text = output();
    expect(text).not.toContain("Bloodlines");
    expect(text).not.toContain("== SMD");
    expect(text).not.toContain("A 'tie' line");
    expect(text).toContain("   better  Zelda (Europe) (En,Fr,De,Es,It)");
    expect(text).toContain("1 owned game(s) tie with another version on every rule");
    expect(text).toContain("Add --ties to list them");
  });

  test("showTies false matches the default", () => {
    expect(output(false)).not.toContain("Bloodlines");
  });
});
