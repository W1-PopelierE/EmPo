import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { configError } from "../errors";
import { type EmpoConfig, normalizeRepoPath } from "../schema/config.schema";
import type { SpineFile } from "../schema/spine.schema";
import type { FlowDefinitions } from "../schema/types";
import { type Citation, checkCitation } from "./citations";
import { loadFlows } from "./flows";
import { run } from "./git";
import { compareStrings } from "./order";
import { loadSpines, namesSomething } from "./spines";

/**
 * The rules export (docs/06-cli.md `empo rules`): the spines and flows, written out as Laravel Boost
 * project rules so every coding agent that reads `.ai/rules` reads what `.empo/` knows. A hand-made
 * copy of a spine is behind the first time anything edits the spine; this one is regenerated from
 * it, so `.empo/` stays the only source and the rule files are a rendering of it.
 *
 * Nothing here writes prose of its own beyond the fixed sentences of the format. Every statement in
 * a rule is copied out of the JSON; what is derived is the counts, the slugs and the `paths`.
 *
 * Opt-in: with no `rules` configured there is no directory to write to, and `syncRules` returns
 * null having touched nothing.
 */

/** The only files the export writes or deletes. Everything else in the directory is somebody's. */
export const OWNED = /^(?:chain|journey)-.*\.md$/;

/**
 * `rules`, and nothing else. A `conventions` that is a directory does not stand in for it, though
 * it is usually the same directory: a repository that moved its register there did not ask for
 * files to be written beside it, or for a hand-written `chain-*.md` to be deleted.
 */
export function rulesDir(config: EmpoConfig): string | null {
  return config.rules ?? null;
}

/** One citation left out of the rules because its file or its anchor is not in this checkout. */
export interface DroppedCitation {
  spine: string;
  file: string;
  /** The first 90 characters of what the citation said, enough to find it in the spine. */
  text: string;
}

/** A path a spine or flow names that is not on disk, left out of a rule's `paths`. */
export interface MissingPath {
  spine: string;
  path: string;
}

export interface RenderedRules {
  /** Filename to content, every file the export owns after this run. */
  files: Map<string, string>;
  dropped: DroppedCitation[];
  missing: MissingPath[];
  /** Flow keys that cannot be a filename, skipped rather than written somewhere else. */
  skippedFlows: string[];
}

export interface RulesResult {
  /** Names in the directory that should be a rule file and are a symlink or a directory instead. */
  blocked: string[];
  /** Repo-relative directory the rules live in. */
  dir: string;
  written: string[];
  removed: string[];
  /** How many rule files the export owns after this run, written or already current. */
  total: number;
  dropped: DroppedCitation[];
  missing: MissingPath[];
  skippedFlows: string[];
  /** Set when there was nothing to export, so existing files were left alone rather than deleted. */
  note: string | null;
}

export function renderRules(repoRoot: string, config: EmpoConfig, dir: string): RenderedRules {
  const rendered: RenderedRules = { files: new Map(), dropped: [], missing: [], skippedFlows: [] };
  for (const { spine } of loadSpines(repoRoot, config)) renderChain(repoRoot, dir, spine, rendered);
  renderJourneys(repoRoot, loadFlows(repoRoot, config.flows), rendered);
  return rendered;
}

function frontMatter(paths: string[]): string {
  // A JSON string is a YAML double-quoted scalar, so a quote or a backslash in a path is escaped.
  return `---\npaths:\n${paths.map((path) => `  - ${JSON.stringify(path)}\n`).join("")}---\n`;
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

/** Without what a `<dir>/**` of the same list already covers: the file or the narrower glob under it. */
function uncovered(paths: string[]): string[] {
  const trees = paths.filter((path) => path.endsWith("/**")).map((path) => path.slice(0, -2));
  return paths.filter(
    (path) => !trees.some((tree) => path.startsWith(tree) && path !== `${tree}**`),
  );
}

/**
 * Whether a filename is already spoken for, compared without case: on a filesystem that folds it,
 * `journey-Checkout.md` and `journey-checkout.md` are one file, and the second write would replace
 * the first and never come out equal to what is on disk again.
 */
function taken(files: Map<string, string>, file: string): boolean {
  const folded = file.toLowerCase();
  return [...files.keys()].some((name) => name.toLowerCase() === folded);
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/** Lowercased folder with a leading `app/` dropped: `app/Http/Controllers/Checkout` is `http-controllers-checkout`. */
function slug(folder: string): string {
  if (folder === ".") return "root";
  const parts = folder.split("/");
  if (parts[0] === "app" && parts.length > 1) parts.shift();
  return parts.map((part) => part.toLowerCase()).join("-");
}

function renderChain(repoRoot: string, dir: string, spine: SpineFile, out: RenderedRules): void {
  const { name } = spine;

  // The same resolver `empo verify` uses, so a citation is in the rules exactly when verify can
  // find its anchor: on its line or moved, whitespace aside. `.empo/` is shared by every branch
  // while the rules are committed on one, so a citation into code this checkout does not have is
  // left out and reported, and comes back by itself on the first run after that code is merged.
  const kept = (citation: Citation | undefined, text: string): boolean => {
    if (citation === undefined) return true;
    const { status } = checkCitation(repoRoot, citation);
    if (status === "verified" || status === "moved") return true;
    out.dropped.push({ spine: name, file: citation.file, text: text.slice(0, 90) });
    return false;
  };

  const hops = spine.hops.filter((hop) => kept(hop, hop.title));
  const invariants = spine.invariants.filter((inv) => kept(inv.citation, inv.statement));
  const traps = spine.traps.filter((trap) => kept(trap, trap.what));

  // In spine order, so the folders come out in the order their first trap does.
  const byFolder = new Map<string, typeof traps>();
  for (const trap of traps) {
    const folder = posix.dirname(trap.file);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), trap]);
  }

  for (const [folder, inFolder] of byFolder) {
    const file = `chain-${name}-traps-${slug(folder)}.md`;
    // Two folders can spell one slug (`app/Jobs` and `jobs`), and so can two spines (`a` with a
    // trap in `traps/b`, and `a-traps`). The second would replace the first, so it is left out
    // and reported instead: traps that vanish without a word are the failure this export ends.
    if (taken(out.files, file)) {
      for (const trap of inFolder) {
        out.dropped.push({
          spine: name,
          file: trap.file,
          text: `${file} is taken: ${trap.what}`.slice(0, 90),
        });
      }
      byFolder.delete(folder);
      continue;
    }
    let body =
      `${frontMatter(sortedUnique(inFolder.map((trap) => trap.file)))}\n` +
      `# Traps on the ${name} chain: \`${folder}\`\n\n` +
      `Places in these files where a change that looks right breaks the ${name} chain. Check whether the change walks into one; each names the code it is at.\n`;
    for (const trap of inFolder) {
      body += `\n- **\`${trap.file}\`**, at \`${trap.anchor.trim()}\`: ${trap.what}\n`;
    }
    out.files.set(file, body);
  }

  // One fixed rule, and no reading back of the paths a previous run or a human left in the file:
  // `scope`, `guarded` and every hop's file, as the spine has them. A wider glob belongs in
  // `scope`, which widens who reads the rule and leaves what `empo check` gates alone.
  const paths: string[] = [];
  for (const declared of [...spine.scope, ...spine.guarded, ...spine.hops.map((hop) => hop.file)]) {
    // Flattened first, so `app/Claim/` and `./app/Claim` are the one path `app/Claim`.
    const path = normalizeRepoPath(declared);
    if (namesSomething(repoRoot, path)) {
      paths.push(isDirectory(join(repoRoot, path)) ? `${path}/**` : path);
    } else if (!out.missing.some((entry) => entry.spine === name && entry.path === declared)) {
      out.missing.push({ spine: name, path: declared });
    }
  }

  let body = `${frontMatter(uncovered(sortedUnique(paths)))}\n# The ${name} chain\n\n`;
  if (spine.principle !== undefined) body += `${spine.principle}\n\n`;
  body +=
    "A change to one of these files can move what the chain carries several hops away. One that breaks an invariant below is a defect, even when the line that enforces it is not in the diff.\n\n## Hops\n";
  for (const hop of hops) {
    const at = hop.entry === undefined ? `\`${hop.file}\`` : `\`${hop.entry}\` in \`${hop.file}\``;
    body += `\n${hop.n}. **${hop.title}**: ${at}.${hop.note === undefined ? "" : ` ${hop.note}`}\n`;
  }
  body += "\n## Invariants\n";
  for (const invariant of invariants) {
    const cited = invariant.citation;
    const checked =
      cited === undefined ? "" : ` Checked in \`${cited.file}\`, at \`${cited.anchor.trim()}\`.`;
    body += `\n- ${invariant.statement}${checked}\n`;
  }
  const listed = [...byFolder.values()].reduce((count, inFolder) => count + inFolder.length, 0);
  body += `\n## Traps\n\n${listed} traps, each in the rule for the folder it is in, read with the files it names:\n\n`;
  for (const folder of [...byFolder.keys()].sort(compareStrings)) {
    body += `- \`${folder}\`: \`${dir}/chain-${name}-traps-${slug(folder)}.md\` (${byFolder.get(folder)?.length})\n`;
  }
  out.files.set(`chain-${name}.md`, body);
}

function renderJourneys(repoRoot: string, flows: FlowDefinitions, out: RenderedRules): void {
  for (const [key, flow] of Object.entries(flows)) {
    // The key becomes a filename, so one that spells a path is skipped, not followed, and so is
    // one no filename can hold (a NUL), and one that differs from an earlier key only in case.
    if (/[\\/\0]/.test(key) || key.startsWith(".") || taken(out.files, `journey-${key}.md`)) {
      out.skippedFlows.push(key);
      continue;
    }
    // A flow path is a prefix, as engine/flows.ts matches it: a directory is its subtree, a path
    // naming a file with an extension stands as itself, and a unit of code named without its
    // extension is the file beside it (`Order.php`) as well as the folder (`Order/`).
    const globs = flow.paths.flatMap((declared) => {
      const path = normalizeRepoPath(declared);
      if (isDirectory(join(repoRoot, path))) return [`${path}/**`];
      return extname(path) === "" ? [`${path}.*`, `${path}/**`] : [path];
    });
    out.files.set(
      `journey-${key}.md`,
      `${frontMatter(sortedUnique(globs))}\n# Journey: ${flow.label ?? key}\n\n` +
        "What a member, visitor or staff member does here runs through these files. A rule of this journey, such as who may do it, what is paid or what is shown, has to hold on every one of them, and on the other journeys that reach the same records.\n\n" +
        [...flow.paths]
          .sort(compareStrings)
          .map((path) => `- \`${path}\`\n`)
          .join(""),
    );
  }
}

/**
 * Regenerate the rule files, or return null where no rules directory is configured.
 *
 * A file is written only when its content differs, so a run that changes nothing touches nothing,
 * and only `chain-*.md` and `journey-*.md` directly in the directory are ever written or deleted:
 * `conventions-*.md`, `index.md` and every other rule are left exactly as they are.
 */
export function syncRules(repoRoot: string, config: EmpoConfig): RulesResult | null {
  const dir = rulesDir(config);
  if (dir === null) return null;

  // This function deletes files, so the directory is held inside the repository before anything
  // is read from it. Resolved and compared, not pattern matched, as engine/citations.ts does.
  const absolute = resolve(repoRoot, dir);
  const escapes = (root: string, path: string): boolean => {
    const rel = relative(root, path);
    return rel === ".." || rel.startsWith("../") || isAbsolute(rel);
  };
  const outside = (root: string, path: string): boolean =>
    relative(root, path) === "" || escapes(root, path);
  // Twice: as written, and as the disk resolves it, because a `.ai/rules` that is a symlink is
  // inside the repository by its name and anywhere at all by where it leads. Where the directory
  // is not there yet, the nearest ancestor that is stands in for it: creating `.ai/rules` under
  // an `.ai` that is a symlink would follow it just the same.
  let existing = absolute;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const realRoot = realpathSync(resolve(repoRoot));
  if (
    outside(resolve(repoRoot), absolute) ||
    !statSync(existing).isDirectory() ||
    (existing === absolute ? outside : escapes)(realRoot, realpathSync(existing))
  ) {
    throw configError(`The rules directory ${dir} is not a directory inside the repository`, [
      'Set "rules" in the EmPo config to a repo-relative directory such as ".ai/rules".',
    ]);
  }

  const { files, dropped, missing, skippedFlows } = renderRules(repoRoot, config, dir);
  const result: RulesResult = {
    dir,
    blocked: [],
    written: [],
    removed: [],
    total: files.size,
    dropped,
    missing,
    skippedFlows,
    note: null,
  };

  // No spine and no flow is what a checkout without its `.empo/` looks like, and deleting every
  // committed rule on that evidence would be wrong far more often than right.
  if (files.size === 0) {
    result.note = "no spines and no flows to export, so existing rule files were left alone";
    return result;
  }

  // Only a regular file is ever written or deleted. A symlink under one of the export's names
  // would be written through to wherever it points, so it is reported and left as it is.
  const kind = (path: string): "file" | "absent" | "other" => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat === undefined ? "absent" : stat.isFile() ? "file" : "other";
  };

  mkdirSync(absolute, { recursive: true });
  for (const [name, content] of files) {
    const target = join(absolute, name);
    const found = kind(target);
    if (found === "other") {
      result.blocked.push(name);
      continue;
    }
    if (found === "file" && readFileSync(target, "utf8") === content) continue;
    // Written beside the target and renamed over it, so an agent reading the rule mid-export sees
    // the old file or the new one, never a truncated one. `wx` refuses a temp name already there.
    const temp = join(absolute, `.empo-rules-${process.pid}-${Date.now()}`);
    try {
      writeFileSync(temp, content, { encoding: "utf8", flag: "wx" });
      renameSync(temp, target);
    } finally {
      rmSync(temp, { force: true });
    }
    result.written.push(name);
  }
  const present = readdirSync(absolute).sort(compareStrings);
  for (const name of present) {
    if (!OWNED.test(name) || files.has(name)) continue;
    // A name that matches a generated one in all but case is that same file on a disk that folds
    // case, and a stale file of its own on one that does not: there, both spellings are listed.
    const folded = name.toLowerCase();
    const generated = [...files.keys()].find((file) => file.toLowerCase() === folded);
    if (generated !== undefined && !present.includes(generated)) continue;
    if (kind(join(absolute, name)) !== "file") continue;
    rmSync(join(absolute, name));
    result.removed.push(name);
  }
  return result;
}

/**
 * Let Laravel Boost rewrite `index.md` from the `paths` of every rule. Returns a warning to print,
 * or null when the index was written: a missing `artisan`, a missing `php` and a failing command
 * all leave the rule files correct and only the index behind, so none of them is an error.
 */
export function indexRules(repoRoot: string): string | null {
  const command = "php artisan boost:index-rules";
  if (!existsSync(join(repoRoot, "artisan"))) {
    return `no artisan in the repository root, so index.md was not updated (${command} writes it)`;
  }
  // Bounded, because this sits on the verify and review paths and boots somebody's application.
  const result = run(repoRoot, "php", ["artisan", "boost:index-rules"], 60_000);
  if (result.ok) return null;
  const reason = (result.stderr || result.stdout).split("\n")[0] ?? "";
  return `${command} failed, so index.md was not updated${reason === "" ? "" : `: ${reason}`}`;
}
