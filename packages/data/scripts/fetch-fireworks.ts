import { extractPrice, fetchText, stripHtml } from "./parse.ts";
import {
  assertParsed,
  buildPricing,
  columnIndex,
  inferFamily,
  inferParameters,
  type ModelEntry,
  parseMarkdownTable,
  readSources,
  runGenerate,
  upsertWithSnapshot,
} from "./shared.ts";

/**
 * Fetch Fireworks AI models. No API key needed.
 *
 * The sitemap and model pages give the catalog; prices come only from the
 * serverless pricing docs. Model pages render theirs client-side, and the "$1"
 * element references in their payload once passed for a $1 price on 341 models.
 */

const sources = readSources("fireworks");
const MODELS_PAGE = sources.docs as string;
const MODEL_BASE = `${(sources.docs as string).replace(/\/$/, "")}/`;

// ── Get model slugs ──

async function fetchModelSlugs(): Promise<string[]> {
  const xml = await fetchText(new URL("/sitemap.xml", MODELS_PAGE).href);
  return [
    ...new Set(
      [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
        .map((m) => m[1])
        .filter((url) => url.startsWith(MODEL_BASE))
        .map((url) => url.slice(MODEL_BASE.length).replace(/\/$/, ""))
        .filter((slug) => /^[\w.-]+\/[\w.-]+$/.test(slug)),
    ),
  ];
}

// ── Fetch model detail ──

interface FireworksModel {
  slug: string;
  page_url: string;
  context_window?: number;
  created_by: string;
}

function inferCreator(slug: string): string {
  const s = slug.toLowerCase();
  if (s.includes("llama") || s.includes("maverick")) return "meta";
  if (s.includes("qwen")) return "qwen";
  if (s.includes("deepseek")) return "deepseek";
  if (s.includes("mistral") || s.includes("mixtral") || s.includes("ministral"))
    return "mistral";
  if (s.includes("gemma")) return "google";
  if (s.includes("gpt-oss")) return "openai";
  if (s.includes("glm")) return "zai";
  if (s.includes("kimi")) return "moonshot";
  if (s.includes("flux")) return "black-forest-labs";
  if (s.includes("ssd")) return "stability";
  if (s.includes("whisper")) return "openai";
  if (s.includes("cogito")) return "cogito";
  if (s.includes("minimax")) return "minimax";
  // publisher prefix: "fireworks/xxx" → fireworks
  const slash = slug.indexOf("/");
  if (slash > 0) return slug.slice(0, slash);
  return "fireworks";
}

async function fetchDetail(slug: string): Promise<FireworksModel | null> {
  try {
    const html = await fetchText(`${MODEL_BASE}${slug}`);
    const text = stripHtml(html);

    // Context window — match "Context Length 131.1k tokens" or "context length of 163,840"
    let contextWindow: number | undefined;
    const ctxK = text.match(/Context\s*Length\s*([\d.]+)\s*[kK]\s*tokens/i);
    const ctxNum = text.match(
      /context\s*length\s*(?:of\s*)?([\d,]+)\s*tokens/i,
    );
    if (ctxK) {
      contextWindow = Math.round(Number(ctxK[1]) * 1000);
    } else if (ctxNum) {
      contextWindow = Number(ctxNum[1].replace(/,/g, ""));
    }

    return {
      slug,
      page_url: `${MODEL_BASE}${slug}`,
      context_window: contextWindow,
      created_by: inferCreator(slug),
    };
  } catch {
    return null;
  }
}

// ── Pricing ──

/**
 * Serverless prices by model slug. A cell packs "input / cached / output", and
 * a model's Fast, Flex and regional rows link to the same slug after its base
 * row, so the first row wins.
 */
export function parsePricing(
  md: string,
): Map<string, Record<string, unknown> | undefined> {
  const prices = new Map<string, Record<string, unknown> | undefined>();
  let standard = -1;
  for (const [first, ...rest] of parseMarkdownTable(
    md.replace(/\\\$/g, "$").split("\n"),
  )) {
    if (/^model$/i.test(first)) {
      standard = columnIndex(rest, /^standard$/i);
      continue;
    }
    const slug = first.match(/\/models\/([\w.-]+\/[\w.-]+)\)/)?.[1];
    if (!slug || standard === -1 || prices.has(slug)) continue;
    const cells = (rest[standard] ?? "").split(" / ");
    if (cells.length !== 3) continue;
    const [input, cached, output] = cells.map(extractPrice);
    prices.set(slug, buildPricing({ input, output, cached_input: cached }));
  }
  return prices;
}

// ── Main ──

async function main() {
  console.log("Fetching Fireworks AI models...");

  const allSlugs = await fetchModelSlugs();
  // Skip internal/test pages
  const slugs = allSlugs.filter((s) => {
    const l = s.toLowerCase();
    return !l.includes("playground");
  });
  console.log(`Found ${slugs.length} model slugs (from ${allSlugs.length})`);
  assertParsed(slugs.length, "fireworks");

  const pricing = parsePricing(await fetchText(sources.pricing as string));
  console.log(`Parsed ${pricing.size} serverless prices`);
  assertParsed(pricing.size, "fireworks (pricing)");

  // Fetch details in batches of 10
  const details: FireworksModel[] = [];
  for (let i = 0; i < slugs.length; i += 10) {
    const batch = slugs.slice(i, i + 10);
    const results = await Promise.all(batch.map(fetchDetail));
    for (const r of results) {
      if (r) details.push(r);
    }
    if (i % 50 === 0 && i > 0) console.log(`  ...${i}/${slugs.length}`);
  }
  console.log(`Fetched ${details.length} model details`);

  let written = 0;
  for (const m of details) {
    // Use the part after the last "/" as the model name
    const parts = m.slug.split("/");
    const shortName = parts[parts.length - 1];

    const entry: ModelEntry = {
      id: m.slug,
      name: shortName,
      created_by: m.created_by,
      family: inferFamily(shortName),
      page_url: m.page_url,
      context_window: m.context_window,
      capabilities: { streaming: true },
      pricing: pricing.get(m.slug),
    };

    const params = inferParameters(shortName);
    if (params) {
      entry.parameters = params.parameters;
      if (params.active_parameters)
        entry.active_parameters = params.active_parameters;
    }

    written += upsertWithSnapshot("fireworks", entry);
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
