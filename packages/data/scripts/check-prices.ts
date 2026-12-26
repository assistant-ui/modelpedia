import * as fs from "node:fs";
import { allModels } from "../src/data.ts";
import type { Model } from "../src/types.ts";

/**
 * Flag token prices that are well-formed but implausible.
 *
 * A scraper reading the wrong column writes a real number from a real price
 * list, so schema validation passes: together published cache-read prices as
 * input prices, and stepfun published them as output prices, on green runs.
 * Three independent signals catch that shape:
 *
 * - order: a cache read never costs much more than fresh input, and output is
 *   never much cheaper than input;
 * - peers: a discount or a premium moves a model's input and output together,
 *   so one of them far from other providers while the other agrees is a misread;
 * - repeats: one price shared by most of a catalog is page furniture, like the
 *   "$1" that fireworks carried on 341 models.
 *
 * Reported, not enforced: promotions and subsidised hosts are real.
 */

/** Models whose tokens are plain text, where the ordering rules hold. */
const TEXT_TYPES = new Set(["chat", "reasoning", "code"]);

/** Output below this share of input is a misread column, not a discount. */
const MIN_OUTPUT_RATIO = 0.5;

/** Hosts round and reprice the two separately; well above input is a misread. */
const MAX_CACHED_RATIO = 1.5;

/** Distance from the median of its peers at which a price needs a look. */
const PEER_FACTOR = 5;
/** Distance within which the other price still counts as agreeing. */
const PEER_AGREES = 2;
const MIN_PEERS = 3;

/** Share of a catalog on one price that no real price list reaches. */
const REPEAT_SHARE = 0.5;
const MIN_REPEATS = 20;

const apart = (a: number, b: number) => Math.max(a / b, b / a);

export interface PriceFinding {
  model: string;
  problem: string;
}

type Priced = Pick<
  Model,
  "id" | "provider" | "status" | "model_type" | "pricing"
>;

/** Same model under different hosts' spellings: drop the owner and separators. */
function peerKey(id: string): string {
  return id
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/[-_.\s]/g, "");
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function findPriceProblems(models: Priced[]): PriceFinding[] {
  const live = models.filter(
    (m) =>
      m.status !== "deprecated" &&
      TEXT_TYPES.has(m.model_type ?? "") &&
      m.pricing,
  );
  const findings: PriceFinding[] = [];
  const report = (m: Priced, problem: string) =>
    findings.push({ model: `${m.provider}/${m.id}`, problem });

  const peers = new Map<string, Priced[]>();
  for (const m of live) {
    const key = peerKey(m.id);
    const group = peers.get(key);
    if (group) group.push(m);
    else peers.set(key, [m]);
  }

  for (const m of live) {
    const { input, output, cached_input: cached } = m.pricing!;
    if (input && cached && cached > input * MAX_CACHED_RATIO) {
      report(m, `cached input $${cached} costs more than input $${input}`);
    }
    if (input && output && output < input * MIN_OUTPUT_RATIO) {
      report(m, `output $${output} is far below input $${input}`);
    }

    const others = peers
      .get(peerKey(m.id))!
      .filter((p) => p.provider !== m.provider)
      .map((p) => p.pricing!)
      .filter((p) => p.input && p.output);
    if (!input || !output || others.length < MIN_PEERS) continue;
    const typical = {
      input: median(others.map((p) => p.input!)),
      output: median(others.map((p) => p.output!)),
    };
    const off = {
      input: apart(input, typical.input),
      output: apart(output, typical.output),
    };
    for (const [field, other] of [
      ["input", "output"],
      ["output", "input"],
    ] as const) {
      if (off[field] > PEER_FACTOR && off[other] < PEER_AGREES) {
        report(
          m,
          `${field} $${m.pricing![field]} against a median of $${typical[field]} at ${others.length} other providers, while ${other} agrees`,
        );
      }
    }
  }

  const catalogs = Map.groupBy(live, (m) => m.provider);
  for (const [provider, catalog] of catalogs) {
    const priced = catalog.filter((m) => m.pricing!.input && m.pricing!.output);
    const byPrice = Map.groupBy(
      priced,
      (m) => `$${m.pricing!.input}/$${m.pricing!.output}`,
    );
    for (const [price, group] of byPrice) {
      if (
        group.length >= MIN_REPEATS &&
        group.length > priced.length * REPEAT_SHARE
      ) {
        findings.push({
          model: provider,
          problem: `${group.length} of ${priced.length} models share the price ${price}`,
        });
      }
    }
  }

  return findings;
}

function main() {
  const findings = findPriceProblems(allModels);
  if (findings.length === 0) {
    console.log("No implausible prices.");
    return;
  }

  console.error(`${findings.length} implausible price(s):`);
  for (const f of findings) console.error(`  ${f.model}: ${f.problem}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        `### ${findings.length} implausible price(s)`,
        "",
        "| Model | Problem |",
        "| --- | --- |",
        ...findings.map((f) => `| \`${f.model}\` | ${f.problem} |`),
        "",
      ].join("\n"),
    );
  }
  process.exit(1);
}

if (import.meta.main) main();
