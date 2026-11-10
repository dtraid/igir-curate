import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Platform } from "../src/dats.ts";
import { type Fetch, filenameFromDisposition, storedDats, updateDats, UpdateError, updateFbneo, updateRedump, zipDatHeader } from "../src/update.ts";
import { makeZip, testConfig, tmpDir, write } from "./helpers.ts";

const redumpZip = (name: string, version: string): Buffer =>
  makeZip({ [`${name} - Datfile (1) (${version}).dat`]: `<datafile><header><name>${name}</name><version>${version}</version></header></datafile>` }, true);

const FBNEO_FILE = "FinalBurn Neo (ClrMame Pro XML, Neogeo only).dat";
const fbneoDat = (extra = ""): Buffer => Buffer.from(`<datafile><header><name>FinalBurn Neo - Neo Geo Games</name><version>1.0.0.03</version></header><game name="mslug"/>${extra}</datafile>`);

/** A fetch that records the URLs and serves one body. */
const fakeFetch = (body: Buffer, filename = "x.dat"): { fetch: Fetch; urls: string[] } => {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      return { body, filename };
    },
  };
};

describe("updateFbneo", () => {
  const NEOGEO: Platform = { source: "FBNeo", name: "FinalBurn Neo - Neo Geo Games", code: FBNEO_FILE };

  test("the first download writes a dated file", async () => {
    const dir = tmpDir();
    const { fetch, urls } = fakeFetch(fbneoDat());
    const message = await updateFbneo(NEOGEO, dir, fetch, "2026-11-04");
    expect(urls).toEqual(["https://raw.githubusercontent.com/libretro/FBNeo/master/dats/FinalBurn%20Neo%20%28ClrMame%20Pro%20XML%2C%20Neogeo%20only%29.dat"]);
    expect(readdirSync(dir)).toEqual(["FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-11-04).dat"]);
    expect(message).toContain("new ->");
  });

  test("the same content is up to date, changed content replaces the file", async () => {
    const dir = tmpDir();
    await updateFbneo(NEOGEO, dir, fakeFetch(fbneoDat()).fetch, "2026-11-04");
    expect(await updateFbneo(NEOGEO, dir, fakeFetch(fbneoDat()).fetch, "2026-12-01")).toContain("up to date");
    expect(readdirSync(dir)).toHaveLength(1);
    await updateFbneo(NEOGEO, dir, fakeFetch(fbneoDat('<game name="mslugx"/>')).fetch, "2026-12-01");
    expect(readdirSync(dir)).toEqual(["FinalBurn Neo (ClrMame Pro XML, Neogeo only) (2026-12-01).dat"]);
  });

  test("a wrong name or a page that is not a DAT writes nothing", async () => {
    const dir = tmpDir();
    await expect(updateFbneo(NEOGEO, dir, fakeFetch(Buffer.from("<html>404</html>")).fetch)).rejects.toThrow(UpdateError);
    await expect(updateFbneo(NEOGEO, dir, fakeFetch(Buffer.from("<datafile><header><name>Other</name></header></datafile>")).fetch)).rejects.toThrow(UpdateError);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("filenameFromDisposition", () => {
  test("quoted file name", () => {
    expect(filenameFromDisposition('attachment; filename="Nintendo - Wii - Datfile (3782) (2026-11-02 17-02-12).zip"', "x.zip")).toBe("Nintendo - Wii - Datfile (3782) (2026-11-02 17-02-12).zip");
  });

  test("unquoted and UTF-8 file names", () => {
    expect(filenameFromDisposition("attachment; filename=wii.zip", "x.zip")).toBe("wii.zip");
    expect(filenameFromDisposition("attachment; filename*=UTF-8''Wii%20U.zip", "x.zip")).toBe("Wii U.zip");
  });

  test("path parts are dropped, and the fallback is used", () => {
    expect(filenameFromDisposition('attachment; filename="../../evil.zip"', "x.zip")).toBe("evil.zip");
    expect(filenameFromDisposition('attachment; filename="..\\\\..\\\\evil.zip"', "x.zip")).toBe("evil.zip");
    expect(filenameFromDisposition(null, "x.zip")).toBe("x.zip");
  });
});

describe("zipDatHeader", () => {
  test("reads the name and version", () => {
    expect(zipDatHeader(redumpZip("Nintendo - Wii", "2026-11-02 17-02-12"))).toEqual({ name: "Nintendo - Wii", version: "2026-11-02 17-02-12" });
  });

  test("a web page in place of a zip names the cause", () => {
    expect(() => zipDatHeader(Buffer.from("<!DOCTYPE html><html><title>redump.org - Error</title></html>"))).toThrow(/web page/);
  });

  test("other garbage is a plain error", () => {
    expect(() => zipDatHeader(Buffer.from("\u0000\u0001garbage"))).toThrow(/not a zip file/);
  });
});

describe("updateRedump", () => {
  const WII: Platform = { source: "Redump", name: "Nintendo - Wii", code: "wii" };
  const OLD_NAME = "Nintendo - Wii - Datfile (3700) (2026-10-01 10-00-00).zip";
  const setup = (): { dir: string; old: string } => {
    const dir = tmpDir();
    return { dir, old: write(join(dir, OLD_NAME), redumpZip("Nintendo - Wii", "2026-10-01 10-00-00")) };
  };
  const serve = (name: string, version: string) => fakeFetch(redumpZip(name, version), `${name} - Datfile (1) (${version}).zip`);

  test("a newer version replaces the old zip", async () => {
    const { dir } = setup();
    const { fetch, urls } = serve("Nintendo - Wii", "2026-11-02 17-02-12");
    const message = await updateRedump(WII, dir, fetch);
    expect(urls).toEqual(["http://redump.org/datfile/wii/"]);
    expect(readdirSync(dir)).toEqual(["Nintendo - Wii - Datfile (1) (2026-11-02 17-02-12).zip"]);
    expect(message).toContain("2026-10-01 10-00-00 -> 2026-11-02 17-02-12");
  });

  test("the same or an older version keeps the stored zip", async () => {
    const { dir } = setup();
    for (const served of ["2026-10-01 10-00-00", "2026-06-13 18-14-01"]) {
      expect(await updateRedump(WII, dir, serve("Nintendo - Wii", served).fetch)).toContain("up to date");
      expect(readdirSync(dir)).toEqual([OLD_NAME]);
    }
  });

  test("a wrong DAT name writes nothing", async () => {
    const { dir } = setup();
    await expect(updateRedump(WII, dir, serve("Nintendo - GameCube", "2026-11-02 17-02-12").fetch)).rejects.toThrow(UpdateError);
    expect(readdirSync(dir)).toEqual([OLD_NAME]);
  });

  test("a missing code is an error", async () => {
    const { dir } = setup();
    await expect(updateRedump({ ...WII, code: "" }, dir, serve("Nintendo - Wii", "2026-11-02 17-02-12").fetch)).rejects.toThrow(UpdateError);
  });

  test("storedDats lists the name and version", () => {
    const { dir, old } = setup();
    expect(storedDats(dir)).toEqual([{ path: old, name: "Nintendo - Wii", version: "2026-10-01 10-00-00" }]);
  });
});

describe("updateDats", () => {
  test("a system without a code and a manual source download nothing", async () => {
    const base = tmpDir();
    write(join(base, "tables", "platforms.tsv"), "Redump\tNintendo - Wii U\nNo-Intro\tNintendo - Game Boy\n");
    const config = testConfig(base, { tables: "tables" });
    const { fetch, urls } = fakeFetch(Buffer.from(""));
    expect(await updateDats(config, false, fetch)).toBe(0);
    expect(urls).toEqual([]);
  });

  test("each listed system with a code is downloaded with the updater of its pass, and a failure gives exit code 1", async () => {
    const base = tmpDir();
    write(join(base, "tables", "platforms.tsv"), `Redump\tNintendo - Wii\twii\nFBNeo\tFinalBurn Neo - Neo Geo Games\t${FBNEO_FILE}\n`);
    const config = testConfig(base, { tables: "tables" });
    const urls: string[] = [];
    const fetch: Fetch = async (url) => {
      urls.push(url);
      return url.includes("redump") ? { body: redumpZip("Nintendo - Wii", "2026-11-02 17-02-12"), filename: "wii.zip" } : { body: fbneoDat(), filename: "x.dat" };
    };
    expect(await updateDats(config, false, fetch)).toBe(0);
    expect(urls).toHaveLength(2);
    expect(readdirSync(join(config.dats, "Redump"))).toEqual(["wii.zip"]);
    expect(readdirSync(join(config.dats, "FBNeo"))).toHaveLength(1);
    const failing: Fetch = async () => ({ body: Buffer.from("<html>login</html>"), filename: "x" });
    expect(await updateDats(config, false, failing)).toBe(1);
  });
});
