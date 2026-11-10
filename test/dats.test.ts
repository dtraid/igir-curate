import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join, relative } from "node:path";
import type { Config } from "../src/config.ts";
import { datFiles, parseGames } from "../src/datfile.ts";
import {
  boardFor,
  detachClones,
  dropOlderCopies,
  folderFor,
  folderName,
  loadBoards,
  loadFolders,
  loadPlatforms,
  missingPlatforms,
  outputPath,
  platformNames,
  prepareDats,
  PrepareError,
  sanitize,
  scanAll,
  scanPack,
  SKIP_EXCLUDED,
  SKIP_OLDER,
  SKIP_PLATFORM,
  tableLines,
} from "../src/dats.ts";
import { jsRegex } from "../src/util.ts";
import { makeZip, testConfig, tmpDir, write } from "./helpers.ts";

const FOLDERS = new Map([
  ["Nintendo - Super Nintendo Entertainment System", "SNES"],
  ["Nintendo - Nintendo 64", "N64"],
  ["Nintendo - Nintendo 3DS", "3DS"],
  ["Nintendo - Game Boy Advance", "GBA"],
  ["Nintendo - Game Boy Advance (e-Reader)", "e-READER"],
  ["Nintendo - Wii", "Wii"],
  ["Sega - Mega Drive - Genesis", "SMD"],
]);
const FOLDERS_TSV = [...FOLDERS].map(([name, folder]) => `${name}\t${folder}\n`).join("");
const EXCLUDE = "/encrypted|headerless|^(unofficial|non-redump) - /i";
const VERSION = "20260101-000000";

const datXml = (name: string, version = VERSION): string =>
  `<?xml version="1.0"?>\n<datafile>\n\t<header>\n\t\t<name>${name.replace(/&/g, "&amp;")}</name>\n\t\t<description>${name.replace(/&/g, "&amp;")}</description>\n` +
  `\t\t<version>${version}</version>\n\t</header>\n\t<game name="g"><rom name="g.bin" size="1" crc="00000000"/></game>\n</datafile>\n`;

const makePack = (zipPath: string, names: string[], version = VERSION): string =>
  write(zipPath, makeZip({ ...Object.fromEntries(names.map((name) => [`No-Intro/${name} (${version}).dat`, datXml(name, version)])), "readme.txt": "not a dat" }, true));

type Tables = { folders?: string; platforms?: string; boards?: string; separate?: string };

/** A config in a temp folder with its own tables. `nointroExclude` replaces the cartridges exclude regex. */
const setup = (tables: Tables, nointroExclude = EXCLUDE): { base: string; config: Config; table: (name: keyof Tables) => string } => {
  const base = tmpDir();
  const table = (name: keyof Tables): string => join(base, "tables", `${name}.tsv`);
  write(table("folders"), tables.folders ?? FOLDERS_TSV);
  write(table("platforms"), tables.platforms ?? "");
  write(table("boards"), tables.boards ?? "");
  write(table("separate"), tables.separate ?? "");
  return { base, config: testConfig(base, { tables: "tables", pass: { cartridges: { dat_name_exclude: nointroExclude } } }), table };
};

const dats = (config: Config): string[] => datFiles(config.processed).map((path) => relative(config.processed, path));
const gamesIn = (path: string): string[] => parseGames(readFileSync(path, "utf8")).map((game) => game.name);
const cloneParents = (path: string): Record<string, string> => Object.fromEntries(parseGames(readFileSync(path, "utf8")).map((game) => [game.name, game.cloneof]));
const stampSummary = (config: Config): string => (JSON.parse(readFileSync(join(config.processed, ".stamp.json"), "utf8")) as { summary: string }).summary;

describe("folderFor", () => {
  test("an exact entry wins and (Parent-Clone) is dropped", () => {
    expect(folderFor("Nintendo - Game Boy Advance (e-Reader) (Parent-Clone)", FOLDERS)).toBe("e-READER");
    expect(folderFor("Nintendo - Super Nintendo Entertainment System", FOLDERS)).toBe("SNES");
  });

  test("variants merge into the platform folder", () => {
    expect(folderFor("Nintendo - Nintendo 3DS (Digital) (CDN) (Parent-Clone)", FOLDERS)).toBe("3DS");
    expect(folderFor("Nintendo - Nintendo 3DS (Decrypted) (Parent-Clone)", FOLDERS)).toBe("3DS");
    expect(folderFor("Nintendo - Nintendo 64 (BigEndian) (Parent-Clone)", FOLDERS)).toBe("N64");
    expect(folderFor("Nintendo - Game Boy Advance (Multiboot) (Parent-Clone)", FOLDERS)).toBe("GBA");
    expect(folderFor("Nintendo - Wii (Digital) (CDN) (Parent-Clone)", FOLDERS)).toBe("Wii");
    expect(folderFor("Nintendo - Wii", FOLDERS)).toBe("Wii");
  });

  test("no entry is null", () => {
    expect(folderFor("ACT - Apricot PC Xi (Parent-Clone)", FOLDERS)).toBeNull();
    expect(folderFor("Sega - Mega Drive (Parent-Clone)", FOLDERS)).toBeNull();
  });

  test("folderName falls back to the full name", () => {
    expect(folderName("ACT - Apricot PC Xi (Parent-Clone)", FOLDERS)).toEqual({ folder: "ACT - Apricot PC Xi", mapped: false });
    expect(folderName("Sega - Mega Drive - Genesis (Parent-Clone)", FOLDERS)).toEqual({ folder: "SMD", mapped: true });
  });

  test("sanitize", () => {
    expect(sanitize("A/B\\C ")).toBe("A_B_C");
    expect(() => sanitize(" . ")).toThrow(PrepareError);
  });
});

describe("tables", () => {
  const table = (text: string): string => write(join(tmpDir(), "table.tsv"), text);

  test("folders skip comments and strip cells", () => {
    expect(Object.fromEntries(loadFolders(table("# comment\n\nNintendo - Game Boy\tGB\n  Sega - Game Gear \t GG \n")))).toEqual({ "Nintendo - Game Boy": "GB", "Sega - Game Gear": "GG" });
  });

  test("a line without a tab is an error", () => {
    expect(() => loadFolders(table("Nintendo - Game Boy GB\n"))).toThrow(/table\.tsv:1: expected 2 tab-separated values/);
  });

  test("a duplicate folder entry is an error", () => {
    expect(() => loadFolders(table("Nintendo - Game Boy\tGB\nNintendo - Game Boy\tGameBoy\n"))).toThrow(PrepareError);
  });

  test("platforms with an optional code", () => {
    const platforms = loadPlatforms(table("No-Intro\tNintendo - Game Boy\nRedump\tNintendo - Wii\twii\n"));
    expect(platforms).toEqual([
      { source: "No-Intro", name: "Nintendo - Game Boy", code: "" },
      { source: "Redump", name: "Nintendo - Wii", code: "wii" },
    ]);
    expect([...platformNames(platforms)].map(([source, names]) => [source, [...names]])).toEqual([
      ["No-Intro", ["Nintendo - Game Boy"]],
      ["Redump", ["Nintendo - Wii"]],
    ]);
  });

  test("the shipped tables load", () => {
    const { tables } = testConfig(tmpDir());
    expect(loadFolders(tables.folders).get("Nintendo - Game Boy Advance")).toBe("GBA");
    expect(loadPlatforms(tables.platforms).length).toBeGreaterThan(20);
    expect(loadBoards(tables.boards).at(-1)).toEqual({ driver: "*", datName: "FinalBurn Neo - Arcade Games" });
  });
});

describe("jsRegex", () => {
  test("slashes and the i flag", () => {
    const regex = jsRegex(EXCLUDE);
    expect(regex.test("Nintendo - Nintendo DS (Encrypted) (Parent-Clone)")).toBe(true);
    expect(regex.test("Non-Redump - Sony - PlayStation (Parent-Clone)")).toBe(true);
    expect(regex.test("Nintendo - Nintendo DS (Decrypted) (Parent-Clone)")).toBe(false);
  });

  test("a plain pattern is case-sensitive", () => {
    expect(jsRegex("encrypted").test("Encrypted")).toBe(false);
  });
});

describe("packs", () => {
  const NAMES = [
    "Nintendo - Super Nintendo Entertainment System (Parent-Clone)",
    "Nintendo - Nintendo 3DS (Digital) (CDN) (Parent-Clone)",
    "Nintendo - Nintendo 3DS (Decrypted) (Parent-Clone)",
    "Nintendo - Nintendo DS (Encrypted) (Parent-Clone)",
    "ACT - Apricot PC Xi (Parent-Clone)",
    "Nintendo - Game & Watch (Parent-Clone)",
  ] as const;
  const [SNES, CDN_3DS, DEC_3DS, ENC_DS, APRICOT, GAME_WATCH] = NAMES;
  const ALL_PLATFORMS =
    "No-Intro\tNintendo - Super Nintendo Entertainment System\nNo-Intro\tNintendo - Nintendo 3DS (Digital) (CDN)\nNo-Intro\tNintendo - Nintendo 3DS (Decrypted)\n" +
    "No-Intro\tNintendo - Nintendo DS (Encrypted)\nNo-Intro\tACT - Apricot PC Xi\nNo-Intro\tNintendo - Game & Watch\nRedump\tNintendo - Wii\twii\n";
  const SNES_FILE = `No-Intro/SNES/${SNES} (${VERSION}).dat`;

  const packSetup = (platforms = ALL_PLATFORMS) => {
    const s = setup({ platforms });
    const src = join(s.config.dats, "No-Intro");
    makePack(join(src, "No-Intro Love Pack (PC) (2026-11-02).zip"), [...NAMES]);
    write(join(s.config.dats, "Redump", "Nintendo - Wii - Datfile (1).zip"), makeZip({ "Nintendo - Wii - Datfile (1).dat": datXml("Nintendo - Wii", "2026-11-02 17-02-12") }));
    return { ...s, src };
  };

  test("scanPack maps, excludes and falls back", () => {
    const { src } = packSetup();
    const entries = scanPack("No-Intro", src, FOLDERS, jsRegex(EXCLUDE), null);
    const byName = new Map(entries.map((entry) => [entry.datName, entry]));
    expect(entries).toHaveLength(6);
    expect(byName.get(SNES)).toMatchObject({ folder: "SNES", mapped: true, skip: "", version: VERSION });
    expect(byName.get(CDN_3DS)?.folder).toBe("3DS");
    expect(byName.get(DEC_3DS)?.folder).toBe("3DS");
    expect(byName.get(ENC_DS)?.skip).toBe(SKIP_EXCLUDED);
    expect(byName.get(APRICOT)).toMatchObject({ folder: "ACT - Apricot PC Xi", mapped: false });
    expect(byName.get(GAME_WATCH)?.folder).toBe("Nintendo - Game & Watch");
    const snes = byName.get(SNES);
    if (!snes) throw new Error("no SNES entry");
    expect(outputPath(snes)).toBe(SNES_FILE);
  });

  test("scanPack with a platform whitelist", () => {
    const { src } = packSetup();
    const wanted = new Set(["Nintendo - Super Nintendo Entertainment System", "Nintendo - Nintendo 3DS (Decrypted)", "Nintendo - Game Boy"]);
    const entries = scanPack("No-Intro", src, FOLDERS, jsRegex(EXCLUDE), wanted);
    expect(entries.filter((entry) => !entry.skip).map((entry) => entry.datName).sort()).toEqual([DEC_3DS, SNES]);
    expect(entries.find((entry) => entry.datName === CDN_3DS)?.skip).toBe(SKIP_PLATFORM);
    const missing = missingPlatforms(entries, new Map([["No-Intro", wanted], ["Redump", new Set(["Nintendo - Wii"])]]));
    expect(Object.fromEntries(missing)).toEqual({ "No-Intro": ["Nintendo - Game Boy"], Redump: ["Nintendo - Wii"] });
  });

  test("prepareDats unpacks variants into one folder and skips excluded DATs", () => {
    const { config } = packSetup();
    prepareDats(config);
    expect(dats(config)).toEqual([
      `No-Intro/3DS/${DEC_3DS} (${VERSION}).dat`,
      `No-Intro/3DS/${CDN_3DS} (${VERSION}).dat`,
      `No-Intro/ACT - Apricot PC Xi/${APRICOT} (${VERSION}).dat`,
      `No-Intro/Nintendo - Game & Watch/${GAME_WATCH} (${VERSION}).dat`,
      SNES_FILE,
      "Redump/Wii/Nintendo - Wii - Datfile (1).dat",
    ]);
    expect(readFileSync(join(config.processed, SNES_FILE), "utf8")).toContain(`<name>${SNES}</name>`);
    expect(stampSummary(config)).toBe("No-Intro 5, Redump 1");
  });

  test("only the listed DATs are unpacked, and a table change unpacks again", () => {
    const { config, table } = packSetup("No-Intro\tNintendo - Super Nintendo Entertainment System\nNo-Intro\tNintendo - Game Boy\nRedump\tNintendo - Wii\twii\n");
    const lines = prepareDats(config);
    expect(dats(config)).toEqual([SNES_FILE, "Redump/Wii/Nintendo - Wii - Datfile (1).dat"]);
    expect(lines.join("\n")).toContain("dats: missing No-Intro DAT for 'Nintendo - Game Boy'");
    const marker = write(join(config.processed, "No-Intro", "SNES", "marker"), "x");
    expect(prepareDats(config)[0]).toStartWith("dats: up to date in ");
    expect(existsSync(marker)).toBe(true); // an unchanged whitelist must not unpack again
    appendFileSync(table("platforms"), "No-Intro\tACT - Apricot PC Xi\n");
    prepareDats(config);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(config.processed, "No-Intro", "ACT - Apricot PC Xi"))).toBe(true);
  });

  test("a plain .dat file in a pack folder, and the newer file wins on the same version", () => {
    const { config, table } = packSetup();
    const fbneo = join(config.dats, "FBNeo");
    write(join(fbneo, "FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-11-04).dat"), datXml("FinalBurn Neo - Neo Geo Games", "1.0.0.03"));
    appendFileSync(table("folders"), "FinalBurn Neo - Neo Geo Games\tNEOGEO\n");
    appendFileSync(table("platforms"), "FBNeo\tFinalBurn Neo - Neo Geo Games\n");
    prepareDats(config);
    expect(dats(config)).toContain("FBNeo/NEOGEO/FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-11-04).dat");
    expect(stampSummary(config)).toBe("No-Intro 5, Redump 1, FBNeo 1");
    const newer = write(join(fbneo, "FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-12-01).dat"), datXml("FinalBurn Neo - Neo Geo Games", "1.0.0.03"));
    const later = new Date(Date.now() + 100_000);
    utimesSync(newer, later, later);
    prepareDats(config);
    expect(dats(config).filter((path) => path.startsWith("FBNeo/"))).toEqual(["FBNeo/NEOGEO/FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-12-01).dat"]);
  });

  test("an empty or missing pack folder is allowed and does not force a rebuild", () => {
    const { config } = packSetup();
    prepareDats(config);
    expect(existsSync(join(config.processed, "FBNeo"))).toBe(true);
    const marker = write(join(config.processed, "FBNeo", "marker"), "x");
    prepareDats(config);
    expect(existsSync(marker)).toBe(true);
  });

  test("the newest version of a DAT wins across zips", () => {
    const { config, src } = packSetup();
    makePack(join(src, `${SNES} (20260301-000000).zip`), [SNES], "20260301-000000");
    const entries = dropOlderCopies(scanPack("No-Intro", src, FOLDERS, null, null));
    const snes = entries.filter((entry) => entry.datName === SNES).map((entry) => [entry.version, entry.skip]);
    expect(snes.sort()).toEqual([
      [VERSION, SKIP_OLDER],
      ["20260301-000000", ""],
    ]);
    prepareDats(config);
    expect(dats(config).filter((path) => path.includes("/SNES/"))).toEqual([`No-Intro/SNES/${SNES} (20260301-000000).dat`]);
  });

  test("a second run is a no-op until the folders table changes", () => {
    const { config, table } = packSetup();
    prepareDats(config);
    const marker = write(join(config.processed, "No-Intro", "SNES", "marker"), "x");
    prepareDats(config);
    expect(existsSync(marker)).toBe(true); // an unchanged input must not unpack again
    appendFileSync(table("folders"), "ACT - Apricot PC Xi\tAPRI\n");
    prepareDats(config);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(config.processed, "No-Intro", "APRI"))).toBe(true);
    expect(existsSync(join(config.processed, "No-Intro", "ACT - Apricot PC Xi"))).toBe(false);
    expect(readdirSync(config.dats).filter((name) => name.startsWith("processed."))).toEqual([]);
  });

  test("force unpacks again", () => {
    const { config } = packSetup();
    prepareDats(config);
    const marker = write(join(config.processed, "No-Intro", "SNES", "marker"), "x");
    prepareDats(config, true);
    expect(existsSync(marker)).toBe(false);
  });

  test("a changed exclude regex unpacks again", () => {
    const { base, config } = packSetup();
    prepareDats(config);
    const marker = write(join(config.processed, "No-Intro", "SNES", "marker"), "x");
    prepareDats(testConfig(base, { tables: "tables", pass: { cartridges: { dat_name_exclude: "/apricot/i" } } }));
    expect(existsSync(marker)).toBe(false);
    expect(dats(config).some((path) => path.includes("Apricot"))).toBe(false);
  });

  test("scanAll writes nothing", () => {
    const { config } = packSetup();
    expect(scanAll(config).entries.filter((entry) => !entry.skip)).toHaveLength(6);
    expect(existsSync(config.processed)).toBe(false);
  });

  test("a pack file that is not a zip stops the run", () => {
    const { config, src } = packSetup();
    write(join(src, "broken.zip"), "not a zip");
    expect(() => prepareDats(config)).toThrow(/broken\.zip is not a zip file/);
  });
});

const ARCADE_DAT = `<?xml version="1.0"?>
<datafile>
\t<header>
\t\t<name>FinalBurn Neo - Arcade Games</name>
\t\t<description>FinalBurn Neo v1.0.0.03 Arcade Games</description>
\t\t<version>1.0.0.03</version>
\t</header>
\t<game isbios="yes" name="neogeo" sourcefile="neogeo/d_neogeo.cpp">
\t\t<description>Neo Geo BIOS</description>
\t\t<rom name="sp-s2.sp1" size="1" crc="00000001"/>
\t</game>
\t<game name="mslug" sourcefile="neogeo/d_neogeo.cpp" romof="neogeo">
\t\t<description>Metal Slug</description>
\t\t<rom name="201-p1.p1" size="1" crc="00000002"/>
\t</game>
\t<game name="mslugx" sourcefile="neogeo/d_neogeo.cpp" cloneof="mslug" romof="mslug">
\t\t<description>Metal Slug X</description>
\t\t<rom name="250-p1.p1" size="1" crc="00000003"/>
\t</game>
\t<game name="ssf2t" sourcefile="capcom/d_cps2.cpp">
\t\t<description>Super Street Fighter II Turbo &amp; more — ü</description>
\t\t<rom name="sfxe.03c" size="1" crc="00000004"/>
\t</game>
\t<game name="sfa3" sourcefile="capcom/d_cps2.cpp">
\t\t<description>Street Fighter Alpha 3</description>
\t\t<rom name="sz3e.03c" size="1" crc="00000005"/>
\t</game>
\t<game name="pacman" sourcefile="pre90s/d_pacman.cpp">
\t\t<description>Pac-Man</description>
\t\t<rom name="pacman.6e" size="1" crc="00000006"/>
\t</game>
</datafile>
`;

describe("boards", () => {
  const SNES = "Nintendo - Super Nintendo Entertainment System (Parent-Clone)";
  const BOARDS = "# comment\nneogeo/d_neogeo.cpp\tFinalBurn Neo - Neo Geo Games\n*\tFinalBurn Neo - Arcade Games\n";
  const NEOGEO_FILE = "FBNeo/NEOGEO/FinalBurn Neo - Neo Geo Games.dat";
  const ARCADE_FILE = "FBNeo/ARCADE/FinalBurn Neo - Arcade Games.dat";

  const boardSetup = (boards = BOARDS) => {
    const s = setup({
      folders: "Nintendo - Super Nintendo Entertainment System\tSNES\nFinalBurn Neo - Neo Geo Games\tNEOGEO\nFinalBurn Neo - Arcade Games\tARCADE\nFinalBurn Neo - CPS2 Games\tCPS2\n",
      platforms: "No-Intro\tNintendo - Super Nintendo Entertainment System\nFBNeo\tFinalBurn Neo - Arcade Games\tFinalBurn Neo (ClrMame Pro XML, Arcade only).dat\n",
      boards,
    });
    makePack(join(s.config.dats, "No-Intro", "No-Intro Love Pack (PC) (2026-11-02).zip"), [SNES]);
    const fbneo = join(s.config.dats, "FBNeo");
    write(join(fbneo, "FinalBurn Neo (ClrMame Pro XML, Arcade only) (2026-11-07).dat"), ARCADE_DAT);
    return { ...s, fbneo };
  };

  test("boardFor: the first match wins, globs work", () => {
    const { table } = boardSetup();
    const boards = loadBoards(table("boards"));
    expect(boards.map((board) => board.driver)).toEqual(["neogeo/d_neogeo.cpp", "*"]);
    expect(boardFor("neogeo/d_neogeo.cpp", boards)?.datName).toBe("FinalBurn Neo - Neo Geo Games");
    expect(boardFor("capcom/d_cps2.cpp", boards)?.datName).toBe("FinalBurn Neo - Arcade Games");
    const cps2 = [{ driver: "capcom/d_cps2*.cpp", datName: "FinalBurn Neo - CPS2 Games" }];
    expect(boardFor("capcom/d_cps2_custom.cpp", cps2)?.datName).toBe("FinalBurn Neo - CPS2 Games");
    expect(boardFor("capcom/d_cps1.cpp", cps2)).toBeNull();
  });

  test("scan marks DATs with sourcefile as splittable", () => {
    const { config, fbneo } = boardSetup();
    const entries = [...scanPack("FBNeo", fbneo, new Map(), null, null), ...scanPack("No-Intro", join(config.dats, "No-Intro"), new Map(), null, null)];
    expect(Object.fromEntries(entries.map((entry) => [entry.datName, entry.splittable]))).toEqual({ "FinalBurn Neo - Arcade Games": true, [SNES]: false });
  });

  test("the split writes one DAT per board and leaves other DATs alone", () => {
    const { config } = boardSetup();
    const output = prepareDats(config).join("\n");
    expect(dats(config)).toEqual([ARCADE_FILE, NEOGEO_FILE, `No-Intro/SNES/${SNES} (${VERSION}).dat`]);
    const neogeo = join(config.processed, NEOGEO_FILE);
    const arcade = join(config.processed, ARCADE_FILE);
    expect(gamesIn(neogeo)).toEqual(["neogeo", "mslug", "mslugx"]); // the BIOS and the clone family stay together
    expect(gamesIn(arcade)).toEqual(["ssf2t", "sfa3", "pacman"]);
    const neogeoText = readFileSync(neogeo, "utf8");
    expect(neogeoText).toContain("<name>FinalBurn Neo - Neo Geo Games</name>\n\t\t<description>FinalBurn Neo - Neo Geo Games</description>\n\t\t<version>1.0.0.03</version>");
    expect(readFileSync(arcade, "utf8")).toContain("<name>FinalBurn Neo - Arcade Games</name>");
    expect(readFileSync(arcade, "utf8")).toContain("Super Street Fighter II Turbo &amp; more — ü"); // game text is copied byte for byte
    expect(readFileSync(join(config.processed, `No-Intro/SNES/${SNES} (${VERSION}).dat`), "utf8")).toContain(`<name>${SNES}</name>`);
    expect(stampSummary(config)).toBe("No-Intro 1, FBNeo 2");
    expect(output).not.toContain("warning");
    expect(neogeoText.endsWith("</datafile>\n")).toBe(true);
  });

  test("the folders table lists the split with set counts", () => {
    const { config } = boardSetup();
    const { entries, missing, warnings } = scanAll(config);
    const output = tableLines(entries, missing, warnings).join("\n");
    expect(output).toContain("FBNeo     NEOGEO         FinalBurn Neo - Neo Geo Games  [1.0.0.03]  (3 sets from FinalBurn Neo - Arcade Games)");
    expect(output).toContain("FBNeo     ARCADE         FinalBurn Neo - Arcade Games  [1.0.0.03]  (3 sets from FinalBurn Neo - Arcade Games)");
    expect(output).not.toContain("missing:");
    expect(existsSync(config.processed)).toBe(false);
  });

  test("rows without a wildcard drop the other boards with a warning", () => {
    const { config } = boardSetup("neogeo/d_neogeo.cpp\tFinalBurn Neo - Neo Geo Games\ncapcom/d_cps2*.cpp\tFinalBurn Neo - CPS2 Games\n");
    const output = prepareDats(config).join("\n");
    expect(dats(config).filter((path) => path.startsWith("FBNeo"))).toEqual(["FBNeo/CPS2/FinalBurn Neo - CPS2 Games.dat", NEOGEO_FILE]);
    expect(gamesIn(join(config.processed, "FBNeo/CPS2/FinalBurn Neo - CPS2 Games.dat"))).toEqual(["ssf2t", "sfa3"]);
    expect(output).toContain("dats: 1 sets of 'FinalBurn Neo - Arcade Games' match no driver in boards.tsv and are not unpacked.");
    expect(output).not.toContain("missing"); // the listed platform is present even though its name is not a board row
  });

  test("a boards table change unpacks again", () => {
    const { config, table } = boardSetup();
    prepareDats(config);
    const marker = write(join(config.processed, "FBNeo", "NEOGEO", "marker"), "x");
    prepareDats(config);
    expect(existsSync(marker)).toBe(true); // an unchanged boards table must not unpack again
    appendFileSync(table("boards"), "capcom/d_cps2*.cpp\tFinalBurn Neo - CPS2 Games\n");
    prepareDats(config);
    expect(existsSync(marker)).toBe(false);
    expect(gamesIn(join(config.processed, ARCADE_FILE))).toEqual(["ssf2t", "sfa3", "pacman"]); // a row after * never matches
  });

  test("the same DAT name from two files keeps one", () => {
    const { config, fbneo, table } = boardSetup();
    write(
      join(fbneo, "FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-11-04).dat"),
      ARCADE_DAT.replace("FinalBurn Neo - Arcade Games", "FinalBurn Neo - Neo Geo Games").replaceAll('sourcefile="capcom/d_cps2.cpp"', 'sourcefile="neogeo/d_neogeo.cpp"'),
    );
    appendFileSync(table("platforms"), "FBNeo\tFinalBurn Neo - Neo Geo Games\tFinalBurn Neo (ClrMame Pro XML, Neogeo only).dat\n");
    prepareDats(config);
    expect(dats(config).filter((path) => path.includes("Neo Geo Games"))).toHaveLength(1);
  });
});

const DS_DAT = `<?xml version="1.0"?>
<datafile>
\t<header>
\t\t<name>Nintendo - Nintendo DS (Decrypted) (Parent-Clone)</name>
\t\t<description>Nintendo - Nintendo DS (Decrypted) (Parent-Clone)</description>
\t\t<version>20260101-000000</version>
\t</header>
\t<game name="Elite Beat Agents (Europe)">
\t\t<rom name="Elite Beat Agents (Europe).nds" size="1" crc="00000001"/>
\t</game>
\t<game name="Elite Beat Agents (USA)" cloneof="Elite Beat Agents (Europe)">
\t\t<rom name="Elite Beat Agents (USA).nds" size="1" crc="00000002"/>
\t</game>
\t<game name="Osu! Tatakae! Ouendan (Japan)" cloneof="Elite Beat Agents (Europe)" id="0001">
\t\t<rom name="Osu! Tatakae! Ouendan (Japan).nds" size="1" crc="00000003"/>
\t</game>
\t<game name="Yoshi Touch &amp; Go (USA)">
\t\t<rom name="Yoshi Touch &amp; Go (USA).nds" size="1" crc="00000004"/>
\t</game>
\t<game name="Yoshi Touch &amp; Go (Europe)" cloneof="Yoshi Touch &amp; Go (USA)">
\t\t<rom name="Yoshi Touch &amp; Go (Europe).nds" size="1" crc="00000005"/>
\t</game>
\t<game name="Pokémon (Europe)" cloneof="Pokémon (USA)">
\t\t<rom name="Pokémon (Europe).nds" size="1" crc="00000006"/>
\t</game>
</datafile>
`;
const DS_LATIN1 = Buffer.from(DS_DAT, "utf8").toString("latin1");

describe("separate", () => {
  const DAT_FILE = "No-Intro/NDS/Nintendo - Nintendo DS (Decrypted) (Parent-Clone) (20260101-000000).dat";
  const DS = "Nintendo - Nintendo DS (Decrypted)";

  const separateSetup = (separate = `# comment\n${DS}\tOsu! Tatakae! Ouendan (Japan)\n`) => {
    const s = setup({ folders: "Nintendo - Nintendo DS\tNDS\n", platforms: `No-Intro\t${DS}\n`, separate });
    write(join(s.config.dats, "No-Intro", "No-Intro Love Pack (PC) (2026-11-02).zip"), makeZip({ "No-Intro/Nintendo - Nintendo DS (Decrypted) (Parent-Clone) (20260101-000000).dat": DS_DAT }, true));
    return s;
  };

  test("detachClones removes only the listed cloneof", () => {
    const { text, detached, parents } = detachClones(DS_LATIN1, new Set(["Osu! Tatakae! Ouendan (Japan)"]));
    expect([[...detached], [...parents]]).toEqual([["Osu! Tatakae! Ouendan (Japan)"], []]);
    expect(text).toContain('<game name="Osu! Tatakae! Ouendan (Japan)" id="0001">'); // the other attributes stay
    expect(text).toContain('<game name="Elite Beat Agents (USA)" cloneof="Elite Beat Agents (Europe)">');
    expect(text.split("cloneof=").length - 1).toBe(3);
  });

  test("detachClones reads entities and non-ASCII names, and reports a parent", () => {
    const { text, detached, parents } = detachClones(DS_LATIN1, new Set(["Yoshi Touch & Go (Europe)", "Elite Beat Agents (Europe)", "Pokémon (Europe)"]));
    expect([...detached].sort()).toEqual(["Pokémon (Europe)", "Yoshi Touch & Go (Europe)"]);
    expect([...parents]).toEqual(["Elite Beat Agents (Europe)"]);
    expect(text).toContain('<game name="Yoshi Touch &amp; Go (Europe)">');
    expect(Buffer.from(text, "latin1").toString("utf8")).toContain('<game name="Pokémon (Europe)">');
  });

  test("the DAT is written without the cloneof, every other byte is unchanged", () => {
    const { config } = separateSetup();
    const { entries, missing, warnings } = scanAll(config);
    expect(tableLines(entries, missing, warnings).join("\n")).toContain("(1 clone(s) made separate games)");
    const output = prepareDats(config).join("\n");
    const written = readFileSync(join(config.processed, DAT_FILE), "utf8");
    const parents = cloneParents(join(config.processed, DAT_FILE));
    expect(parents["Osu! Tatakae! Ouendan (Japan)"]).toBe("");
    expect(parents["Elite Beat Agents (USA)"]).toBe("Elite Beat Agents (Europe)");
    expect(parents["Yoshi Touch & Go (Europe)"]).toBe("Yoshi Touch & Go (USA)");
    expect(written).toBe(DS_DAT.replace(' cloneof="Elite Beat Agents (Europe)" id="0001"', ' id="0001"'));
    expect(output).not.toContain("warning");
  });

  test("a separate table change unpacks again", () => {
    const { config, table } = separateSetup();
    prepareDats(config);
    const marker = write(join(config.processed, "No-Intro", "NDS", "marker"), "x");
    prepareDats(config);
    expect(existsSync(marker)).toBe(true); // an unchanged separate table must not unpack again
    appendFileSync(table("separate"), `${DS}\tYoshi Touch & Go (Europe)\n`);
    prepareDats(config);
    expect(existsSync(marker)).toBe(false);
    expect(cloneParents(join(config.processed, DAT_FILE))["Yoshi Touch & Go (Europe)"]).toBe("");
  });

  test("an unknown game, a parent and an unknown DAT warn, and the DAT is still written", () => {
    const { config } = separateSetup(`${DS}\tOsu! Tatakae! Ouendan (Japn)\n${DS}\tElite Beat Agents (Europe)\nNintendo - Game Boy\tTetris (World)\n`);
    const output = prepareDats(config).join("\n");
    expect(output).toContain(`dats: separate.tsv: 'Osu! Tatakae! Ouendan (Japn)' is not in '${DS} (Parent-Clone)'`);
    expect(output).toContain(`dats: separate.tsv: 'Elite Beat Agents (Europe)' in '${DS} (Parent-Clone)' has no cloneof`);
    expect(output).toContain("dats: separate.tsv: 'Nintendo - Game Boy' is not a DAT in use");
    expect(cloneParents(join(config.processed, DAT_FILE))["Osu! Tatakae! Ouendan (Japan)"]).toBe("Elite Beat Agents (Europe)");
  });
});
