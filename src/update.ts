// Download the newest DATs for the systems in platforms.tsv.
//
// Redump: http://redump.org/datfile/<code>/ serves the zip of a system. A guest
// gets an older zip than a logged-in user, and some systems (Wii U) have no guest
// download at all. The new zip replaces the older zip of the same system. A stored
// zip that is as new as the served one stays.
//
// FBNeo: the libretro/FBNeo repository on GitHub holds one .dat per system. The
// version inside never changes, so the content is compared and a dated copy is
// kept when it changed.
//
// No-Intro: not automated. DAT-o-MATIC has no stable download URL, and it bans a
// network that sends an unexpected request. Download the Daily P/C XML pack from
// https://datomatic.no-intro.org/ by hand and put the zip in the No-Intro folder.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, parse } from "node:path";
import type { Config } from "./config.ts";
import { datHeader, type DatHeader, readHead } from "./datfile.ts";
import { loadPlatforms, packFiles, type Platform } from "./dats.ts";
import { isoDate, UserError } from "./util.ts";
import { zipEntries, zipRead } from "./zip.ts";

export const REDUMP_URL = "http://redump.org/datfile/{code}/";
export const FBNEO_URL = "https://raw.githubusercontent.com/libretro/FBNeo/master/dats/{file}";
const USER_AGENT = "igir-curate";

export type Download = { body: Buffer; filename: string };
export type Fetch = (url: string) => Promise<Download>;

/** Percent-encode a URL path part, parentheses and other sub-delimiters included. */
const quote = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** One download failed. The stored files are untouched. */
export class UpdateError extends UserError {}

/** The file name in a Content-Disposition header, without any path. */
export const filenameFromDisposition = (value: string | null, fallback: string): string => {
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/.exec(value ?? "");
  const name = match ? basename(decodeURIComponent((match[1] ?? "").trim()).replace(/\\/g, "/")) : "";
  return name || fallback;
};

/** GET a URL. Returns the body and the file name the server suggested. */
export const httpFetch: Fetch = async (url) => {
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new UpdateError(`${url}: HTTP ${response.status}`);
  const fallback = `${basename(url.replace(/\/+$/, ""))}.zip`;
  return { body: Buffer.from(await response.arrayBuffer()), filename: filenameFromDisposition(response.headers.get("Content-Disposition"), fallback) };
};

/** The name and version of the first DAT inside a zip (a path or bytes). */
export const zipDatHeader = (source: string | Buffer): DatHeader => {
  const entries = zipEntries(source);
  if (entries === null) {
    const looksLikeHtml = typeof source !== "string" && source.subarray(0, 2048).toString("latin1").toLowerCase().includes("<html");
    throw new UpdateError(looksLikeHtml ? "the server sent a web page, not a zip: the code in platforms.tsv may be wrong, or this DAT needs a login" : "not a zip file");
  }
  const header = entries
    .filter((entry) => !entry.isDir && /\.(dat|xml)$/i.test(entry.name))
    .map((entry) => datHeader(zipRead(source, entry)))
    .find((found) => found !== null);
  if (!header) throw new UpdateError("the zip holds no DAT");
  return header;
};

export type Stored = { path: string; name: string; version: string };

/** Every zip and .dat file in a folder that holds a DAT, with the DAT name and version. */
export const storedDats = (datDir: string): Stored[] =>
  packFiles(datDir).flatMap((path) => {
    try {
      const header = path.toLowerCase().endsWith(".dat") ? datHeader(readHead(path)) : zipDatHeader(path);
      return header ? [{ path, ...header }] : [];
    } catch {
      return [];
    }
  });

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Write through a .part file, so a broken download never leaves a half file under the final name. */
const writeWhole = (dest: string, body: Buffer): void => {
  writeFileSync(`${dest}.part`, body);
  renameSync(`${dest}.part`, dest);
};

/** Download one FBNeo DAT. Returns a one-line result. */
export const updateFbneo = async (platform: Platform, datDir: string, fetchFn: Fetch = httpFetch, today: string = isoDate()): Promise<string> => {
  if (!platform.code) throw new UpdateError(`${platform.name}: no FBNeo file name in platforms.tsv`);
  const url = FBNEO_URL.replace("{file}", quote(platform.code));
  const { body } = await fetchFn(url);
  const header = datHeader(body);
  if (header === null) throw new UpdateError(`${url} did not serve a DAT`);
  if (header.name !== platform.name) throw new UpdateError(`${url} served the DAT '${header.name}', expected '${platform.name}'`);
  const existing = storedDats(datDir).filter((stored) => stored.name === header.name);
  const first = existing[0];
  if (first && existing.some((stored) => sha256(readFileSync(stored.path)) === sha256(body))) return `${header.name}: up to date (${basename(first.path)})`;
  const dest = join(datDir, `${parse(platform.code).name} (${today}).dat`);
  writeWhole(dest, body);
  existing.filter((stored) => stored.path !== dest).forEach((stored) => rmSync(stored.path));
  return `${header.name}: ${first ? `replaced ${basename(first.path)}` : "new"} -> ${basename(dest)}`;
};

/** Download one Redump system. Returns a one-line result. */
export const updateRedump = async (platform: Platform, datDir: string, fetchFn: Fetch = httpFetch): Promise<string> => {
  if (!platform.code) throw new UpdateError(`${platform.name}: no Redump code in platforms.tsv`);
  const url = REDUMP_URL.replace("{code}", platform.code);
  const { body, filename } = await fetchFn(url);
  const { name, version } = zipDatHeader(body);
  if (name !== platform.name) throw new UpdateError(`${url} served the DAT '${name}', expected '${platform.name}'`);
  const existing = storedDats(datDir).filter((stored) => stored.name === name);
  const newestStored = existing.map((stored) => stored.version).reduce((newest, stored) => (stored > newest ? stored : newest), "");
  if (newestStored >= version) return `${name}: up to date (stored ${newestStored}, server ${version})`;
  const dest = join(datDir, filename.toLowerCase().endsWith(".zip") ? filename : `${filename}.zip`);
  writeWhole(dest, body);
  existing.filter((stored) => stored.path !== dest).forEach((stored) => rmSync(stored.path));
  return `${name}: ${newestStored || "none"} -> ${version} (${basename(dest)})`;
};

/** One line per stored DAT file of a source. */
export const storedLines = (label: string, datDir: string): string[] => {
  const files = packFiles(datDir);
  if (files.length === 0) return [`${label}: no DAT file in ${datDir}`];
  return files.map((file) => `${label}: ${basename(file)} (modified ${isoDate(statSync(file).mtime)})`);
};

const UPDATERS = { redump: updateRedump, fbneo: updateFbneo } as const;

/** The update-dats command. Returns the exit code. */
export const updateDats = async (config: Config, checkOnly: boolean, fetchFn: Fetch = httpFetch): Promise<number> => {
  const platforms = loadPlatforms(config.tables.platforms);
  const sources = [...new Map(config.passes.map((pass) => [pass.source, pass])).values()];
  const dirOf = (source: string): string => join(config.dats, source);
  if (checkOnly) {
    sources.flatMap((pass) => storedLines(pass.source, dirOf(pass.source))).forEach((line) => console.log(line));
    return 0;
  }
  let errors = 0;
  for (const pass of sources) {
    const listed = platforms.filter((platform) => platform.source === pass.source);
    if (pass.update === "") {
      if (listed.length === 0) continue;
      console.log(`${pass.source}: ${listed.length} systems listed. The download is manual: put the DAT pack (zip or .dat) in ${dirOf(pass.source)}`);
      if (pass.source === "No-Intro") console.log("No-Intro: get the Daily P/C XML pack from https://datomatic.no-intro.org/ in a browser. Do not script it: the site bans guessed URLs.");
      storedLines(pass.source, dirOf(pass.source)).forEach((line) => console.log(line));
      continue;
    }
    for (const platform of listed) {
      if (!platform.code) {
        console.log(`${pass.source}: ${platform.name}: no download code in platforms.tsv, download it by hand`);
        continue;
      }
      if (!existsSync(dirOf(pass.source))) mkdirSync(dirOf(pass.source), { recursive: true });
      try {
        console.log(`${pass.source}: ${await UPDATERS[pass.update](platform, dirOf(pass.source), fetchFn)}`);
      } catch (error) {
        errors += 1;
        console.error(`error: ${pass.source} ${platform.name}: ${(error as Error).message}`);
      }
    }
  }
  return errors > 0 ? 1 : 0;
};
