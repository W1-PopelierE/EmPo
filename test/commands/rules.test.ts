import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { autoRules, rulesCommand } from "../../src/commands/rules";
import { verifyCommand } from "../../src/commands/verify";
import { loadConfig } from "../../src/engine/config";
import { EmpoError } from "../../src/errors";
import {
  BRANCH_ONLY_FILE,
  BRANCH_ONLY_TRAP,
  BRANCH_ONLY_WHAT,
  pricingRepo,
  pricingSpine,
  RULES_DIR,
  read,
  write,
  writeSpine,
} from "../rules-fixture";

/**
 * `empo rules` as a command, and the same export as `empo verify` runs it after its own work
 * (src/commands/rules.ts). What the files contain is pinned one layer down, in
 * test/engine/rules.test.ts. This file pins the two things only a command decides: what is printed
 * and where, and that nothing about the export can fail the run it rides on.
 *
 * The where matters as much as the what. `empo verify --json` owns stdout, so the automatic export
 * may only ever speak on stderr, and a repository that never asked for the export must hear nothing
 * on either. Both streams are recorded in every spec for that reason.
 */

const CASH_REGISTER_RULE = "chain-pricing-traps-http-controllers-cashregister.md";
const KIOSK_RULE = "chain-pricing-traps-resources-views-kiosk.md";
const MAIN_RULE = "chain-pricing.md";
const RULE_NAMES = [MAIN_RULE, CASH_REGISTER_RULE, KIOSK_RULE];

const temps: string[] = [];

interface Recorded {
  /** console.log, which is stdout. */
  out: string;
  /** console.error, which is stderr. */
  err: string;
  thrown: unknown;
}

/** One run of a command, with both streams and whatever it threw kept side by side. */
function record(body: () => void): Recorded {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out.push(args.join(" "));
  });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    err.push(args.join(" "));
  });

  let thrown: unknown;
  try {
    body();
  } catch (caught) {
    thrown = caught;
  } finally {
    log.mockRestore();
    error.mockRestore();
  }

  return { out: out.join("\n"), err: err.join("\n"), thrown };
}

/** A run that is expected to end normally, which for a command is exit code 0. */
function capture(body: () => void): Recorded {
  const recorded = record(body);
  if (recorded.thrown !== undefined) throw recorded.thrown;
  return recorded;
}

function expectEmpoError(exitCode: number, body: () => void): Recorded & { error: EmpoError } {
  const recorded = record(body);
  expect(recorded.thrown, `expected a EmpoError with exit code ${exitCode}`).toBeInstanceOf(
    EmpoError,
  );
  expect((recorded.thrown as EmpoError).exitCode).toBe(exitCode);
  return { ...recorded, error: recorded.thrown as EmpoError };
}

function rule(repo: string, name: string): string {
  return read(repo, join(RULES_DIR, name));
}

/** Push every rule file's mtime far into the past and return them, to catch any rewrite. */
function backdate(repo: string): number[] {
  const past = new Date("2020-01-01T00:00:00Z");
  return RULE_NAMES.map((name) => {
    const path = join(repo, RULES_DIR, name);
    utimesSync(path, past, past);
    return statSync(path).mtimeMs;
  });
}

function mtimes(repo: string): number[] {
  return RULE_NAMES.map((name) => statSync(join(repo, RULES_DIR, name)).mtimeMs);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("empo rules", () => {
  test("reports what it wrote, warns that there is no artisan, and still ends normally", () => {
    const repo = pricingRepo(temps);

    const { out, err } = capture(() => rulesCommand(repo));

    expect(out).toContain(`rules      ${RULES_DIR}`);
    for (const name of RULE_NAMES) expect(out).toContain(`  wrote    ${name}`);
    // The rule files are correct and only index.md is behind, so this is a warning and the run
    // is still a success: the return above is the exit code 0.
    expect(out).toContain(
      "WARNING  no artisan in the repository root, so index.md was not updated",
    );
    expect(out).toContain("OK  3 rule files, 3 written, 0 removed");
    expect(err).toBe("");
    expect(readdirSync(join(repo, RULES_DIR)).sort()).toEqual([...RULE_NAMES].sort());
  });

  test("names every citation and path it left out, and counts them in the summary", () => {
    const repo = pricingRepo(temps);
    const spine = pricingSpine(repo);
    spine.traps.push(BRANCH_ONLY_TRAP);
    spine.guarded.push("app/Http/Controllers/Ghost/GhostController.php");
    writeSpine(repo, spine);

    const { out } = capture(() => rulesCommand(repo));

    expect(out).toContain(
      `  dropped  pricing\t${BRANCH_ONLY_FILE}\t${BRANCH_ONLY_WHAT.slice(0, 90)}`,
    );
    // Cut at 90 characters: the report points at the trap, it does not reprint the spine.
    expect(out).not.toContain(BRANCH_ONLY_WHAT);
    expect(out).toContain("  missing  pricing\tapp/Http/Controllers/Ghost/GhostController.php");
    expect(out).toContain("OK  3 rule files, 3 written, 0 removed, 2 left out");
  });

  test("writes nothing and says `0 written` when nothing changed since the last run", () => {
    const repo = pricingRepo(temps);
    capture(() => rulesCommand(repo));
    const before = backdate(repo);

    const { out } = capture(() => rulesCommand(repo));

    expect(out).toContain("OK  3 rule files, 0 written, 0 removed");
    expect(out).not.toContain("  wrote    ");
    expect(mtimes(repo)).toEqual(before);
  });

  // Needs a php to run the stand-in artisan, as the real index needs one.
  test.skipIf(spawnSync("php", ["-v"]).status !== 0)(
    "counts index.md as written when the index command changed it, and only then",
    () => {
      const repo = pricingRepo(temps);
      // What `boost:index-rules` does, as far as the count can tell: rewrite index.md.
      write(repo, "artisan", `<?php file_put_contents('${RULES_DIR}/index.md', "# Index\n");\n`);

      const first = capture(() => rulesCommand(repo));
      const second = capture(() => rulesCommand(repo));

      expect(first.out).toContain("  wrote    index.md");
      expect(first.out).toContain("OK  3 rule files, 4 written, 0 removed");
      expect(second.out).toContain("OK  3 rule files, 0 written, 0 removed");
    },
  );

  test("says it is not configured and ends normally when `rules` is absent", () => {
    const repo = pricingRepo(temps, {});

    const { out, err } = capture(() => rulesCommand(repo));

    expect(out).toContain("rules      not configured, nothing written");
    expect(out).toContain('"rules"');
    expect(out).not.toContain("WARNING");
    expect(err).toBe("");
    expect(existsSync(join(repo, ".ai"))).toBe(false);
  });

  test("fails as a config error when `rules` points outside the repository", () => {
    const repo = pricingRepo(temps, { rules: "../out" });

    // Asked for by name, so the mistake is an error here. Exit 2, not 1: it is a verdict about
    // the config, not about the code.
    const { error } = expectEmpoError(2, () => rulesCommand(repo));

    expect(error.message).toContain("../out");
    expect(existsSync(join(dirname(repo), "out"))).toBe(false);
  });
});

describe("the export as another command runs it", () => {
  test("speaks on stderr only, once, and is silent on a run that changes nothing", () => {
    const repo = pricingRepo(temps);
    const { config } = loadConfig(repo);

    const first = capture(() => autoRules(repo, config));

    expect(first.out).toBe("");
    expect(first.err).toContain(`rules      ${RULES_DIR}: 3 rule files, 3 written, 0 removed`);
    expect(first.err).toContain("WARNING  no artisan in the repository root");

    const before = backdate(repo);
    const second = capture(() => autoRules(repo, config));

    // Not even the artisan warning: a run that wrote nothing has no index to be behind on.
    expect(second.out).toBe("");
    expect(second.err).toBe("");
    expect(mtimes(repo)).toEqual(before);
  });

  // Needs a php to run the stand-in artisan, as the real index needs one.
  test.skipIf(spawnSync("php", ["-v"]).status !== 0)(
    "counts index.md in its summary when the index command changed it",
    () => {
      const repo = pricingRepo(temps);
      write(repo, "artisan", `<?php file_put_contents('${RULES_DIR}/index.md', "# Index\n");\n`);

      const { out, err } = capture(() => autoRules(repo, loadConfig(repo).config));

      expect(out).toBe("");
      expect(err).toContain(`rules      ${RULES_DIR}: 3 rule files, 4 written, 0 removed`);
      expect(err).not.toContain("WARNING");
    },
  );

  // A FIFO with no writer blocks a read for good, and the export is synchronous: so would the run.
  test.skipIf(spawnSync("mkfifo", ["--version"]).error !== undefined)(
    "does not read an index.md that is not a regular file",
    () => {
      const repo = pricingRepo(temps);
      mkdirSync(join(repo, RULES_DIR), { recursive: true });
      expect(spawnSync("mkfifo", [join(repo, RULES_DIR, "index.md")]).status).toBe(0);

      const { out, err } = capture(() => autoRules(repo, loadConfig(repo).config));

      expect(out).toBe("");
      expect(err).toContain(`rules      ${RULES_DIR}: 3 rule files, 3 written, 0 removed`);
    },
  );

  test("is silent and writes nothing where the export is not configured", () => {
    const repo = pricingRepo(temps, {});

    const { out, err } = capture(() => autoRules(repo, loadConfig(repo).config));

    expect(out).toBe("");
    expect(err).toBe("");
    expect(existsSync(join(repo, ".ai"))).toBe(false);
  });

  test("turns its own failure into a warning instead of failing the command it rides on", () => {
    const repo = pricingRepo(temps, { rules: "../out" });

    const { out, err } = capture(() => autoRules(repo, loadConfig(repo).config));

    expect(out).toBe("");
    expect(err).toContain("WARNING  the rules export failed");
    expect(err).toContain("../out");
    expect(existsSync(join(dirname(repo), "out"))).toBe(false);
  });
});

describe("empo verify", () => {
  test("brings the rules up to date after a spine changed, and rewrites nothing when none did", () => {
    const repo = pricingRepo(temps);

    const first = capture(() => verifyCommand(repo));

    expect(first.out).toContain("OK  every anchor resolved");
    expect(first.err).toContain(`rules      ${RULES_DIR}: 3 rule files, 3 written, 0 removed`);
    expect(rule(repo, KIOSK_RULE)).toContain("Shows the price it was handed, not the stored one.");

    // What a review or a session does to a spine: reword one trap. One rule file is now stale.
    const spine = pricingSpine(repo);
    const kiosk = spine.traps.find((trap) => trap.file.startsWith("resources/"));
    if (kiosk === undefined) throw new Error("the fixture spine has no kiosk trap");
    kiosk.what = "Prints the price from the request, so a stale tab pays yesterday's price.";
    writeSpine(repo, spine);
    const before = backdate(repo);

    const second = capture(() => verifyCommand(repo));

    expect(rule(repo, KIOSK_RULE)).toContain(`: ${kiosk.what}\n`);
    expect(rule(repo, KIOSK_RULE)).not.toContain("Shows the price it was handed");
    expect(second.err).toContain("3 rule files, 1 written, 0 removed");
    // Only the file whose content changed was touched; the other two kept their backdated mtime.
    const after = mtimes(repo);
    expect(after[RULE_NAMES.indexOf(MAIN_RULE)]).toBe(before[RULE_NAMES.indexOf(MAIN_RULE)]);
    expect(after[RULE_NAMES.indexOf(CASH_REGISTER_RULE)]).toBe(
      before[RULE_NAMES.indexOf(CASH_REGISTER_RULE)],
    );
    expect(after[RULE_NAMES.indexOf(KIOSK_RULE)]).not.toBe(before[RULE_NAMES.indexOf(KIOSK_RULE)]);

    // And a third run, with nothing changed since: no file rewritten, nothing said about rules.
    const settled = backdate(repo);
    const third = capture(() => verifyCommand(repo));

    expect(mtimes(repo)).toEqual(settled);
    expect(third.err).toBe("");
    expect(third.out).not.toContain("rules");
  });

  test("writes nothing under .ai/rules and says nothing about rules where the export is off", () => {
    const repo = pricingRepo(temps, {});
    // A team that keeps Boost rules by hand and never pointed EmPo at them.
    write(repo, join(RULES_DIR, "index.md"), "# Rules index\n");
    write(repo, join(RULES_DIR, "chain-pricing.md"), "written by hand\n");

    const { out, err } = capture(() => verifyCommand(repo));

    expect(out).toContain("OK  every anchor resolved");
    expect(err).toBe("");
    expect(out).not.toMatch(/\brules\b/);
    expect(out).not.toContain("WARNING");
    expect(readdirSync(join(repo, RULES_DIR)).sort()).toEqual(["chain-pricing.md", "index.md"]);
    expect(rule(repo, "chain-pricing.md")).toBe("written by hand\n");
    expect(rule(repo, "index.md")).toBe("# Rules index\n");
  });

  test("keeps stdout as the JSON it promised while the export reports on stderr", () => {
    const repo = pricingRepo(temps);

    const { out, err } = capture(() => verifyCommand(repo, { json: true }));

    expect((JSON.parse(out) as { soft: number; hard: number }).hard).toBe(0);
    expect(err).toContain("3 rule files, 3 written, 0 removed");
  });

  test("still exports, and still fails its own gate, when a citation drifted hard", () => {
    const repo = pricingRepo(temps);
    const spine = pricingSpine(repo);
    spine.traps.push(BRANCH_ONLY_TRAP);
    writeSpine(repo, spine);

    // The export runs after the report and before the gate. The trap verify calls HARD is the
    // one the rules leave out, and neither outcome hides the other.
    const { out, err } = expectEmpoError(1, () => verifyCommand(repo));

    expect(out).toContain("DRIFT  0 soft, 1 hard");
    expect(err).toContain("3 rule files, 3 written, 0 removed, 1 left out");
    expect(rule(repo, MAIN_RULE)).toContain("\n3 traps, each in the rule for the folder it is in");
  });

  test("reports a `scope` entry nothing on disk matches as SOFT, and passes one that matches", () => {
    const repo = pricingRepo(temps);
    const spine = pricingSpine(repo);
    spine.scope = [
      "app/Http/Controllers/CashRegister/",
      "app/Http/Controllers/*/Sale*.php",
      "app/Libraries/Ghost",
      "app/Libraries/Price/*.ghost",
    ];
    writeSpine(repo, spine);

    const { out, err, error } = expectEmpoError(1, () => verifyCommand(repo));

    expect(out).toContain("  SOFT   scope  app/Libraries/Ghost\n");
    expect(out).toContain("  SOFT   scope  app/Libraries/Price/*.ghost\n");
    expect(out).not.toContain("scope  app/Http");
    expect(out).not.toContain("Sale*.php");
    expect(out).toContain("DRIFT  2 soft, 0 hard");
    expect(out).not.toContain("HARD");
    expect(error.message).toBe("2 scope paths in 1 spine drifted");
    expect(error.details.join("\n")).not.toContain("line numbers slipped");
    // The export rides along and leaves out, as `missing`, exactly the two verify reported.
    expect(err).toContain("3 rule files, 3 written, 0 removed, 2 left out");
    expect(rule(repo, MAIN_RULE)).not.toMatch(/Ghost|ghost/);
    expect(rule(repo, MAIN_RULE)).toContain('  - "app/Http/Controllers/CashRegister/**"\n');
  });

  test("names citations and scope paths apart when both drifted", () => {
    const repo = pricingRepo(temps);
    const spine = pricingSpine(repo);
    spine.traps.push(BRANCH_ONLY_TRAP);
    spine.scope = ["app/Libraries/Ghost"];
    writeSpine(repo, spine);

    const { out, error } = expectEmpoError(1, () => verifyCommand(repo));

    expect(out).toContain("DRIFT  1 soft, 1 hard");
    expect(error.message).toBe("1 citation and 1 scope path in 1 spine drifted");
    expect(error.details).toEqual([
      "1 anchor resolved nowhere: the file:line is now fiction, and every claim resting on it is suspect until a human looks.",
      "1 scope path named nothing on disk, and the rules leave out what is not there.",
      "Fix the spine, or fix the code the spine describes, then rerun empo verify.",
    ]);
  });

  test("is not failed by a rules directory outside the repository, only warned", () => {
    const repo = pricingRepo(temps, { rules: "../out" });

    const { out, err } = capture(() => verifyCommand(repo));

    expect(out).toContain("OK  every anchor resolved");
    expect(err).toContain("WARNING  the rules export failed");
    expect(existsSync(join(dirname(repo), "out"))).toBe(false);
  });
});
