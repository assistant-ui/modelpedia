import { fetchJson, fetchText, pMap, unescapeHtml } from "./parse.ts";
import {
  assertParsed,
  inferFamily,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertWithSnapshot,
} from "./shared.ts";

/**
 * Fetch Ollama models from their API and library pages.
 * No API key needed.
 */

const sources = readSources("ollama");
const API_URL = sources.api as string;
const LIBRARY_URL = sources.library as string;
const CONCURRENCY = 8;

// ── Types ──

interface OllamaApiModel {
  name: string;
  model: string;
  modified_at: string;
  size: number;
}

interface LibraryModelInfo {
  capabilities: string[];
  paramSizes: number[];
}

// ── Helpers ──

/**
 * Creators by how their models are named. Matched at the start of the name
 * only: "dolphin3" contains "phi", and community fine-tunes such as
 * "medllama2" are not made by the lab whose model they build on.
 */
const CREATORS: [RegExp, string][] = [
  [/^(?:code)?llama(?!-pro|2-|3-(?:chatqa|gradient|groq))|^muse-/, "meta"],
  [/^llama3-chatqa|^nemotron/, "nvidia"],
  [/^(?:code)?qwen|^qwq/, "qwen"],
  [/^(?:code|embedding|function|med|shield|translate)?gemma|^gemini/, "google"],
  [
    /^(?:mistral(?!-openorca|lite)|ministral|mixtral|devstral|codestral|pixtral|magistral|mathstral)/,
    "mistral",
  ],
  [/^deepseek/, "deepseek"],
  [/^glm|^codegeex/, "zai"],
  [/^kimi/, "moonshot"],
  [/^minimax/, "minimax"],
  [/^gpt-oss/, "openai"],
  [/^phi\d?(?:[.-]|$)|^orca2|^wizardlm2/, "microsoft"],
  [/^granite/, "ibm"],
  [/^mimo/, "xiaomi"],
  [/^lfm/, "liquid"],
  [/^falcon/, "tii"],
  [/^rnj/, "essentialai"],
  [/^cogito/, "deepcogito"],
  [/^command-|^aya/, "cohere"],
  [/^stable-code|^stablelm\d?$/, "stability"],
];

export function extractCreator(name: string): string {
  const id = name.toLowerCase();
  return CREATORS.find(([pattern]) => pattern.test(id))?.[1] ?? "unknown";
}

/** Extract parameter count (billions) from an API tag like ":70b", ":235b", ":1t". */
function parseTagParams(modelName: string): number | undefined {
  const tag = modelName.split(":")[1];
  if (!tag) return undefined;
  const bMatch = tag.match(/^(\d+(?:\.\d+)?)b\b/i);
  if (bMatch) return Number.parseFloat(bMatch[1]);
  const tMatch = tag.match(/^(\d+(?:\.\d+)?)t\b/i);
  if (tMatch) return Number.parseFloat(tMatch[1]) * 1000;
  return undefined;
}

/** Map Ollama library-page capability tags to ModelEntry capabilities. */
function mapCapabilities(tags: string[]): Record<string, boolean> {
  const caps: Record<string, boolean> = { streaming: true };
  for (const tag of tags) {
    if (tag === "vision") caps.vision = true;
    if (tag === "tools") caps.tool_call = true;
    if (tag === "thinking") caps.reasoning = true;
  }
  return caps;
}

/** Extract description from Ollama model page meta tags. */
function extractPageDescription(html: string): string | undefined {
  for (const re of [
    /<meta\s+name=["']description["']\s+content=["']([^"']+)["']/i,
    /<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i,
  ]) {
    const m = html.match(re);
    if (m?.[1]) {
      const desc = unescapeHtml(m[1]).trim();
      // Skip generic Ollama tagline
      if (desc.length > 30 && !desc.startsWith("Get up and running"))
        return desc;
    }
  }
  return undefined;
}

/** Extract license from model page text. */
function extractLicense(html: string): string | undefined {
  const patterns: [RegExp, string][] = [
    [/apache[\s-]*2\.0/i, "apache-2.0"],
    [/mit\s+license/i, "mit"],
    [/llama\s+[\d.]+\s+community\s+license/i, "llama-community"],
    [/gemma\s+terms\s+of\s+use/i, "gemma"],
    [/cc-by-nc-4\.0/i, "cc-by-nc-4.0"],
    [/cc-by-sa-4\.0/i, "cc-by-sa-4.0"],
    [/cc-by-4\.0/i, "cc-by-4.0"],
    [/deepseek\s+license/i, "deepseek"],
    [/nvidia\s+open\s+model\s+license/i, "nvidia-open"],
    [/qwen\s+license/i, "qwen"],
    [/tongyi\s+qianwen\s+license/i, "qwen"],
  ];
  for (const [re, license] of patterns) {
    if (re.test(html)) return license;
  }
  return undefined;
}

/** Extract context window from model page (first "XK context" match). */
function extractContextWindow(html: string): number | undefined {
  const m = html.match(/(\d+)[Kk]\s+context/i);
  if (m) {
    const k = Number.parseInt(m[1], 10);
    if (k >= 2 && k <= 2048) return k * 1024;
  }
  return undefined;
}

/** Extract parameters for the default variant from model page. */
function extractPageParams(
  html: string,
  modelName: string,
): { parameters: number; active_parameters?: number } | undefined {
  const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Look for a size tag followed by "latest" within nearby HTML
  // e.g., /library/llama3.3:70b" ... latest
  const tagLatest = html.match(
    new RegExp(
      `/library/${escaped}:(\\d+(?:\\.\\d+)?)b[^"]*"[\\s\\S]{0,300}?latest`,
      "i",
    ),
  );
  if (tagLatest) return { parameters: Number.parseFloat(tagLatest[1]) };

  // "XB total parameters (YB active)" pattern (MoE models)
  const moe = html.match(
    /(\d+(?:\.\d+)?)\s*[Bb]\s+total\s+param[\s\S]{0,30}?(\d+(?:\.\d+)?)\s*[Bb]\s+active/i,
  );
  if (moe)
    return {
      parameters: Number.parseFloat(moe[1]),
      active_parameters: Number.parseFloat(moe[2]),
    };

  // "XB parameter" or "X billion parameter" or "XB total parameter"
  const paramText = html.match(
    /(\d+(?:\.\d+)?)\s*[Bb](?:illion)?\s+(?:total\s+)?param/i,
  );
  if (paramText) return { parameters: Number.parseFloat(paramText[1]) };

  return undefined;
}

// ── Data fetching ──

async function fetchFromApi(): Promise<OllamaApiModel[]> {
  try {
    const json = await fetchJson<{ models: OllamaApiModel[] }>(API_URL);
    return json.models;
  } catch {
    return [];
  }
}

/** Parse the library page, which lists every model, for names and tags. */
export function parseLibrary(html: string): Map<string, LibraryModelInfo> {
  const result = new Map<string, LibraryModelInfo>();
  // One <li> per model, so a model never picks up its neighbour's tags.
  for (const item of html.split(/<li\b/).slice(1)) {
    const name = item.match(/href="\/library\/([\w.-]+)"/)?.[1];
    if (!name || result.has(name)) continue;

    const tags = [...item.matchAll(/<span[^>]*>\s*([^<>]+?)\s*<\/span>/g)].map(
      (match) => match[1].toLowerCase(),
    );
    result.set(name, {
      capabilities: ["vision", "tools", "thinking", "embedding"].filter((cap) =>
        tags.includes(cap),
      ),
      // Size tags like "30b" or "120b"
      paramSizes: [
        ...new Set(
          tags
            .map((tag) => tag.match(/^(\d+(?:\.\d+)?)b$/)?.[1])
            .filter((size) => size !== undefined)
            .map(Number),
        ),
      ],
    });
  }
  return result;
}

async function fetchFromLibrary(): Promise<Map<string, LibraryModelInfo>> {
  try {
    return parseLibrary(await fetchText(LIBRARY_URL));
  } catch (err) {
    console.warn("Could not fetch the library page:", err);
    return new Map();
  }
}

/** Fetch a model's library page for description. */
async function fetchModelPage(name: string): Promise<string | null> {
  try {
    return await fetchText(`https://ollama.com/library/${name}`);
  } catch {
    return null;
  }
}

// ── Main ──

async function main() {
  console.log("Fetching Ollama models...");

  const [apiModels, libraryData] = await Promise.all([
    fetchFromApi(),
    fetchFromLibrary(),
  ]);

  // Group API models by base name, collect params and latest date
  const apiMap = new Map<
    string,
    { allParams: Set<number>; modified_at: string }
  >();
  for (const m of apiModels) {
    const baseName = m.name.split(":")[0];
    const params = parseTagParams(m.name);
    const existing = apiMap.get(baseName);

    if (!existing) {
      apiMap.set(baseName, {
        allParams: params ? new Set([params]) : new Set(),
        modified_at: m.modified_at,
      });
    } else {
      if (params) existing.allParams.add(params);
      if (m.modified_at > existing.modified_at)
        existing.modified_at = m.modified_at;
    }
  }

  // The API alone lists a few dozen cloud models, so going on without the
  // library would retire everything else.
  assertParsed(libraryData.size, "ollama (library)");

  // Merge model names from both sources
  const allNames = [...new Set([...apiMap.keys(), ...libraryData.keys()])];
  console.log(
    `Found ${allNames.length} unique models (${apiMap.size} from API, ${libraryData.size} from library)`,
  );

  // Fetch model pages for descriptions
  console.log(
    `Fetching ${allNames.length} model pages (concurrency: ${CONCURRENCY})...`,
  );
  const pages = await pMap(allNames, fetchModelPage, CONCURRENCY);

  let written = 0;
  for (let i = 0; i < allNames.length; i++) {
    const name = allNames[i];
    const api = apiMap.get(name);
    const library = libraryData.get(name);
    const page = pages[i];

    // Description from model page
    const description = page ? extractPageDescription(page) : undefined;

    // License from model page; default to "open-weight" since Ollama only hosts open models
    const license = (page ? extractLicense(page) : undefined) ?? "open-weight";

    // Context window from model page
    const context_window = page ? extractContextWindow(page) : undefined;

    // Capabilities from library page tags
    const capabilities = mapCapabilities(library?.capabilities ?? []);

    // Release date from API modified_at
    const release_date = api?.modified_at?.split("T")[0];

    // Parameters resolution:
    // 1. API tags — use if all variants agree on one value
    // 2. Library page — use if exactly one param size tag
    // 3. Model page — extract from "latest" variant or description
    let parameters: number | undefined;
    let active_parameters: number | undefined;
    if (api?.allParams.size === 1) {
      parameters = [...api.allParams][0];
    } else if (library?.paramSizes.length === 1) {
      parameters = library.paramSizes[0];
    }
    // Always try model page for MoE active_parameters (and parameters fallback)
    if (page) {
      const pageParams = extractPageParams(page, name);
      if (pageParams) {
        if (!parameters) parameters = pageParams.parameters;
        if (pageParams.active_parameters)
          active_parameters = pageParams.active_parameters;
      }
    }

    // Modalities: if vision capability, model accepts image input
    const modalities = capabilities.vision
      ? { input: ["text", "image"], output: ["text"] }
      : { input: ["text"], output: ["text"] };

    const entry: ModelEntry = {
      id: name,
      name,
      created_by: extractCreator(name),
      family: inferFamily(name),
      model_type: library?.capabilities.includes("embedding")
        ? "embed"
        : undefined,
      description,
      page_url: `https://ollama.com/library/${name}`,
      release_date,
      context_window,
      parameters,
      active_parameters,
      license,
      open_weight: true,
      reasoning_tokens: capabilities.reasoning ? true : undefined,
      capabilities,
      modalities,
    };

    written += upsertWithSnapshot("ollama", entry);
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
