import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The repository the `empo rules` specs run against (test/engine/rules.test.ts and
 * test/commands/rules.test.ts), built from nothing in a temp directory.
 *
 * Built rather than copied from the acme fixture because the export's rules are about folders: a
 * trap in a nested folder under `app/`, one outside `app/`, two in the same folder, a glob beside a
 * literal directory in `guarded`. The acme spine has none of those shapes, and bending a fixture a
 * dozen other specs read to give it them would make every one of those specs harder to trust.
 *
 * Every cited line is found in the file that was just written, never counted by hand, so `empo
 * verify` passes on this repository as built and a spec that wants drift has to cause it.
 */

export const RULES_DIR = ".ai/rules";

export const SALE_FILE = "app/Http/Controllers/CashRegister/SaleController.php";
export const REFUND_FILE = "app/Http/Controllers/CashRegister/RefundController.php";
export const CALCULATOR_FILE = "app/Libraries/Price/PriceCalculator.php";
export const KIOSK_FILE = "resources/views/kiosk/pay.blade.php";
export const TEST_FILE = "tests/PriceTest.php";
/** Cited by the optional fourth trap and never written: code that only exists on another branch. */
export const BRANCH_ONLY_FILE = "app/Http/Controllers/Kiosk/TipController.php";

/** Longer than 90 characters, so the report has something to cut. */
export const BRANCH_ONLY_WHAT =
  "Adds the tip after the total was stored, so the receipt and the payment disagree by exactly the tip.";

/** Enough config to load, as in test/commands/verify.test.ts. The specs add `rules` to it. */
export const MINIMAL_CONFIG = {
  version: 1,
  roots: [{ path: ".", lang: "php" }],
  packs: { php: { version: "^1" } },
};

const SOURCES: Record<string, string> = {
  [SALE_FILE]: [
    "<?php",
    "",
    "class SaleController",
    "{",
    "    public function store($request)",
    "    {",
    "        $total = $request->amount * 1.21;",
    "    }",
    "}",
    "",
  ].join("\n"),
  [REFUND_FILE]: [
    "<?php",
    "",
    "class RefundController",
    "{",
    "    public function store($sale)",
    "    {",
    "        $refund = $sale->total;",
    "    }",
    "}",
    "",
  ].join("\n"),
  [CALCULATOR_FILE]: [
    "<?php",
    "",
    "class PriceCalculator",
    "{",
    "    public function total($subtotal)",
    "    {",
    "        return $subtotal + $this->tax($subtotal);",
    "    }",
    "}",
    "",
  ].join("\n"),
  [KIOSK_FILE]: ["<div>", "    <span>{{ $price }}</span>", "</div>", ""].join("\n"),
  [TEST_FILE]: [
    "<?php",
    "",
    "class PriceTest",
    "{",
    "    public function test_total()",
    "    {",
    "        $this->assertSame(1210, $total);",
    "        $this->assertSame(210, $tax);",
    "    }",
    "}",
    "",
  ].join("\n"),
};

export function write(repo: string, path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

export function read(repo: string, path: string): string {
  return readFileSync(join(repo, path), "utf8");
}

/** The line an anchor really sits on, read from the file, never counted by hand. */
function lineOf(repo: string, path: string, anchor: string): number {
  const index = read(repo, path)
    .split("\n")
    .findIndex((line) => line.includes(anchor.trim()));
  if (index === -1) throw new Error(`no line of ${path} contains "${anchor.trim()}"`);
  return index + 1;
}

export interface Spine {
  version: 1;
  name: string;
  principle?: string;
  hops: {
    n: number;
    title: string;
    entry?: string;
    file: string;
    line: number;
    anchor: string;
    note?: string;
  }[];
  guarded: string[];
  scope?: string[];
  assertionTerms: string[];
  invariants: {
    id: number;
    statement: string;
    citation?: { file: string; line: number; anchor: string };
  }[];
  traps: { what: string; file: string; line: number; anchor: string }[];
}

/**
 * The `pricing` spine. Three traps that resolve: two in one nested folder under `app/`, written
 * in the opposite order to how their files sort, and one outside `app/` whose anchor carries the
 * indentation of the line it was copied from, which is how a spine really stores one.
 */
export function pricingSpine(repo: string): Spine {
  const cite = (file: string, anchor: string) => ({
    file,
    line: lineOf(repo, file, anchor),
    anchor,
  });
  return {
    version: 1,
    name: "pricing",
    principle: "A price is computed once, in cents.",
    hops: [
      {
        n: 1,
        title: "sale entry",
        entry: "SaleController::store",
        ...cite(SALE_FILE, "public function store($request)"),
        note: "Every sale starts here.",
      },
      {
        n: 2,
        title: "total resolution",
        entry: "PriceCalculator::total",
        ...cite(CALCULATOR_FILE, "return $subtotal + $this->tax($subtotal);"),
        note: "The sole funnel.",
      },
    ],
    // A literal directory, and a glob whose static base exists. The hop files join them.
    guarded: ["app/Libraries/Price", "app/Http/Controllers/**/*.php"],
    assertionTerms: ["assertSame"],
    invariants: [
      {
        id: 1,
        statement: "The total is an integer number of cents.",
        citation: cite(TEST_FILE, "assertSame(1210, $total)"),
      },
      {
        id: 2,
        statement: "Tax is part of the total, never added after it.",
        citation: cite(TEST_FILE, "        $this->assertSame(210, $tax);"),
      },
    ],
    traps: [
      {
        what: "Recomputes the total instead of asking the calculator.",
        ...cite(SALE_FILE, "$total = $request->amount * 1.21;"),
      },
      {
        what: "Shows the price it was handed, not the stored one.",
        ...cite(KIOSK_FILE, "    <span>{{ $price }}</span>"),
      },
      {
        what: "Refunds the stored total, so a repriced sale refunds the old amount.",
        ...cite(REFUND_FILE, "$refund = $sale->total;"),
      },
    ],
  };
}

/** The trap that cites a file this checkout does not have. */
export const BRANCH_ONLY_TRAP = {
  what: BRANCH_ONLY_WHAT,
  file: BRANCH_ONLY_FILE,
  line: 12,
  anchor: "        $total += $tip;",
};

export function writeConfig(repo: string, extra: Record<string, unknown>): void {
  write(repo, ".empo/config.json", `${JSON.stringify({ ...MINIMAL_CONFIG, ...extra }, null, 2)}\n`);
}

export function writeSpine(repo: string, spine: Spine): void {
  write(repo, `.empo/spines/${spine.name}.json`, `${JSON.stringify(spine, null, 2)}\n`);
}

export function writeFlows(repo: string, flows: Record<string, unknown>): void {
  write(repo, ".empo/flows.json", `${JSON.stringify({ version: 1, flows }, null, 2)}\n`);
}

/** The source files and a config, and nothing curated yet: no spine, no flows. */
export function bareRepo(temps: string[], config: Record<string, unknown>): string {
  // One level down, so the directory beside the repository is this spec's own too: a `rules` path
  // that climbs out lands somewhere a spec can look at, not in the temp root every spec shares.
  const parent = mkdtempSync(join(tmpdir(), "empo-rules-"));
  temps.push(parent);
  const repo = join(parent, "repo");
  for (const [path, content] of Object.entries(SOURCES)) write(repo, path, content);
  writeConfig(repo, config);
  return repo;
}

/** The source files, the pricing spine, and `rules` pointed at `.ai/rules` unless told otherwise. */
export function pricingRepo(
  temps: string[],
  config: Record<string, unknown> = { rules: RULES_DIR },
): string {
  const repo = bareRepo(temps, config);
  writeSpine(repo, pricingSpine(repo));
  return repo;
}
