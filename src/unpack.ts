// Unpack "zip of zips" set archives one level, so igir can read the game zips inside.
// igir cannot scan archives inside archives. A full-set download such as
// "Nintendo - Game Boy Advance.zip" that holds one zip per game must be unpacked first.
//
// For every top-level .zip in the folder whose entries are all .zip or .7z files:
// extract it into <folder>/<zip name without extension>/ (skipped if that folder exists).
// The outer zip is kept. Delete it yourself after sort has moved the games.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { cmp, UserError } from "./util.ts";
import { zipEntries, zipRead } from "./zip.ts";

export type UnpackResult = { unpacked: number; skipped: number; lines: string[] };

const isArchiveName = (name: string): boolean => /\.(zip|7z)$/i.test(name);

/** Unpack every set archive of a folder. Returns the counts and the lines to print. */
export const unpackSets = (folder: string): UnpackResult => {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UserError(`unpack: not a folder: ${folder}`);
  const zips = readdirSync(folder)
    .filter((name) => name.endsWith(".zip"))
    .sort(cmp);
  return zips.reduce<UnpackResult>(
    (result, zipName) => {
      const name = basename(zipName, ".zip");
      const skip = (why: string): UnpackResult => ({ ...result, skipped: result.skipped + 1, lines: [...result.lines, `skip (${why}): ${name}`] });
      const zipPath = join(folder, zipName);
      const entries = (zipEntries(zipPath) ?? []).filter((entry) => !entry.isDir);
      if (entries.length === 0) return skip("empty");
      const nested = entries.filter((entry) => isArchiveName(entry.name)).length;
      if (nested !== entries.length) return skip(`not a set of archives, ${nested}/${entries.length} entries are archives`);
      const dest = join(folder, name);
      if (existsSync(dest)) return skip("folder exists");
      // The inner folder level is dropped: every game zip lands directly in dest.
      const names = entries.map((entry) => basename(entry.name));
      const repeated = names.find((entryName, i) => names.indexOf(entryName) !== i);
      if (repeated !== undefined) return skip(`two entries are named ${repeated}, unpack this set by hand`);
      // Write into a .part folder and rename it at the end, so a stopped run never leaves half a set under the final name.
      const part = `${dest}.part`;
      rmSync(part, { recursive: true, force: true });
      mkdirSync(part, { recursive: true });
      entries.forEach((entry) => writeFileSync(join(part, basename(entry.name)), zipRead(zipPath, entry)));
      renameSync(part, dest);
      return { ...result, unpacked: result.unpacked + 1, lines: [...result.lines, `unpack ${entries.length} archives: ${name} -> ${dest}/`] };
    },
    { unpacked: 0, skipped: 0, lines: [] },
  );
};
