// Write each fixture's context block beside it, as the app would send it:
// FIXTURE-set.json -> FIXTURE-context.txt. Run through scripts/evals/run.sh.
import { readFileSync, writeFileSync } from "node:fs";
import { buildContext } from "../../src/digest/build";
import { fixtureState } from "../../src/digest/fixture";

for (const path of process.argv.slice(2)) {
  const fixture = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path.replace(/-set\.json$/, "-context.txt"), buildContext(fixtureState(fixture), fixture.goal) + "\n");
}
