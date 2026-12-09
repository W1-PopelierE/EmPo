import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { globSync } from "tinyglobby";
import { configError, readJson } from "../errors";
import { type EmpoConfig, normalizeRepoPath } from "../schema/config.schema";
import { parseSpineFile, type SpineFile } from "../schema/spine.schema";
import { type Citation, type CitationCheck, checkCitation } from "./citations";
import { compareStrings } from "./order";

/**
 * Layer 2's curated half: the spines (docs/08-spines.md). The graph says what connects to what; a
 * spine says what must still be true after one of those connections changes, which is a statement
 * about invariants and about what is *not* asserted, and absence is exactly what a generated graph
 * cannot represent.
 *
 * That makes a spine a hand-written artifact inside a tool whose first principle is that a claim is
 * worth nothing until something checked it. The reconciliation is this module: every `file:line` a
 * spine states carries an anchor, and every anchor is resolved against current source by the same
 * checker the review gate uses (engine/citations.ts). A spine is trusted not because it never rots,
 * but because its rot is detected.
 */

export interface LoadedSpine {
  spine: SpineFile;
  /** Repo-relative path of the file it was read from, so every message can name it. */
  path: string;
}

export function spinesDir(repoRoot: string, config: EmpoConfig): string {
  return join(repoRoot, config.spines);
}

/**
 * Every spine under the configured directory, in filename order. A repository with no spines is the
 * common case (docs/08: "most repos have zero or one"), so a missing directory is not an error: it
 * yields no spines, and every command over them reports having nothing to do.
 */
export function loadSpines(repoRoot: string, config: EmpoConfig): LoadedSpine[] {
  const dir = spinesDir(repoRoot, config);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];

  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith(".json"))
    .sort(compareStrings);

  return files.map((entry) => {
    const path = repoRelative(repoRoot, join(dir, entry));
    const spine = parseSpineFile(readJson(join(dir, entry), path), path);

    // The same rule a pack lives under (engine/pack-loader.ts): the name in the file is the name
    // every report, every gate message and every hook prints, so a file whose name says something
    // else leaves a human hunting for a spine that does not exist under that name.
    const expected = basename(entry, ".json");
    if (spine.name !== expected) {
      throw configError(
        `${path} declares name "${spine.name}" but the file is named "${expected}"`,
        [`Rename the file to ${spine.name}.json, or change "name" to "${expected}".`],
      );
    }

    return { spine, path };
  });
}

/**
 * Derived from the file that was really opened or really written, never echoed back from the
 * configured string. Echoing the config back reports a `spines` of `./tools/spines` as
 * `./tools/spines/money.json` rather than `tools/spines/money.json`, which is not the repo-relative
 * form every other path EmPo prints takes, and this one is printed by verify, by the gate's failure,
 * by doctor and by the proposal gate: it is the path a human is told to open. Separators are forced
 * to `/` for the same reason engine/resolver.ts does its path arithmetic in posix.
 */
export function repoRelative(repoRoot: string, absolute: string): string {
  return relative(repoRoot, absolute).split(sep).join("/");
}

export interface SpineCitation {
  /** Where in the spine it came from, e.g. `hop 1 "contract -> claim"`. Printed with every result. */
  where: string;
  citation: Citation;
}

/**
 * Every citation one spine states, in reading order: the chain first, then what must stay true, then
 * the gotchas. An invariant with no citation contributes nothing here, which is deliberate: a prose
 * invariant is a statement a human vouches for, and inventing an anchor for it would be the fiction
 * this module exists to prevent.
 */
export function spineCitations(spine: SpineFile): SpineCitation[] {
  const citations: SpineCitation[] = [];

  for (const hop of spine.hops) {
    citations.push({
      where: `hop ${hop.n} "${hop.title}"`,
      citation: { file: hop.file, line: hop.line, anchor: hop.anchor },
    });
  }

  for (const invariant of spine.invariants) {
    if (invariant.citation === undefined) continue;
    citations.push({ where: `invariant ${invariant.id}`, citation: invariant.citation });
  }

  for (const trap of spine.traps) {
    citations.push({
      where: `trap "${trap.what}"`,
      citation: { file: trap.file, line: trap.line, anchor: trap.anchor },
    });
  }

  return citations;
}

/**
 * Soft drift is a coordinate that slipped: the quoted source is still there, a few lines away, and
 * the fix is one number. Hard drift is a coordinate that now points at nothing, so every claim
 * resting on it is suspect until a human looks. Both fail `empo verify`, because a map that is
 * quietly five lines wrong misleads every reader who trusts it, and the two are reported apart
 * because the work they ask for is different (docs/08-spines.md).
 */
export type DriftLevel = "verified" | "soft" | "hard";

export interface CitationDrift extends SpineCitation {
  check: CitationCheck;
  level: DriftLevel;
}

export interface SpineReport {
  name: string;
  /** Repo-relative path of the spine file. */
  path: string;
  citations: CitationDrift[];
  /** `scope` entries nothing on disk matches. Each is one soft drift, counted in `soft`. */
  scope: string[];
  verified: number;
  soft: number;
  hard: number;
}

/**
 * Whether a path or glob a spine wrote by hand names anything in this checkout. One answer for the
 * rules export, which leaves out what is not there, and for `empo verify`, which reports it: two
 * answers would have verify fail on a glob the rule still carries.
 *
 * Asked of the disk as a literal first: `(Admin)` and `[id]` are glob syntax and are also ordinary
 * folder names, and a path that exists is a path, whatever it could be read as. A path that is not
 * there is a glob when it carries a wildcard, a brace or a character class, and a glob has to match
 * something. Its leading folders are asked of the disk as literals too, so `app/(Admin)/**` is
 * matched inside the folder `(Admin)` and not inside a group the matcher would read there. A path
 * that leaves the repository names nothing in it.
 */
export function namesSomething(repoRoot: string, path: string): boolean {
  if (isAbsolute(path) || path.split("/").includes("..")) return false;
  if (existsSync(join(repoRoot, path))) return true;
  if (!/[*?{[]/.test(path)) return false;
  const parts = path.split("/");
  let cwd = repoRoot;
  let literal = 0;
  while (literal < parts.length - 1 && existsSync(join(cwd, parts[literal] as string))) {
    cwd = join(cwd, parts[literal++] as string);
  }
  // ponytail: lists every match to learn there is one; tinyglobby has no early exit.
  return (
    globSync(parts.slice(literal).join("/"), {
      cwd,
      dot: true,
      onlyFiles: false,
      expandDirectories: false,
    }).length > 0
  );
}

/** The `scope` entries that name nothing in this checkout. */
function unmatchedScope(repoRoot: string, spine: SpineFile): string[] {
  return spine.scope.filter((path) => !namesSomething(repoRoot, normalizeRepoPath(path)));
}

export function verifySpine(repoRoot: string, loaded: LoadedSpine): SpineReport {
  const citations = spineCitations(loaded.spine).map((entry) => {
    const check = checkCitation(repoRoot, entry.citation);
    return { ...entry, check, level: levelOf(check) };
  });

  // Soft, never hard: a path that is gone takes a glob out of one rule and no claim with it.
  const scope = unmatchedScope(repoRoot, loaded.spine);

  return {
    name: loaded.spine.name,
    path: loaded.path,
    citations,
    scope,
    verified: citations.filter((entry) => entry.level === "verified").length,
    soft: citations.filter((entry) => entry.level === "soft").length + scope.length,
    hard: citations.filter((entry) => entry.level === "hard").length,
  };
}

export function verifySpines(repoRoot: string, spines: LoadedSpine[]): SpineReport[] {
  return spines.map((loaded) => verifySpine(repoRoot, loaded));
}

export function drifted(reports: SpineReport[]): number {
  return reports.reduce((total, report) => total + report.soft + report.hard, 0);
}

function levelOf(check: CitationCheck): DriftLevel {
  if (check.status === "verified") return "verified";
  if (check.status === "moved") return "soft";
  return "hard";
}
