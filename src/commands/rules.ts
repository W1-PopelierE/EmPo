import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../engine/config";
import { indexRules, type RulesResult, syncRules } from "../engine/rules";
import type { EmpoConfig } from "../schema/config.schema";
import { plural } from "../term";

/**
 * `empo rules`: regenerate the Laravel Boost rule files from the spines and flows, then let Boost
 * rewrite its index (docs/06-cli.md). Exits 0 whatever it leaves out and whatever the index does:
 * a rule that could not be written is reported, and the gates are `check` and `verify`, not this.
 */
export function rulesCommand(repoRoot: string): void {
  const { config } = loadConfig(repoRoot);
  const result = syncRules(repoRoot, config);

  console.log("");
  if (result === null) {
    console.log("rules      not configured, nothing written");
    console.log("");
    console.log('Set "rules" in the EmPo config to a directory such as ".ai/rules" to export the');
    console.log("spines and flows there as Laravel Boost project rules.");
    return;
  }

  const warning = result.note === null ? reindex(repoRoot, result) : null;

  console.log(`rules      ${result.dir}`);
  for (const name of result.written) console.log(`  wrote    ${name}`);
  for (const name of result.removed) console.log(`  removed  ${name}`);
  for (const line of leftOut(result)) console.log(`  ${line}`);
  if (result.note !== null) {
    console.log(`  ${result.note}`);
    return;
  }

  console.log("");
  if (warning !== null) console.log(`WARNING  ${warning}`);
  console.log(`OK  ${summary(result)}`);
}

/**
 * The export as `empo verify` and `empo review` run it, after their own work: the spines and flows
 * may have been edited since the last run, and this is what keeps the rules from falling behind.
 *
 * It never fails its caller and never writes to stdout, which may be carrying `--json`. Silent
 * where nothing is configured and where nothing changed; the index is only rebuilt when a rule
 * file was written or removed, so a run that changes nothing executes nothing either.
 */
export function autoRules(repoRoot: string, config?: EmpoConfig): void {
  try {
    // Loaded in here where the caller has none, so a config that does not load is a warning too.
    const result = syncRules(repoRoot, config ?? loadConfig(repoRoot).config);
    if (result === null || result.written.length + result.removed.length === 0) return;
    const warning = reindex(repoRoot, result);
    console.error(`rules      ${result.dir}: ${summary(result)}. empo rules prints the detail.`);
    if (warning !== null) console.error(`WARNING  ${warning}`);
  } catch (error) {
    console.error(`WARNING  the rules export failed: ${(error as Error).message}`);
  }
}

/**
 * Rebuild the index and count it as written when its content really changed: Boost rewrites
 * `index.md`, not this export, and a summary of `0 written` beside a changed index was a miscount.
 */
function reindex(repoRoot: string, result: RulesResult): string | null {
  const index = join(repoRoot, result.dir, "index.md");
  const content = (): string | null => {
    try {
      // Only a regular file: a FIFO nobody writes to would block this read, and the run, for good.
      return lstatSync(index).isFile() ? readFileSync(index, "utf8") : null;
    } catch {
      return null;
    }
  };
  const before = content();
  const warning = indexRules(repoRoot);
  if (content() !== before) result.written.push("index.md");
  return warning;
}

function summary(result: RulesResult): string {
  const left =
    result.dropped.length +
    result.missing.length +
    result.skippedFlows.length +
    result.blocked.length;
  return (
    `${plural(result.total, "rule file")}, ${result.written.length} written, ` +
    `${result.removed.length} removed${left === 0 ? "" : `, ${left} left out`}`
  );
}

/** Everything the spines and flows name that is not in this checkout, one line each. */
function leftOut(result: RulesResult): string[] {
  return [
    ...result.dropped.map((entry) => `dropped  ${entry.spine}\t${entry.file}\t${entry.text}`),
    ...result.missing.map((entry) => `missing  ${entry.spine}\t${entry.path}  (not on disk)`),
    ...result.skippedFlows.map((key) => `skipped  flow "${key}": its key cannot be a filename`),
    ...result.blocked.map((name) => `skipped  ${name}: there, and not a regular file`),
  ];
}
