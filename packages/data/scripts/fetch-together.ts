import {
  extractPrice,
  fetchText,
  parseTokenCount,
  pMap,
  stripHtml,
  unescapeHtml,
} from "./parse.ts";
import {
  createdByFromModelId,
  modalitiesForType,
} from "./provider-fetch-utils.ts";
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
 * Fetch Together AI models. No API key needed.
 *
 * 1. The serverless docs page is the catalog: its tables carry the API model
 *    string and one labelled column per price.
 * 2. The marketing pages only add a description and a link. They mix a model's
 *    own price with those of the models they cross-sell, so prices never come
 *    from there.
 *
 * Marketing pages without an API model string are dedicated-only deployments
 * with no public id or per-token price, and are not catalogued.
 */

export interface TogetherModel {
  id: string;
  name: string;
  model_type: ModelEntry["model_type"];
  vision?: boolean;
  tool_call?: boolean;
  structured_output?: boolean;
  context_window?: number;
  quantization?: string;
  pricing?: Record<string, unknown>;
  pricing_notes?: string[];
}

const isYes = (cell: string | undefined) => /^yes$/i.test(cell ?? "");

/** "$0.30" → 0.3, "Free" → 0, "-" → undefined. */
function priceCell(cell: string | undefined): number | undefined {
  if (!cell) return undefined;
  return /^free$/i.test(cell) ? 0 : extractPrice(cell);
}

export function parseCatalog(md: string): TogetherModel[] {
  const models = new Map<string, TogetherModel>();

  for (const section of md.split(/^(?=## )/m)) {
    const title = section.match(/^## (.+)/)?.[1] ?? "";
    const rows = parseMarkdownTable(section.replace(/\\\$/g, "$").split("\n"));
    if (rows.length < 2) continue;
    const [header, ...body] = rows;
    const id = columnIndex(header, /model string/i);
    // The US-only table reprices listed models and has no model string.
    if (id === -1) continue;
    const name = columnIndex(header, /^model name/i);

    if (/audio/i.test(title)) {
      const modality = columnIndex(header, /^modality/i);
      const pricing = columnIndex(header, /^pricing/i);
      for (const row of body) {
        const tts = /text-to-speech/i.test(row[modality] ?? "");
        models.set(row[id], {
          id: row[id],
          name: row[name],
          model_type: tts ? "tts" : "transcription",
          pricing_notes: row[pricing] ? [row[pricing]] : undefined,
        });
      }
      continue;
    }

    const context = columnIndex(header, /^context/i);
    const input = columnIndex(header, /^input pric/i);
    const cached = columnIndex(header, /^cached input pric/i);
    const output = columnIndex(header, /^output pric/i);
    const quantization = columnIndex(header, /^quantization/i);
    const tools = columnIndex(header, /^function calling/i);
    const structured = columnIndex(header, /^structured/i);
    if (input === -1 || output === -1) {
      throw new Error(`together: "${title}" table lost its price columns`);
    }
    const vision = /vision/i.test(title);

    for (const row of body) {
      const listed = models.get(row[id]);
      if (listed) {
        if (vision) listed.vision = true;
        continue;
      }
      const quant = row[quantization];
      models.set(row[id], {
        id: row[id],
        name: row[name],
        model_type: "chat",
        vision: vision || undefined,
        tool_call: isYes(row[tools]) || undefined,
        structured_output: isYes(row[structured]) || undefined,
        context_window: parseTokenCount(row[context] ?? ""),
        quantization: quant && quant !== "-" ? quant.toLowerCase() : undefined,
        pricing: buildPricing({
          input: priceCell(row[input]),
          output: priceCell(row[output]),
          cached_input: priceCell(row[cached]),
        }),
      });
    }
  }

  return [...models.values()];
}

/** The API model string and description a marketing page documents. */
export function parseModelPage(html: string): {
  id?: string;
  description?: string;
} {
  const code = unescapeHtml(html.replace(/<script[\s\S]*?<\/script>/g, " "));
  const tag = (html.match(/<meta\b[^>]*>/g) ?? []).find((t) =>
    /name="description"/.test(t),
  );
  const description = tag?.match(/content="([^"]*)"/)?.[1];
  return {
    id: code.match(/"model"\s*:\s*"([\w.-]+\/[\w.-]+)"/)?.[1],
    description: description
      ? stripHtml(unescapeHtml(description)) || undefined
      : undefined,
  };
}

async function fetchModelPages(modelsPage: string) {
  const html = await fetchText(modelsPage);
  const slugs = [
    ...new Set(
      [...html.matchAll(/href="\/models\/([\w.-]+)"/g)].map((m) => m[1]),
    ),
  ];
  const pages = new Map<string, { url: string; description?: string }>();
  await pMap(
    slugs,
    async (slug) => {
      const url = `${modelsPage.replace(/\/$/, "")}/${slug}`;
      try {
        const page = parseModelPage(await fetchText(url));
        if (page.id) pages.set(page.id, { url, description: page.description });
      } catch (err) {
        console.warn(`  could not read ${url}: ${err}`);
      }
    },
    5,
  );
  return pages;
}

async function main() {
  console.log("Fetching Together AI models...");
  const sources = readSources("together");

  const models = parseCatalog(await fetchText(sources.serverless as string));
  console.log(`Parsed ${models.length} serverless models`);
  assertParsed(models.length, "together");

  const pages = await fetchModelPages(sources.docs as string);
  console.log(`Matched ${pages.size} model pages`);

  let written = 0;
  for (const m of models) {
    const page = pages.get(m.id);
    const isChat = m.model_type === "chat";
    const entry: ModelEntry = {
      id: m.id,
      name: m.name,
      created_by: createdByFromModelId(m.id, "together"),
      family: inferFamily(m.id),
      description: page?.description,
      status: "active",
      model_type: m.model_type,
      context_window: m.context_window,
      capabilities: isChat
        ? {
            streaming: true,
            ...(m.vision ? { vision: true } : {}),
            ...(m.tool_call ? { tool_call: true } : {}),
            ...(m.structured_output ? { structured_output: true } : {}),
          }
        : undefined,
      modalities: modalitiesForType(m.model_type, m.vision ? "vision" : ""),
      ...inferParameters(m.id),
      pricing: m.pricing,
      pricing_notes: m.pricing_notes,
      page_url: page?.url ?? (sources.docs as string),
    };
    if (m.quantization) entry.quantization = m.quantization;
    written += upsertWithSnapshot("together", entry);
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
