import { fetchText, jsonAt, reactPayload } from "./parse.ts";
import {
  assertParsed,
  inferFamily,
  inferParameters,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertModel,
} from "./shared.ts";

/**
 * Fetch Baseten models from the list the library page is rendered from.
 *
 * The page also links blog posts, authors and customer sites, so matching
 * model-like words in its HTML made models of "philip-kiely" and
 * "gpt-2-to-kimi-k3-explained". No API key needed.
 */

const sources = readSources("baseten");
const LIBRARY_URL = sources.docs as string;

const FAMILIES =
  /(?:llama|qwen|deepseek|nemotron|nvidia|mistral|gemma|phi|gpt|whisper|voxtral|ultravox|orpheus|stable)[\w-]/;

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

const CREATOR_MAP: Record<string, string> = {
  llama: "meta",
  qwen: "qwen",
  deepseek: "deepseek",
  nemotron: "nvidia",
  nvidia: "nvidia",
  mistral: "mistral",
  gemma: "google",
  phi: "microsoft",
  whisper: "openai",
  gpt: "openai",
};

function extractCreator(name: string): string {
  const n = name.toLowerCase();
  for (const [prefix, creator] of Object.entries(CREATOR_MAP)) {
    if (n.includes(prefix)) return creator;
  }
  return "unknown";
}

async function main() {
  console.log("Fetching Baseten models...");

  const slugs = parseLibrary(await fetchText(LIBRARY_URL)).map((m) => m.slug);
  assertParsed(slugs.length, "baseten (library)");
  const modelNames = slugs.filter((slug) => FAMILIES.test(slug));

  // Filter to chat/LLM models
  const chatModels = modelNames.filter((n) => {
    if (n.includes("tts") || n.includes("asr") || n.includes("embedding"))
      return false;
    if (n.includes("reranker") || n.includes("reward")) return false;
    if (n.includes("flux") || n.includes("stable-diffusion")) return false;
    if (n.includes("streaming")) return false;
    return true;
  });

  console.log(
    `Found ${chatModels.length} chat models (from ${slugs.length} library models)`,
  );

  let written = 0;
  for (const name of chatModels) {
    const params = inferParameters(name);

    const entry: ModelEntry = {
      id: name,
      name,
      created_by: extractCreator(name),
      family: inferFamily(name),
      page_url: `${LIBRARY_URL}${name}/`,
      capabilities: { streaming: true },
      modalities: { input: ["text"], output: ["text"] },
      open_weight: true,
      parameters: params?.parameters,
      active_parameters: params?.active_parameters,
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
