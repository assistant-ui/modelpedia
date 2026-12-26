import { fetchText, stripHtml } from "./parse.ts";
import {
  assertParsed,
  inferFamily,
  type ModelEntry,
  readSources,
  runGenerate,
  upsertWithSnapshot,
} from "./shared.ts";

/**
 * Fetch Cohere models from docs.cohere.com/docs/models.
 * No API key required — scrapes the public docs page.
 */

const sources = readSources("cohere");

// ── Pricing from cohere.com/pricing ──

type Price = { input: number; output: number };

/** "Command R+ 08-2024" → "command-r-plus-08-2024", the form model ids use. */
function pricingKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\+/g, "-plus")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
}

/**
 * Prices live in three places: prose for legacy models ("Command R 03-2024
 * pricing is $X/1M tokens for input ..."), and two kinds of cards embedded in
 * the page's JSON. Cards name the current release without its date.
 */
export function parsePricing(html: string): Map<string, Price> {
  const map = new Map<string, Price>();
  const add = (name: string, input: string, output: string) => {
    const price = { input: Number(input), output: Number(output) };
    // Zero is a free trial tier rather than the price of the paid API.
    if (price.input > 0 && price.output > 0) map.set(pricingKey(name), price);
  };

  const data = html.replace(/\\"/g, '"');
  const cards = data.split(/(?="(?:cardName|modelName)":")/).slice(1);
  for (const card of cards) {
    const name = card.match(/^"(?:cardName|modelName)":"([^"]+)"/)?.[1];
    if (!name?.startsWith("Command")) continue;
    const row = (label: string) =>
      card.match(
        new RegExp(`"label":"${label}","value":"\\$+([\\d.]+) / 1 ?M tokens"`),
      )?.[1];
    const flat = (key: string) =>
      card.match(new RegExp(`"${key}":"?([\\d.]+)`))?.[1];
    const input = row("Input") ?? flat("inputPrice");
    const output = row("Output") ?? flat("outputPrice");
    if (input && output) add(name, input, output);
  }

  const text = stripHtml(html);
  for (const m of text.matchAll(
    /(Command[\w\s+-]*?) pricing is \$([\d.]+)\/1M tokens for input and \$([\d.]+)\/1M tokens for output/g,
  )) {
    add(m[1], m[2], m[3]);
  }
  const aya = text.match(
    /Aya Expanse models[^$]*\$([\d.]+)\/1M tokens for input and \$([\d.]+)\/1M tokens for output/,
  );
  if (aya) add("aya-expanse", aya[1], aya[2]);

  return map;
}

/**
 * Match a model to its price by exact name, then by the undated name a card
 * uses. Never by prefix: that priced Command R7B and every Command A variant
 * as the retired "Command" model.
 */
export function lookupPricing(
  pricing: Map<string, Price>,
  modelId: string,
): Price | undefined {
  const exact = pricing.get(modelId);
  if (exact) return exact;
  // Superseded releases have their own dated entry, handled above.
  const dated = modelId.match(/^(.+)-(\d{2}-\d{4})$/);
  if (dated && !SUPERSEDED.has(modelId)) return pricing.get(dated[1]);
  if (modelId.includes("aya-expanse")) return pricing.get("aya-expanse");
  return undefined;
}

/** Older dated releases a card for the current release must not price. */
const SUPERSEDED = new Set(["command-r-03-2024", "command-r-plus-04-2024"]);

const DOCS_URL = sources.docs as string;

function parseTokenCount(s: string): number | undefined {
  const m = s.match(/(\d+)[kK]/);
  if (m) return parseInt(m[1], 10) * 1000;
  const n = parseInt(s.replace(/,/g, ""), 10);
  return Number.isNaN(n) ? undefined : n;
}

function parseModels(html: string) {
  const models: ModelEntry[] = [];

  // Parse all HTML tables and process each row
  const tables = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/g)];

  for (const table of tables) {
    const rowMatches = [...table[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)];
    if (rowMatches.length === 0) continue;

    // Build column index from the header row (<th> cells)
    const headerRow = rowMatches[0][1];
    const headers: string[] = [];
    const thRegex = /<th[^>]*>([\s\S]*?)<\/th>/gi;
    let thMatch;
    while ((thMatch = thRegex.exec(headerRow)) !== null) {
      headers.push(stripHtml(thMatch[1]).toLowerCase().trim());
    }
    if (headers.length === 0) continue;

    // Map known column names to their indices
    const col = (name: string) => headers.findIndex((h) => h.includes(name));
    const statusIdx = col("status");
    const descIdx = col("description");
    const modalityIdx = headers.findIndex(
      (h) => h.includes("modality") || h.includes("modalities"),
    );
    const contextIdx = col("context");
    const maxOutputIdx = headers.findIndex(
      (h) => h.includes("maximum output") || h.includes("max output"),
    );
    const endpointIdx = col("endpoint");

    for (let ri = 1; ri < rowMatches.length; ri++) {
      const row = rowMatches[ri][1];

      // Extract raw <td> contents (need HTML for <code> extraction)
      const tds: string[] = [];
      const tdRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      let tdMatch;
      while ((tdMatch = tdRegex.exec(row)) !== null) {
        tds.push(tdMatch[1]);
      }

      if (tds.length < 3) continue;

      // Find model ID in <code> tag in first column
      const codeMatch = tds[0].match(/<code[^>]*>([^<]+)<\/code>/);
      if (!codeMatch) continue;

      const id = codeMatch[1].trim();

      // Skip alias models (unversioned names that point to a dated variant)
      if (
        id === "command-r" ||
        id === "command-r-plus" ||
        id === "command" ||
        id === "command-light"
      )
        continue;

      // Read cells by header index (falls back to "" when column is absent)
      const cell = (idx: number) =>
        idx >= 0 && idx < tds.length ? stripHtml(tds[idx]) : "";
      const status = cell(statusIdx).toLowerCase();
      const description = cell(descIdx);
      const modality = cell(modalityIdx).toLowerCase();
      const contextStr = cell(contextIdx);
      const maxOutputStr = cell(maxOutputIdx);
      const endpointStr = cell(endpointIdx);

      const context_window = parseTokenCount(contextStr);
      const max_output_tokens = parseTokenCount(maxOutputStr);

      const isDeprecated =
        status.includes("deprecated") || status.includes("end-of-life");

      // Extract deprecation date from status (e.g. "Deprecated on September 15, 2025")
      let deprecation_date: string | undefined;
      if (isDeprecated) {
        const dateMatch = status.match(
          /(?:on|by)\s+([a-z]+\s+\d{1,2},?\s+\d{4})/i,
        );
        if (dateMatch) deprecation_date = dateMatch[1];
      }

      // Extract endpoints
      const endpoints: string[] = [];
      const epLower = endpointStr.toLowerCase();
      if (epLower.includes("chat")) endpoints.push("chat");
      if (epLower.includes("embed")) endpoints.push("embed");
      if (epLower.includes("rerank")) endpoints.push("rerank");
      if (epLower.includes("classify")) endpoints.push("classify");

      // Capabilities — only chat-endpoint models support streaming & tool use
      const isChat = endpoints.includes("chat");
      const descLower = description.toLowerCase();
      const capabilities: Record<string, boolean> = {};
      if (isChat) {
        capabilities.streaming = true;
        if (descLower.includes("tool use") || descLower.includes("tool_use"))
          capabilities.tool_call = true;
        if (descLower.includes("reason")) capabilities.reasoning = true;
        if (descLower.includes("structured") || descLower.includes("json"))
          capabilities.structured_output = true;
      }
      if (descLower.includes("vision") || descLower.includes("image"))
        capabilities.vision = true;

      // Modalities
      const inputMods: string[] = ["text"];
      if (
        capabilities.vision ||
        modality.includes("image") ||
        modality.includes("vision")
      ) {
        inputMods.push("image");
      }

      // Successor for deprecated models
      let successor: string | undefined;
      if (isDeprecated) {
        if (id.includes("command-r-plus")) successor = "command-r-plus-08-2024";
        else if (id.includes("command-r-0")) successor = "command-r-08-2024";
        else if (id === "command-nightly" || id === "command-light-nightly")
          successor = "command-a-03-2025";
      }

      models.push({
        id,
        name: id,
        family: inferFamily(id),
        license: /^(c4ai-aya|command-[ra])/i.test(id)
          ? "cc-by-nc-4.0"
          : "proprietary",
        page_url: `https://docs.cohere.com/docs/models#${id}`,
        description: description || undefined,
        status: isDeprecated ? "deprecated" : "active",
        deprecation_date: deprecation_date,
        successor,
        capabilities,
        modalities: { input: inputMods, output: ["text"] },
        context_window,
        max_output_tokens,
        ...(endpoints.length > 0 ? { endpoints } : {}),
      });
    }
  }

  return models;
}

async function main() {
  console.log("Fetching Cohere models from docs...");

  const html = await fetchText(DOCS_URL);
  console.log(`Page size: ${(html.length / 1024).toFixed(0)}KB`);

  const models = parseModels(html);
  console.log(`Parsed ${models.length} models`);
  assertParsed(models.length, "cohere");

  // Fetch pricing from pricing page
  const pricing = parsePricing(await fetchText(sources.pricing as string));
  console.log(`Fetched ${pricing.size} pricing entries`);

  let written = 0;
  for (const m of models) {
    const price = lookupPricing(pricing, m.id);
    if (price) {
      m.pricing = { input: price.input, output: price.output };
    }
    if (upsertWithSnapshot("cohere", m)) written++;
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
