# igir-curate

igir-curate sorts a ROM collection with [igir](https://igir.io/) and then curates it. It does three things:

1. **Sort.** It moves every file that matches a DAT into one folder per platform, for example `Games/SNES/`,
   `Games/GBA/` and `Games/NGC/`. Cartridge ROMs follow the No-Intro DATs, disc images follow the Redump DATs,
   and arcade sets follow the FinalBurn Neo DAT.
2. **Dedupe.** When you own two or more versions of a game, it keeps the preferred version and moves the others
   to a `_duplicates` folder. You set the preferences: languages, regions, re-releases.
3. **Suggest.** It lists the games where a better version exists that you do not own, with the rule that
   decides. It also judges the files that matched no DAT: bad dump or spare copy.

igir does the matching and the file moves. igir-curate adds the folder names, the rules, the dedupe step between
versions you own, and the suggestions.

## Quick start

You need [Bun](https://bun.sh/) 1.2 or newer. igir-curate starts igir through `bunx`, so you do not install igir.

1. Install the command:

   ```
   bun add -g github:dtraid/igir-curate
   ```

   If your shell does not find `igir-curate` after this, add Bun's global bin folder to your `PATH`:
   `export PATH="$HOME/.bun/bin:$PATH"`.

2. Make a work folder and write a `config.toml` in it. One line is enough:

   ```toml
   games = "/path/to/Games"
   ```

   Run the commands in this folder. To run them in any folder, set `IGIR_CURATE_CONFIG` to the path of the file.

3. Get the DATs:

   ```
   igir-curate update-dats
   ```

   It downloads the Redump and FinalBurn Neo DATs into `dats/Redump/` and `dats/FBNeo/`. Download the No-Intro
   pack by hand: go to <https://datomatic.no-intro.org/>, select Download, Daily, P/C XML, and put the zip in
   `dats/No-Intro/`.

4. Look at what the run will use. This command changes nothing:

   ```
   igir-curate folders
   ```

5. Sort. Put new files anywhere in `Games`, or name one or more extra folders:

   ```
   igir-curate sort /path/to/Incoming
   ```

To try the tool with no install, put `bunx github:dtraid/igir-curate` in place of `igir-curate`.
In a clone of the repository, `bun src/cli.ts <command>` runs the code as it is, and a `config.toml` in the
clone is found from any folder.

## Commands

| Command | What it does | What it changes |
|---|---|---|
| `sort [DIR ...]` | Runs one igir sort pass per DAT source, then the dedupe step, the suggestions and the unmatched-file check. Matched files from `Games` and each `DIR` move into `Games/<folder>/`. The dedupe step is applied: extra versions move to `_duplicates` and spare copies are deleted. Add `--skip-dedupe` or `--dry-run` to prevent that. | `Games`, reports |
| `sort --only PASS` | Runs one sort pass (`cartridges`, `discs` or `arcade`) and stops. | `Games` |
| `sort --dry-run` | Skips the sort passes and prints the dedupe and spare-copy plans. | reports only |
| `dedupe` | Prints the dedupe and spare-copy plans. With `--apply` it does the moves and deletions. | reports, and `Games` with `--apply` |
| `suggest` | Lists better versions you do not own and judges unmatched files. | reports only |
| `report [DIR ...]` | Writes one igir report CSV per pass. | reports only |
| `folders` | Lists every DAT in use with its folder and version, the config paths and the igir version. | nothing |
| `update-dats` | Downloads the newest Redump and FinalBurn Neo DATs. `--check` lists the stored files. | the `dats` folder |
| `unpack DIR` | Unpacks full-set downloads (one zip that holds one zip per game) one level, into `DIR/<set name>/`. igir cannot read an archive inside an archive. The outer zip stays. A set where two entries have the same file name is skipped. | `DIR` |

Options for `sort`, `dedupe` and `suggest`:

- `--ties` also lists versions that rank the same as yours on every rule.
- `--dat-regex REGEX` limits the dedupe step, the spare-copy deletion and the suggestions to DATs whose name matches a JavaScript regex. The sort passes always use every DAT.
- `--skip-dedupe` and `--skip-suggest` leave a step out.

Every command accepts `--config PATH`. Without it, the tool reads `$IGIR_CURATE_CONFIG`, then `./config.toml`.

## Rules that always apply

- A file that matches no DAT stays where it is. igir-curate never deletes it.
- The tool deletes one kind of file: a spare copy. A spare copy is a file whose content is exactly a ROM that
  already sits in its platform folder. The dedupe step keeps one copy in the platform folder and deletes
  every other identical copy. It does three checks first. The CRC of both files equals the DAT. The two
  paths are two different files on disk. A kept zip was read in full and matches its own CRCs. A zip that holds the ROM
  plus other files is never deleted. A kept zip with a member above 512 MB cannot be read in full, so then
  nothing is deleted.
- The sort passes keep every version you own. One game, one ROM happens in the dedupe step, and only between
  versions you own.
- The dedupe step moves the non-preferred versions to `Games/_duplicates/<folder>/`. No command reads that
  folder. To undo a move, move the file back by hand and run `sort`.
- `suggest`, `report`, `folders`, `dedupe` without `--apply`, and `sort --dry-run` move and delete nothing in
  `Games`. They write reports, igir's cache, and the generated `dats/processed` folder.
- Every sort pass runs `igir move ... test` only. Do not add `report`, `clean` or `playlist` to a sort pass
  through `sort_args`: when `--output` is set, igir walks all of `Games` for those commands and ignores the
  excludes. `clean` would then delete files that igir must not read.

## Configuration

Your `config.toml` holds only the keys you want to change. Every other key comes from
[`config/defaults.toml`](config/defaults.toml), which documents each key.
[`config.example.toml`](config.example.toml) shows the common changes. An unknown key stops the run with an error.

| Key | Default | Meaning |
|---|---|---|
| `games` | none, required | The folder igir sorts in place. |
| `duplicates` | `"_duplicates"` | Subfolder of `games` for the versions that dedupe sets aside. |
| `dats`, `reports`, `cache` | `"dats"`, `"reports"`, `"igir.cache"` | Work folders. A relative path starts at the folder of `config.toml`. |
| `tables` | `""` | A folder with your own copies of the tables (see Tables). |
| `skip_dirs` | `[]` | Paths inside each input folder that igir must not read. `"NSW"` skips a folder. `"WiiU/*"` skips the folders inside `WiiU` and still reads the files directly in it. |
| `skip_files` | `"*.{nsp,nsz,xci,wux}"` | File names igir must not read. |
| `disc_files` | `"*.{iso,rvz,gcz,wia,wud,chd}"` | Disc image names. The cartridge and arcade passes do not checksum them. |
| `igir` | `["bunx", "--bun", "igir@latest"]` | The command that starts igir (see igir version). |
| `[pass.NAME]` | `cartridges`, `discs`, `arcade` | One igir run per pass. Add a table to add a DAT source. |
| `[rules]`, `[profile.NAME]` | see Preferences | The 1G1R preferences. |

Tables merge key by key, so `[pass.discs]` with one key changes only that key. A list replaces the default list.

### igir version

The default command gets the newest igir release on each run: `bunx` asks the npm registry, and uses its cached
copy when there is no network. Each run prints the igir version.

A new igir major version can change options or the report format. The tests of igir-curate ran against igir 5. Three
guards apply:

- A newer major version prints a warning with the line that pins igir: `igir = ["bunx", "--bun", "igir@5"]`.
- When a report misses a column that the tool needs, the run stops before any file moves.
- A weekly test in this repository runs the tool against `igir@latest`.

Other values for the key: `["npx", "--yes", "igir@latest"]` runs igir on Node.js, and `["igir"]` uses your own
install and works offline. igir declares support for Node.js only. On Bun it passed the tests of this
repository (report, zip write, zip read). If an archive format fails on Bun, use the `npx` line.

## Preferences for dedupe and suggestions

The dedupe step and the suggestions ask igir for the best version of each game. igir applies the rules in this
order. The first rule that separates two versions decides.

| Rule | Profile `usa-first`: consoles with 50Hz PAL releases (NES, SNES, Mega Drive, N64, ...) | Profile `europe-first`: handhelds, GameCube, Wii and Wii U |
|---|---|---|
| 1. Modern re-release dump | A Switch Online dump (tagged `Switch Online`, `(Switch)` or `Nintendo Classics`) or a modern compilation dump (`... Collection`, `... Classics`, `Disney Classic Games`, `... Anthology`, `... Anniversary`, `Sega Ages`, `Namco Museum`, `Smash Pack`, `Evercade`, `Remastered`) of an English USA, World or Europe release wins. | Same. |
| 2. Classic re-release dump | A Virtual Console or Classic Mini dump of an English USA, World or Europe release wins. | Same. |
| 3. Language | English | English, then Spanish |
| 4. Region | World, USA, Europe, Japan | Europe, World, USA, Japan |
| 5. Revision | Newer | Newer |
| 6. Retail | Retail before beta, demo, prototype | Same |

These defaults are one collector's choices. The reasons:

- Older home consoles get World and USA first because those releases run at 60Hz. A World release is one ROM
  for every region, so it ranks before USA.
- Handhelds have no 50Hz/60Hz split, and PAL GameCube, Wii and Wii U discs run at 60Hz. There the Europe
  release comes first because it holds several languages.
- The re-release dumps of a Europe game run at 60Hz, so they rank above the cartridge.
- English always ranks above Japanese, re-release or not: Tetris Attack (USA) wins over
  Panel de Pon (World) (Ja) (Switch Online).

To change them, put the keys in your `config.toml`:

```toml
[rules]
classic_tags = []                 # turn rule 2 off

[profile.europe-first]
languages = ["EN", "FR"]          # English, then French

[profile.japan-first]             # a new profile for the DATs it names
languages = ["JA", "EN"]
regions = ["JPN", "USA", "EUR"]
dats = ["PC Engine", "Satellaview"]
```

A profile claims the DATs whose name matches one of its `dats` entries (regex, case ignored). Every other DAT
gets the profile that `[rules] default_profile` names. Languages and regions are igir's codes
(`--prefer-language`, `--prefer-region`).

How the steps use the rules:

- The dedupe step compares only the versions you own.
- The suggestions compare each game you own with every version in its parent/clone group, and list the
  preferred version when you do not own it. The `why` line gives the rule number from the table.
- A version that ranks the same as yours on every rule is a tie (rule 7). igir keeps the parent entry, and
  your copy is as good. The output hides ties and prints their count. `--ties` lists them.
- A DAT without parent/clone info (Redump) gets its groups from igir, and rules 1 and 2 do not apply to it.
- Rules 1 and 2 read the region list of a name. It must hold USA, World or Europe anywhere, so
  `(Japan, USA) (En)` and `(Europe, Australia)` count. A language group right after it must hold `En`.
- Reprints and stores (`Retro-Bit`, `Piko Interactive`, `Limited Run Games`, `Steam`, `GOG`) are not in rule 1.
- A pass with `rules = false` (the arcade pass) is not deduped. Arcade set names carry no region or language.

After the suggestions, the check looks at every file that matched no DAT. It takes the file name, and the
names of the files inside a zip. When a name equals a DAT entry, the check compares the CRC of the file with
the DAT. The verdict is one of three:

- Bad dump: the CRC differs.
- Spare copy: the same ROM is already in `Games`. The dedupe step keeps one copy in the platform folder and
  deletes the others.
- Good dump that igir did not use: run `sort` again.

The check does not read files larger than 512 MB.

## Tables

Four tab-separated tables in [`config/`](config/) say which DATs the tool uses and where the games go. To
change one, copy it to a folder of your own, set `tables = "that folder"` in `config.toml`, and edit the copy.
A table that is not in your folder comes from `config/`. Run `folders` after an edit: it shows the result and
warns about a wrong name.

**`platforms.tsv`: the systems in use.** A line holds the source (`No-Intro`, `Redump` or `FBNeo`, the
`source` of a pass), a tab, and the DAT name. A No-Intro name is the DAT name without ` (Parent-Clone)`. A
Redump line adds a tab and the download code, which is the end of `http://redump.org/datfile/<code>/`. An
FBNeo line adds a tab and the file name in the FBNeo repository. The tool unpacks only the listed DATs, so
igir parses about 30 DATs, not the 240 of the No-Intro pack. A listed system without a DAT gets a warning.

**`folders.tsv`: the folder of each DAT.** A line holds a DAT name, a tab, and a folder. The shipped names are
No-Intro's official abbreviations from <https://wiki.no-intro.org/index.php?title=Systems>. The tool finds the
folder of a DAT in this order:

1. It drops ` (Parent-Clone)` from the DAT name.
2. An exact entry wins: `Nintendo - Game Boy Advance (e-Reader)` gives `e-READER`.
3. Else it drops the trailing `(...)` groups one at a time until an entry matches. All variants of a platform
   then share one folder: `Nintendo - Nintendo DSi (Decrypted)` and `Nintendo - Nintendo DSi (Digital)` both
   give `DSi`. Redump `Nintendo - Wii` and No-Intro `Nintendo - Wii (Digital) (CDN)` share `Wii`.
4. Else the folder is the full DAT name.

To rename a folder, edit the table and run `sort`. igir moves the games into the new folder.

**`boards.tsv`: one folder per arcade board.** The FinalBurn Neo "Arcade only" DAT holds every arcade board in
one file. This table splits it into one DAT per line, by the driver file of each set (the `sourcefile`
attribute, for example `capcom/d_cps2.cpp`). A line holds a driver glob, a tab, and a DAT name. The first
line that matches wins, and `*` matches every driver. The shipped table sends Neo Geo sets to `NEOGEO` and
every other board to `ARCADE`. To give a board its own folder, add a line before the `*` line, and a folder for
its DAT name in `folders.tsv`.

**`separate.tsv`: clones that are different games.** No-Intro groups the versions of a game as a parent and
its clones, and the dedupe step keeps one version per group. Some groups hold two different games:
Osu! Tatakae! Ouendan (Japan) is a clone of Elite Beat Agents (Europe) in the DS DAT. A line holds the DAT
name, a tab, and the game name as written in the DAT. The processed DAT loses the `cloneof` of each listed game, so
igir, the dedupe step and the suggestions treat it as its own game. List the clone, not the parent. If the
dedupe step moved such a game, add its line first, then move the file back.

How it works: before each igir run, the tool unpacks the listed DATs into `dats/processed/<source>/<folder>/`.
igir reads them with `--dir-dat-mirror`, which names the output folder after the folder that holds the DAT.
When the same DAT exists in two files, the newest version wins. The unpack runs again only when a DAT file, a
table or an exclude regex changed. The tool generates `dats/processed`. Delete it to force a rebuild.

## DATs

- `dats/No-Intro/`: the "No-Intro Love Pack (PC)" zip from <https://datomatic.no-intro.org/> (Download,
  Daily, P/C XML). To update, add the new zip. The tool uses the newest copy of each DAT, so an old pack next
  to it does no harm.
- `dats/Redump/`: one zip per system. `update-dats` downloads them and deletes the older zip of the same
  system. A guest download can be months older than a logged-in download, and some systems (Wii U) have no
  guest download. For a current DAT, log in at <http://redump.org/> and download by hand.
- `dats/FBNeo/`: the "Arcade only" `.dat` from <https://github.com/libretro/FBNeo/tree/master/dats>.
  `update-dats` downloads it and keeps a dated copy when the content changed.
- The cartridge pass skips these No-Intro DATs: encrypted, headerless, byteswapped, deprecated, source code,
  unofficial and non-redump (`dat_name_exclude` of `[pass.cartridges]`).
- **Do not script the No-Intro download.** DAT-o-MATIC bans a network that sends a URL it does not expect:
  3 days for the first time, 90 days for a repeat. Use a browser.

## Known limits

- igir reads a zip, but not a zip inside a zip. Run `unpack` on set downloads first.
- Arcade sets keep their short FinalBurn Neo names (`mslug.zip`), which the emulator requires. A clone set
  holds its parent's ROMs too (`--merge-roms nonmerged`), and a BIOS lives in its own zip (`neogeo.zip`). The
  FinalBurn Neo DAT also lists hacks, bootlegs and homebrew sets. igir sorts them like any other set.
- igir deletes a source zip only when it used every entry in it. A zip that holds the ROM plus an extra file
  stays in place after its ROM moved into `Games`. The check reports it as a spare copy with extra files and
  leaves it. Delete it by hand.
- Two DATs that share a folder could name the same output file. igir then keeps the first file and reports
  the second.
- 3DS: the No-Intro "Decrypted" DAT lists full-size images with every partition decrypted. Many `.3ds` files
  in circulation are trimmed, or have only the game partition decrypted. They match no DAT and stay unmatched.
- Wii U: igir cannot read `.wux` images, and the Redump DAT lists full `.wud` images of about 23 GB. A
  decrypted Wii U dump is a folder with `code`, `content` and `meta`, and no DAT matches its files. Skip such
  folders with `skip_dirs = ["WiiU/*"]`.
- Switch: igir cannot read inside `.nsp`, `.nsz` and `.xci` files. Keep them in a folder that `skip_dirs` names.
- Byte-swapped N64 ROMs (`.v64`, `.n64`) are not sorted. Convert them to `.z64` first.
- NES ROMs must keep their iNES header. The tool skips the headerless DAT.
- The first disc run decompresses each `.rvz` to compute its checksum. Later runs use the cache. Delete the
  cache file to force a full rescan.
- `--dat-regex` and every regex in the config use JavaScript syntax.

## Development

```
bun install
bun test
bun run typecheck
```

The code is TypeScript that Bun runs directly. There is no build step. `src/cli.ts` is the entry point, and
`src/igir.ts` builds every igir command. The tests never start igir: they use a fake one.

## Licence

MIT. See [LICENSE](LICENSE). igir is a separate project by Christian Emmer, under GPL-3.0.
