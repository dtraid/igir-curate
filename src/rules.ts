// The 1G1R preferences: which igir options decide the preferred version of a game.
//
// igir has two regex tiers: --prefer-game-regex (game names) ranks above
// --prefer-rom-regex (ROM file names, which carry the game name in No-Intro
// DATs). Several patterns in one tier are OR'ed, so the modern re-releases get
// one tier and the classic ones the other. Both tiers rank above every language
// and region rule, so each regex must reject non-English re-releases itself: a
// game whose region tag is followed by a language tag without the wanted
// language (for example "(World) (Ja)") does not match, and the plain cartridge
// wins through --prefer-language.

import type { Config, Pass, Profile, Rules } from "./config.ts";

/**
 * A JavaScript regex (as "/source/") for a release with one of the tags.
 *
 * The region group must hold one of the re-release regions anywhere: "(USA, Europe)",
 * "(Japan, USA)" and "(Europe, Australia)" all count. A language group right after it
 * must hold the re-release language. The tag must come after the region, so a series
 * name before it ("(Akogare Girls Collection) (Japan)") never matches.
 */
export const rereleaseRegex = (tags: string[], rules: Rules): string =>
  `/\\([^)]*\\b(${rules.rereleaseRegions.join("|")})\\b[^)]*\\)` +
  `(?! \\((?![^)]*\\b${rules.rereleaseLanguage}\\b)[A-Z][a-z](,[A-Z][a-z])*\\))` +
  `.*(${tags.join("|")})/`;

/** Any re-release, modern or classic. null when both tag lists are empty. */
export const anyRereleaseRegex = (rules: Rules): RegExp | null => {
  const tags = [...rules.modernTags, ...rules.classicTags];
  return tags.length > 0 ? new RegExp(rereleaseRegex(tags, rules).slice(1, -1)) : null;
};

/** The igir 1G1R options of a profile. */
export const profilePrefs = (profile: Profile, rules: Rules): string[] => [
  "--single",
  ...(rules.modernTags.length > 0 ? ["--prefer-game-regex", rereleaseRegex(rules.modernTags, rules)] : []),
  ...(rules.classicTags.length > 0 ? ["--prefer-rom-regex", rereleaseRegex(rules.classicTags, rules)] : []),
  ...(profile.languages.length > 0 ? ["--prefer-language", profile.languages.join(",")] : []),
  ...(profile.regions.length > 0 ? ["--prefer-region", profile.regions.join(",")] : []),
  ...(profile.revision !== "" ? ["--prefer-revision", profile.revision] : []),
  ...(profile.retail ? ["--prefer-retail"] : []),
];

/** The profile of a DAT: the first profile whose `dats` matches the name, else the default profile. */
export const profileFor = (datName: string, config: Config): Profile => {
  const claimed = config.profiles.find((profile) => profile.dats.length > 0 && new RegExp(profile.dats.join("|"), "i").test(datName));
  // toConfig checked that the default profile exists.
  return claimed ?? (config.profiles.find((profile) => profile.name === config.rules.defaultProfile) as Profile);
};

export type Preferences = { label: string; prefs: string[] };

/** The label and igir 1G1R options for a DAT. A pass with rules = false gets no options. */
export const preferencesFor = (datName: string, pass: Pass, config: Config): Preferences => {
  if (!pass.rules) return { label: "no rules", prefs: [] };
  const profile = profileFor(datName, config);
  return { label: profile.name, prefs: profilePrefs(profile, config.rules) };
};
