// Integration check with a real igir: build a tiny collection in a temp folder, then run
// sort and suggest through the CLI and check where the files went.
// Not part of `bun test`: it downloads igir. Usage: bun test/integration/run.ts '["bunx","--bun","igir@latest"]'

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

const igir = process.argv[2] ?? '["bunx", "--bun", "igir@latest"]';
const base = mkdtempSync(join(tmpdir(), "igir-curate-integration-"));
const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
const rom = (name: string): Buffer => Buffer.from(`integration ROM: ${name}`);
const crc = (name: string): string => (crc32(rom(name)) >>> 0).toString(16).padStart(8, "0");
const game = (name: string, cloneof = ""): string =>
  `\t<game name="${name}"${cloneof ? ` cloneof="${cloneof}"` : ""}>\n\t\t<description>${name}</description>\n\t\t<rom name="${name}.gb" size="${rom(name).length}" crc="${crc(name)}"/>\n\t</game>\n`;

mkdirSync(join(base, "dats", "No-Intro"), { recursive: true });
mkdirSync(join(base, "Incoming"), { recursive: true });
mkdirSync(join(base, "Games"));
writeFileSync(
  join(base, "dats", "No-Intro", "gb.dat"),
  `<?xml version="1.0"?>\n<datafile>\n\t<header>\n\t\t<name>Nintendo - Game Boy</name>\n\t\t<description>Nintendo - Game Boy</description>\n\t\t<version>1</version>\n\t</header>\n` +
    game("Tetris (World) (Rev 1)") + game("Tetris (World)", "Tetris (World) (Rev 1)") + game("Kirby (USA)") + game("Kirby (Europe)", "Kirby (USA)") +
    "</datafile>\n",
);
for (const name of ["Tetris (World) (Rev 1)", "Tetris (World)", "Kirby (USA)"]) writeFileSync(join(base, "Incoming", `${name}.gb`), rom(name));
writeFileSync(join(base, "Incoming", "not a rom.txt"), "stays here");
writeFileSync(join(base, "config.toml"), `games = "Games"\nigir = ${igir}\n`);

const run = (...args: string[]): string => {
  const result = Bun.spawnSync({ cmd: ["bun", cli, ...args, "--config", join(base, "config.toml")], cwd: base, stdout: "pipe", stderr: "pipe" });
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  console.log(`\n$ igir-curate ${args.join(" ")}\n${output}`);
  if (result.exitCode !== 0) throw new Error(`exit code ${result.exitCode}`);
  return output;
};
const check = (what: string, ok: boolean): void => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
};

try {
  const sorted = run("sort", join(base, "Incoming"));
  const gb = join(base, "Games", "GB");
  const dups = join(base, "Games", "_duplicates", "GB");
  check("the preferred Tetris is filed as a zip", existsSync(join(gb, "Tetris (World) (Rev 1).zip")));
  check("the older Tetris moved to _duplicates", existsSync(join(dups, "Tetris (World).zip")) && !existsSync(join(gb, "Tetris (World).zip")));
  check("Kirby (USA) is filed", existsSync(join(gb, "Kirby (USA).zip")));
  check("the unmatched file stays in Incoming", existsSync(join(base, "Incoming", "not a rom.txt")));
  check("the matched files left Incoming", readdirSync(join(base, "Incoming")).length === 1);
  check("the run suggests Kirby (Europe) by the region rule", sorted.includes("better  Kirby (Europe)") && sorted.includes("rule 4: region: Europe before USA"));
  const again = run("suggest");
  check("a second run has nothing to move", again.includes("dedupe: skipped") && again.includes("better  Kirby (Europe)"));
  check("the igir version is printed", /igir: .*\(v\d+\.\d+\.\d+\)/.test(sorted));
} finally {
  rmSync(base, { recursive: true, force: true });
}
