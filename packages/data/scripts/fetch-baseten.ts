import { fetchText } from "./parse.ts";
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
 * Fetch Baseten models by their library pages, `/library/<slug>/`.
 *
 * The sitemap lists almost all of them and the library page has the rest. That
 * page also links blog posts, authors and customer sites,
 * so matching model-like words in it made models of "philip-kiely" and
 * "gpt-2-to-kimi-k3-explained". No API key needed.
 */

const sources = readSources("baseten");
const SITEMAP_URL = sources.sitemap as string;
const LIBRARY_URL = sources.docs as string;

/** Pages under /library/ that are not models. */
const LIBRARY_SECTIONS = new Set([
  "catalog",
  "model-apis",
  "partner-models",
  "publisher",
  "tag",
]);

const FAMILIES =
  /llama|qwen|deepseek|nemotron|nvidia|mistral|gemma|phi|gpt|whisper|voxtral|ultravox|orpheus|stable/;

/** Read the slugs of the library model pages a document links to. */
export function parseLibrarySlugs(text: string): string[] {
  const slugs = [
    ...text.matchAll(/\/library\/([a-z0-9][a-z0-9_-]*)\/?(?=["'\\<])/g),
  ].map((match) => match[1]);
  return [...new Set(slugs)].filter((slug) => !LIBRARY_SECTIONS.has(slug));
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

  const pages = await Promise.all([
    fetchText(SITEMAP_URL),
    fetchText(LIBRARY_URL),
  ]);
  const slugs = parseLibrarySlugs(pages.join("\n"));
  assertParsed(slugs.length, "baseten (sitemap)");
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
