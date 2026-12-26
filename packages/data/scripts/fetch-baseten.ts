import type { Modality } from "../src/types.ts";
import {
  fetchText,
  jsonAt,
  parsePrice,
  pMap,
  reactPayload,
  unescapeHtml,
} from "./parse.ts";
import {
  assertParsed,
  buildPricing,
  inferFamily,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertModel,
} from "./shared.ts";

/**
 * Fetch Baseten's model library: the list the library page is rendered from,
 * then the spec table of each model's own page.
 *
 * The page also links blog posts, authors and customer sites, so matching
 * model-like words in its HTML made models of "philip-kiely" and
 * "gpt-2-to-kimi-k3-explained". No API key needed.
 */

const sources = readSources("baseten");
const LIBRARY_URL = sources.docs as string;
const CONCURRENCY = 8;

/** Baseten's publisher slugs where we use another id; the rest match. */
const PUBLISHERS: Record<string, string> = {
  "deep-cogito": "deepcogito",
  gemma: "google",
  "meta-ai": "meta",
  "microsoft-ai": "microsoft",
  "mistral-ai": "mistral",
  "moonshot-ai": "moonshot",
  pipecat: "pipecat-ai",
  "thinking-machines-lab": "thinkingmachines",
  "voyage-ai": "voyage",
  "xiaomi-mimo": "xiaomi",
  "z-ai": "zai",
};

/** Model type by library section, most specific first. */
const TYPES: [string, ModelEntry["model_type"]][] = [
  ["content-moderation", "moderation"],
  ["system-one", "classification"],
  ["image-generation", "image"],
  ["image-to-video", "video"],
  ["text-to-speech", "tts"],
  ["speech-to-speech", "audio"],
  ["transcription", "transcription"],
  ["embedding", "embed"],
  ["llms", "chat"],
  ["image-to-text", "chat"],
];

interface LibraryItem {
  slug: string;
  name: string;
  releaseDate?: string;
  /** Publisher slugs, e.g. "z-ai" */
  publisher: string[];
  /** Section slugs, e.g. "model-apis", "llms", "text-to-speech" */
  tag: string[];
}

/** Read the library's own model list, one entry per slug. */
export function parseLibrary(html: string): LibraryItem[] {
  const payload = reactPayload(html);
  const items = new Map<string, LibraryItem>();
  for (const match of payload.matchAll(/\{"id":"[\w-]+","name":"/g)) {
    const json = jsonAt(payload, match.index);
    if (!json) continue;
    const item = JSON.parse(json) as {
      name: string;
      releaseDate?: string;
      url?: string;
      filters?: { tag?: string[]; publisher?: string[] };
    };
    const slug = item.url?.match(/^\/library\/([a-z0-9_-]+)\/$/)?.[1];
    if (!slug || !item.filters) continue;
    items.set(slug, {
      slug,
      name: item.name,
      releaseDate: item.releaseDate,
      publisher: item.filters.publisher ?? [],
      tag: item.filters.tag ?? [],
    });
  }
  return [...items.values()];
}

interface ModelSpecs {
  description?: string;
  license?: string;
  parameters?: number;
  active_parameters?: number;
  /** As the page words them, e.g. "text" or "reranked list" */
  input: string[];
  output: string[];
  pricing?: ModelEntry["pricing"];
}

/** Billions in a size like "754B-A40B", "2.8T-A104B" or "600M". */
function parseSize(size: string): Partial<ModelSpecs> {
  const match = size.match(
    /^(\d+(?:\.\d+)?)([MBT])\b(?:-A(\d+(?:\.\d+)?)B$)?/i,
  );
  if (!match) return {};
  const scale = { m: 0.001, b: 1, t: 1000 }[match[2].toLowerCase()] ?? 1;
  return {
    parameters: Number((Number(match[1]) * scale).toFixed(4)),
    active_parameters: match[3] ? Number(match[3]) : undefined,
  };
}

function parseLicense(license: string): string {
  if (
    /proprietary|commercial license/i.test(license) &&
    !/non-commercial/i.test(license)
  )
    return "proprietary";
  if (/^apache 2\.0$/i.test(license)) return "apache-2.0";
  if (/^mit$/i.test(license)) return "mit";
  return license;
}

/** Read the "Model details" and token pricing tables of a model page. */
export function parseModelPage(html: string): ModelSpecs {
  const specs = new Map<string, string>();
  for (const [, key, value] of html.matchAll(
    /<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/g,
  )) {
    if (!specs.has(key)) specs.set(key, unescapeHtml(value).trim());
  }
  const list = (key: string) =>
    (specs.get(key) ?? "").toLowerCase().split(/,\s*/).filter(Boolean);
  const license = specs.get("License");
  const description = html.match(
    /<meta name="description" content="([^"]*)"/,
  )?.[1];

  // Some pages list training prices too, so only trust the token table.
  const input = html.includes("Pricing per 1M tokens")
    ? parsePrice(specs.get("Input") ?? "")
    : undefined;
  return {
    description: description ? unescapeHtml(description).trim() : undefined,
    license:
      license && license !== "Custom" ? parseLicense(license) : undefined,
    ...parseSize(specs.get("Size") ?? ""),
    input: list("Input modalities"),
    output: list("Output modalities"),
    pricing:
      input == null
        ? undefined
        : buildPricing({
            input,
            output: parsePrice(specs.get("Output") ?? ""),
            cached_input: parsePrice(specs.get("Cache input") ?? ""),
          }),
  };
}

/** What a type puts out, whatever a page's spec table says. */
const TYPE_OUTPUT: Partial<Record<string, Modality>> = {
  image: "image",
  video: "video",
  tts: "audio",
};

/**
 * Sections are broad: rerankers sit under embedding and a video model under
 * image generation, so what a model puts out decides first.
 */
export function typeOf(
  slug: string,
  tags: string[],
  outputs: string[],
): ModelEntry["model_type"] {
  if (outputs.includes("reranked list") || slug.includes("rerank")) {
    return "rerank";
  }
  if (outputs.includes("image")) return "image";
  if (outputs.includes("video")) return "video";
  return TYPES.find(([tag]) => tags.includes(tag))?.[1] ?? "other";
}

function toModalities(
  { input, output }: ModelSpecs,
  model_type: ModelEntry["model_type"],
): ModelEntry["modalities"] {
  const known = (values: string[]) =>
    values.filter((value): value is Modality =>
      ["text", "image", "audio", "video"].includes(value),
    );
  if (known(input).length === 0) return undefined;
  const outputs = new Set(known(output));
  const typical = TYPE_OUTPUT[model_type ?? ""];
  if (typical && !outputs.has(typical)) {
    outputs.clear();
    outputs.add(typical);
  }
  // Embeddings, rankings, decisions and labels are returned as text.
  if (outputs.size === 0) outputs.add("text");
  return { input: known(input), output: [...outputs] };
}

async function main() {
  console.log("Fetching Baseten models...");

  const items = parseLibrary(await fetchText(LIBRARY_URL));
  assertParsed(items.length, "baseten (library)");
  console.log(`Found ${items.length} library models, fetching their pages...`);

  const pages = await pMap(
    items,
    async (item) => {
      try {
        return parseModelPage(await fetchText(`${LIBRARY_URL}${item.slug}/`));
      } catch (err) {
        console.warn(`  ${item.slug}: could not read its page:`, err);
        return undefined;
      }
    },
    CONCURRENCY,
  );
  assertParsed(
    pages.filter((page) => page?.input.length).length,
    "baseten (model pages)",
  );

  let written = 0;
  for (const [index, item] of items.entries()) {
    const page = pages[index];
    const publisher = item.publisher[0] ?? "unknown";
    const model_type = typeOf(item.slug, item.tag, page?.output ?? []);
    const isChat = model_type === "chat";

    const entry: ModelEntry = {
      id: item.slug,
      name: item.name,
      created_by: PUBLISHERS[publisher] ?? publisher,
      family: inferFamily(item.slug),
      status: "active",
      model_type,
      page_url: `${LIBRARY_URL}${item.slug}/`,
      release_date: item.releaseDate,
      description: page?.description,
      license: page?.license,
      open_weight: page?.license ? page.license !== "proprietary" : undefined,
      parameters: page?.parameters,
      active_parameters: page?.active_parameters,
      pricing: page?.pricing,
      capabilities: isChat
        ? {
            streaming: true,
            vision: page?.input.includes("image") || undefined,
          }
        : undefined,
      modalities: page ? toModalities(page, model_type) : undefined,
    };

    written += upsertModel("baseten", entry) ? 1 : 0;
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
