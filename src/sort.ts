// The sort passes: one `igir move` per pass, which files matched games in Games/<folder>/.
// Files that match no DAT stay where they are. Nothing is deleted.

import type { Config, Pass } from "./config.ts";
import { passDatDir } from "./datfile.ts";
import { hasDats, type Runner, sortArgs } from "./igir.ts";
import { UserError } from "./util.ts";

/** The passes to run: all of them, or the one named by --only. */
export const selectPasses = (config: Config, only: string | null): Pass[] => {
  if (only === null) return config.passes;
  const pass = config.passes.find((candidate) => candidate.name === only);
  if (!pass) throw new UserError(`--only ${only}: no such pass. The passes are: ${config.passes.map((candidate) => candidate.name).join(", ")}.`);
  return [pass];
};

/** Run the sort command of each pass. A pass without DATs is skipped with a note. */
export const sortPasses = (config: Config, run: Runner, passes: Pass[], dirs: string[]): void => {
  for (const pass of passes) {
    if (!hasDats(config, pass)) {
      console.log(`sort: pass '${pass.name}' skipped, no DAT in ${passDatDir(config, pass)}. Run update-dats, or add the DAT pack to the ${pass.source} folder of dats.`);
      continue;
    }
    console.log(`sort: pass '${pass.name}' (${pass.source})`);
    run(sortArgs(config, pass, dirs), { inherit: true });
  }
};
