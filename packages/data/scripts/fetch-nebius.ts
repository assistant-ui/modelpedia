import { fetchText } from "./parse.ts";
import { createdByFromModelId, enrichEntry } from "./provider-fetch-utils.ts";
import {
  assertParsed,
  buildPricing,
  filterModalities,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertModel,
} from "./shared.ts";

/**
 * Fetch Nebius Token Factory models. No API key needed.
 *
 * The marketing site's model page embeds the whole catalog as structured data:
 * API model ids, prices, specs and capabilities. It replaced a detour through
 * OpenRouter, which delisted every Nebius endpoint in December 2026 and never
 * carried Nebius's own model ids.
 */

interface NebiusModel {
  id: string;
  name: string;
  description?: string;
  inputModalities?: string[];
  outputModalities?: string[];
  catalogUrl?: string;
  specs?: {
    parameterCountBillions?: number | null;
    contextWindowTokens?: number | null;
    quantization?: string | null;
  };
  capabilities?: {
    toolCalling?: boolean | null;
    reasoning?: boolean | null;
    visionInput?: boolean | null;
    structuredOutput?: boolean | null;
    streaming?: boolean | null;
  };
  availability?: { public_endpoint?: boolean };
  isDeprecated?: boolean;
  prices?: {
    inputPer1M?: number | null;
    cachedInputPer1M?: number | null;
    outputPer1M?: number | null;
  };
}

/** The catalog embedded in the page, limited to models with a public endpoint. */
export function parseCatalog(html: string): NebiusModel[] {
  const json = html.match(
    /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/,
  )?.[1];
  if (!json) throw new Error("nebius: the page has no embedded data");
  const models = JSON.parse(json)?.props?.pageProps?.tokenFactoryCatalog
    ?.models as NebiusModel[] | undefined;
  if (!Array.isArray(models)) {
    throw new Error("nebius: the embedded data has no model catalog");
  }
  return models.filter((m) => m.availability?.public_endpoint);
}

export function toEntry(model: NebiusModel): ModelEntry {
  const { capabilities: caps, specs, prices } = model;
  const embedding = model.outputModalities?.includes("embedding");
  const entry = enrichEntry(
    {
      id: model.id,
      name: model.name,
      created_by: createdByFromModelId(model.id, "nebius"),
      status: model.isDeprecated ? "deprecated" : "active",
      model_type: embedding ? "embed" : "chat",
      context_window: specs?.contextWindowTokens ?? undefined,
      parameters: specs?.parameterCountBillions ?? undefined,
      page_url: model.catalogUrl,
      modalities: filterModalities(
        model.inputModalities ?? ["text"],
        embedding ? ["text"] : (model.outputModalities ?? ["text"]),
      ) as ModelEntry["modalities"],
      // Stated for every model, so an absent capability is a real "no" and the
      // description must not be mined for one.
      capabilities: embedding
        ? undefined
        : {
            streaming: caps?.streaming ?? true,
            tool_call: caps?.toolCalling ?? false,
            reasoning: caps?.reasoning ?? false,
            vision: caps?.visionInput ?? false,
            structured_output: caps?.structuredOutput ?? false,
          },
      pricing: buildPricing({
        input: prices?.inputPer1M,
        output: prices?.outputPer1M,
        cached_input: prices?.cachedInputPer1M,
      }),
    },
    { description: embedding ? undefined : model.description },
  );
  if (embedding) entry.description = model.description;
  if (specs?.quantization) {
    entry.quantization = specs.quantization.toLowerCase();
  }
  return entry;
}

async function main() {
  console.log("Fetching Nebius Token Factory models...");
  const sources = readSources("nebius");
  const models = parseCatalog(await fetchText(sources.models as string));
  console.log(`Parsed ${models.length} models`);
  assertParsed(models.length, "nebius");

  let written = 0;
  for (const model of models) {
    written += upsertModel("nebius", toEntry(model)) ? 1 : 0;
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
