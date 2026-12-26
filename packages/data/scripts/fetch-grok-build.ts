import { fetchMarkdown } from "./parse.ts";
import {
  assertParsed,
  buildPricing,
  inferFamily,
  inferParameters,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertModel,
} from "./shared.ts";

/**
 * Fetch Grok Build models (Cursor until November 2026). No API key needed.
 *
 * The pricing page lists every model as one line:
 *   * GPT-6 Sol (OpenAI): input $2/M, cache write $2.5/M, cache read $0.2/M, output $10/M
 */

export interface PricedModel {
  id: string;
  name: string;
  vendor: string;
  /** Listed under "Older models", which the product no longer offers by default. */
  older: boolean;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
}

/** The product's own models are credited to it; the page names its owner. */
const OWN_MODEL = /^composer/;

const VENDORS: Record<string, string> = {
  spacexsi: "xai",
  "z.ai": "zai",
};

function toModelId(name: string): string {
  return name
    .replace(/\(fast(?: mode)?\)/gi, "Fast")
    .replace(/[()]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "-");
}

/** "$0.2/M" → 0.2, "free" → 0, "-" → undefined. */
function rate(cell: string): number | undefined {
  if (/^free$/i.test(cell)) return 0;
  const m = cell.match(/^\$(\d+(?:\.\d+)?)\/M$/);
  return m ? Number(m[1]) : undefined;
}

export function parsePricing(md: string): PricedModel[] {
  const models = new Map<string, PricedModel>();
  let older = false;
  for (const line of md.split("\n")) {
    const heading = line.match(/^#{2,}\s+(.+)/)?.[1];
    if (heading) older = /older models/i.test(heading);

    const item = line.match(/^\*\s+(.+) \(([^()]+)\):\s+(input\s.+)$/);
    if (!item) continue;
    const rates = new Map(
      item[3].split(",").map((part) => {
        const m = part.trim().match(/^(.+?)\s+(\S+)$/);
        return [m?.[1] ?? "", m?.[2] ?? ""] as const;
      }),
    );
    const id = toModelId(item[1]);
    if (models.has(id)) continue;
    models.set(id, {
      id,
      name: item[1],
      vendor: item[2],
      older,
      input: rate(rates.get("input") ?? ""),
      output: rate(rates.get("output") ?? ""),
      cacheWrite: rate(rates.get("cache write") ?? ""),
      cacheRead: rate(rates.get("cache read") ?? ""),
    });
  }
  return [...models.values()];
}

function creatorOf(model: PricedModel): string {
  if (OWN_MODEL.test(model.id)) return "grok-build";
  const vendor = model.vendor.toLowerCase();
  return VENDORS[vendor] ?? vendor;
}

async function main() {
  console.log("Fetching Grok Build models...");
  const sources = readSources("grok-build");
  const models = parsePricing(await fetchMarkdown(sources.pricing as string));
  console.log(`Parsed ${models.length} models`);
  assertParsed(models.length, "grok-build");

  let written = 0;
  for (const model of models) {
    const creator = creatorOf(model);
    const vision = ["anthropic", "openai", "google"].includes(creator);
    const entry: ModelEntry = {
      id: model.id,
      name: model.name,
      created_by: creator,
      family: inferFamily(model.id),
      status: model.older ? "deprecated" : "active",
      capabilities: {
        streaming: true,
        tool_call: true,
        ...(vision ? { vision: true } : {}),
        ...(/claude|gpt-[5-9]|grok|gemini/.test(model.id)
          ? { reasoning: true }
          : {}),
      },
      modalities: {
        input: vision ? ["text", "image"] : ["text"],
        output: model.id.includes("image") ? ["text", "image"] : ["text"],
      },
      ...inferParameters(model.id),
      pricing: buildPricing({
        input: model.input,
        output: model.output,
        cached_input: model.cacheRead,
        cache_write: model.cacheWrite,
      }),
      page_url: sources.page as string,
    };
    if (upsertModel("grok-build", entry)) written++;
  }

  console.log(`Wrote ${written} models`);
  runGenerate();
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
