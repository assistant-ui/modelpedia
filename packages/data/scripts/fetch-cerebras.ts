import { fetchText } from "./parse.ts";
import {
  assertParsed,
  inferFamily,
  inferParameters,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertModel,
  upsertWithSnapshot,
} from "./shared.ts";

const sources = readSources("cerebras");
const OVERVIEW_URL = sources.overview as string;
const DEPRECATIONS_URL = sources.deprecations as string;
const MODELS_BASE = "https://inference-docs.cerebras.ai/models/";

// ── Creator mapping ──

const CREATOR_MAP: Record<string, string> = {
  llama: "meta",
  "gpt-oss": "openai",
  qwen: "qwen",
  glm: "zai",
  zai: "zai",
  deepseek: "deepseek",
};

function extractCreator(id: string): string {
  for (const [prefix, creator] of Object.entries(CREATOR_MAP)) {
    if (id.includes(prefix)) return creator;
  }
  return "unknown";
}

/** A model id is hyphenated and lowercase (e.g. "zai-glm-4.7"); API parameters
 * use underscores ("disable_reasoning") or are single words ("tools"). */
function looksLikeModelId(token: string): boolean {
  return (
    /^[a-z0-9][a-z0-9.]*(-[a-z0-9.]+)+$/.test(token) && !token.includes("_")
  );
}

// ── Overview page parsing (markdown Model Catalog) ──

interface OverviewInfo {
  id: string;
  name: string;
  slug: string;
  parameters?: string;
  speed?: number;
  status: "active" | "preview";
}

export function parseOverview(md: string): OverviewInfo[] {
  const result: OverviewInfo[] = [];
  const sectionRe = /^##\s+(.+?)\s*$/gm;
  let sec: RegExpExecArray | null;
  while ((sec = sectionRe.exec(md)) !== null) {
    const heading = sec[1].trim();
    const status =
      heading === "Preview Models"
        ? "preview"
        : heading === "Production Models" || heading === "Available Models"
          ? "active"
          : undefined;
    if (!status) continue;

    const nextSection = md.indexOf("\n## ", sec.index + sec[0].length);
    const lines = md
      .slice(
        sec.index + sec[0].length,
        nextSection < 0 ? undefined : nextSection,
      )
      .split("\n");
    const headerLine = lines.find((line) => /\|\s*Model Name\s*\|/i.test(line));
    if (!headerLine) continue;

    const headers = headerLine
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().toLowerCase());
    const nameIndex = headers.indexOf("model name");
    const idIndex = headers.indexOf("model id");
    const parametersIndex = headers.indexOf("parameters");
    const speedIndex = headers.findIndex((h) => h.startsWith("speed"));
    if (nameIndex < 0 || idIndex < 0) continue;

    const headerIndex = lines.indexOf(headerLine);
    for (const line of lines.slice(headerIndex + 1)) {
      if (!line.trim().startsWith("|")) break;
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      const linkMatch = cells[nameIndex]?.match(
        /\[([^\]]+)\]\((https:\/\/inference-docs\.cerebras\.ai\/models\/[^)]+|\/models\/[^)]+)\)/,
      );
      if (!linkMatch) continue;
      const name = linkMatch[1].replace(/<sup>.*?<\/sup>/g, "").trim();
      const slug = new URL(linkMatch[2], OVERVIEW_URL).pathname
        .replace(/^\/models\//, "")
        .replace(/\.md$/, "");
      const id = cells[idIndex]?.replace(/`/g, "").trim();
      if (!id) continue;
      result.push({
        id,
        name,
        slug,
        parameters: cells[parametersIndex]?.trim(),
        speed: cells[speedIndex]
          ? Number(cells[speedIndex].replace(/[^0-9]/g, "")) || undefined
          : undefined,
        status,
      });
    }
  }
  return result;
}

// ── Model page parsing ──

interface ModelPageData {
  id: string;
  display_name?: string;
  model_card_url?: string;
  speed?: number;
  context_window?: number;
  max_output_tokens?: number;
  pricing?: { input: number; output: number };
  capabilities: Record<string, boolean>;
  modalities: { input: string[]; output: string[] };
}

const FEATURE_MAP: Record<string, string> = {
  reasoning: "reasoning",
  streaming: "streaming",
  "structured outputs": "structured_output",
  "tool calling": "tool_call",
  "tool calling w/ structured outputs": "tool_call",
  "parallel tool calling": "tool_call",
  "prompt caching": "prompt_caching",
  vision: "vision",
  "image inputs": "vision",
};

function parseModelPage(md: string): ModelPageData | null {
  const idMatch =
    md.match(/Model ID:\s*`([\w.-]+)`/) ??
    md.match(/^Model ID\s*\n\s*`([\w.-]+)`/m);
  if (!idMatch) return null;
  const id = idMatch[1];
  const display_name = md.match(/^#\s+(.+)$/m)?.[1].trim();
  const model_card_url = md.match(/\[Model card\]\(([^)]+)\)/i)?.[1];
  const speed =
    Number(md.match(/Speed:\s*\\?~?(\d+)\s*tokens\/sec/i)?.[1]) || undefined;
  const stats = md.split("### Model Stats")[1]?.split("### Pricing")[0] ?? "";
  const context_window =
    Number(stats.match(/CONTEXT WINDOW[\s\S]*?Paid\s*(\d+)k tokens/i)?.[1]) *
      1000 || undefined;
  const max_output_tokens =
    Number(stats.match(/MAX OUTPUT[\s\S]*?Paid\s*(\d+)k tokens/i)?.[1]) *
      1000 || undefined;
  const prices = md.split("### Pricing")[1] ?? "";
  const inputPrice = prices.match(/Input\s*\\?\$([\d.]+)/i);
  const outputPrice = prices.match(/Output\s*\\?\$([\d.]+)/i);
  const pricing =
    inputPrice && outputPrice
      ? { input: Number(inputPrice[1]), output: Number(outputPrice[1]) }
      : undefined;

  const caps: Record<string, boolean> = {};
  const featMatch = md.match(/Capabilities:\s*([^\n.]+)/i);
  if (featMatch) {
    for (const feat of featMatch[1].split(/,|\band\b/i)) {
      const key = FEATURE_MAP[feat.trim().toLowerCase()];
      if (key) caps[key] = true;
    }
  }
  if (Object.keys(caps).length === 0) caps.streaming = true;
  const modalities = {
    input: /image inputs/i.test(md) ? ["text", "image"] : ["text"],
    output: ["text"],
  };

  return {
    id,
    display_name,
    model_card_url,
    speed,
    context_window,
    max_output_tokens,
    pricing,
    capabilities: caps,
    modalities,
  };
}

// ── Deprecations page parsing (markdown <Update> blocks) ──

interface DeprecatedModel {
  id: string;
  name?: string;
  date: string;
  successor?: string;
}

export function parseDeprecations(
  md: string,
  slugToId: Map<string, string>,
): DeprecatedModel[] {
  const deprecated: DeprecatedModel[] = [];
  for (const block of md.split(/(?=^\*\*\d{4}-\d{2}-\d{2}\*\*$)/m)) {
    const heading = block.match(/^\*\*(\d{4}-\d{2}-\d{2})\*\*\s*\n/);
    if (!heading) continue;
    const date = heading[1];
    const body = block.slice(heading[0].length);
    const title = (body.match(/\*\*([\s\S]*?)\*\*/)?.[1] ?? body).trim();
    if (/\bparameter\b/i.test(title)) continue;

    const recommendPos = body.search(
      /\brecommend|\bmigrat|\btransition|^Use\s/im,
    );
    const cutoff = recommendPos < 0 ? body.length : recommendPos;

    const depIds = [...body.slice(0, cutoff).matchAll(/`([^`]+)`/g)]
      .map((m) => m[1])
      .filter(looksLikeModelId);
    if (depIds.length === 0) continue;

    let successor: string | undefined;
    const after = recommendPos < 0 ? "" : body.slice(recommendPos);
    const linkSlug = after.match(/\/models\/([a-z0-9-]+)/)?.[1];
    if (linkSlug && slugToId.has(linkSlug)) successor = slugToId.get(linkSlug);
    if (!successor) {
      successor = [...after.matchAll(/`([^`]+)`/g)]
        .map((m) => m[1])
        .find(looksLikeModelId);
    }

    const name = title.match(/^(.+?) availability changes with/i)?.[1];
    for (const id of depIds) deprecated.push({ id, name, date, successor });
  }
  return deprecated;
}

// ── Main ──

async function main() {
  console.log("Fetching Cerebras models...");

  // 1. Fetch the markdown Model Catalog and discover model pages from it.
  const overviewMd = await fetchText(OVERVIEW_URL);
  const overview = parseOverview(overviewMd);
  console.log(`Overview: ${overview.length} models`);
  assertParsed(overview.length, "cerebras (overview)");

  const slugToId = new Map(overview.map((o) => [o.slug, o.id]));

  // 2. Fetch each discovered model page for detailed specs.
  let written = 0;
  let pagesParsed = 0;
  for (const ov of overview) {
    const url = `${MODELS_BASE}${ov.slug}.md`;
    let md: string;
    try {
      md = await fetchText(url);
    } catch {
      console.warn(`Could not fetch ${url}`);
      continue;
    }

    const page = parseModelPage(md);
    if (!page) {
      console.warn(`Could not parse model from ${url}`);
      continue;
    }
    pagesParsed++;

    const extra: Record<string, unknown> = {};
    if (page.model_card_url) extra.model_card_url = page.model_card_url;
    const speed = page.speed ?? ov.speed;
    if (speed) extra.tokens_per_second = speed;

    // Parameters: prefer overview ("120 billion"), fall back to the model id.
    let parameters: number | undefined;
    let active_parameters: number | undefined;
    if (ov.parameters) {
      const m = ov.parameters.match(/([\d.]+)\s*billion/i);
      if (m) parameters = Number(m[1]);
    }
    if (!parameters) {
      const inferred = inferParameters(page.id);
      if (inferred) {
        parameters = inferred.parameters;
        active_parameters = inferred.active_parameters;
      }
    }

    const caps =
      Object.keys(page.capabilities).length > 0
        ? page.capabilities
        : { streaming: true };

    const entry: ModelEntry = {
      id: page.id,
      name: page.display_name ?? ov.name ?? page.id,
      created_by: extractCreator(page.id),
      family: inferFamily(page.id),
      model_type: "chat",
      status: ov.status,
      open_weight: true,
      context_window: page.context_window,
      max_output_tokens: page.max_output_tokens,
      parameters,
      active_parameters,
      reasoning_tokens: caps.reasoning ? true : undefined,
      capabilities: caps,
      modalities: page.modalities,
      endpoints: ["chat_completions", "completions"],
      ...extra,
    };
    if (page.pricing) entry.pricing = page.pricing;

    written += upsertWithSnapshot("cerebras", entry);
  }

  assertParsed(pagesParsed, "cerebras (model pages)");

  // 3. Fetch deprecations for historical deprecated models.
  if (DEPRECATIONS_URL) {
    try {
      const depMd = await fetchText(DEPRECATIONS_URL);
      const deps = parseDeprecations(depMd, slugToId);
      console.log(`Deprecations: ${deps.length} deprecated models`);
      const activeIds = new Set(overview.map((o) => o.id));

      for (const dep of deps) {
        // Never mark a currently-active model as deprecated.
        if (activeIds.has(dep.id)) continue;
        const depParams = inferParameters(dep.id);
        const entry: ModelEntry = {
          id: dep.id,
          name: dep.name ?? dep.id,
          created_by: extractCreator(dep.id),
          family: inferFamily(dep.id),
          model_type: "chat",
          status: "deprecated",
          deprecation_date: dep.date,
          open_weight: true,
          parameters: depParams?.parameters,
          active_parameters: depParams?.active_parameters,
        };
        if (dep.successor) entry.successor = dep.successor;
        written += upsertModel("cerebras", entry) ? 1 : 0;
      }
    } catch (err) {
      console.warn("Could not fetch deprecations:", err);
    }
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
