import { fetchText } from "./parse.ts";
import {
  assertParsed,
  buildPricing,
  detectSnapshot,
  filterModalities,
  inferFamily,
  inferModelType,
  type ModelEntry,
  readModelJson,
  readSources,
  runGenerate,
  sanitizeModelId,
  upsertModel,
} from "./shared.ts";

/**
 * Fetch Mistral AI models. No API key needed.
 *
 * The docs' models page embeds a structured record of every model it lists,
 * retired ones included: API ids, prices with their unit, dates, licences and
 * features. Reading those records replaces scraping a rendered page per model,
 * whose layout decided which number was read as which price.
 */

interface MistralRecord {
  slug: string;
  version?: string | null;
  status: "ga" | "publicPreview" | "deprecated" | "retired";
  description?: string | null;
  modelIds?: (string | null)[];
  aliases?: (string | null)[];
  releasedAt?: string | null;
  deprecatedAt?: string | null;
  retiredAt?: string | null;
  replacedBy?: { slug?: string } | null;
  licence?: { name?: string } | null;
  inputs?: string[];
  outputs?: string[];
  features?: string[];
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  weights?: {
    license?: string | null;
    parameters?: number | null;
    active?: number | null;
  }[];
  pricing?: {
    direction: string;
    priceUsd: number | null;
    unit: string | null;
    label?: string | null;
  }[];
}

export interface MistralModel {
  entry: ModelEntry;
  /** Every other id the API accepts for this model. */
  aliases: string[];
}

/** The JSON value starting at `start`, delimited by balanced brackets. */
function jsonAt(text: string, start: number): string | undefined {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0)
      return text.slice(start, i + 1);
  }
  return undefined;
}

/** Model records in the page's React payload, one per slug. */
export function parseRecords(html: string): MistralRecord[] {
  const payload = [
    ...html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\[\s\S])*")\]\)/g),
  ]
    .map((m) => JSON.parse(m[1]) as string)
    .join("");

  const records = new Map<string, MistralRecord>();
  for (const m of payload.matchAll(/\{"id":\d+,"slug":"/g)) {
    const json = jsonAt(payload, m.index);
    // Records nested as another model's replacement carry no specs.
    if (!json?.includes('"contextWindow":')) continue;
    const record = JSON.parse(json) as MistralRecord;
    if (!("contextWindow" in record)) continue;
    const known = records.get(record.slug);
    if (!known || Object.keys(record).length > Object.keys(known).length) {
      records.set(record.slug, record);
    }
  }
  return [...records.values()];
}

/** A landing page grouping several releases rather than a model. */
function isFamilyPage(record: MistralRecord): boolean {
  return (
    record.status === "ga" &&
    !record.modelIds?.length &&
    !record.contextWindow &&
    !record.version?.includes(".")
  );
}

function licenseOf(record: MistralRecord): string | undefined {
  const name =
    record.weights?.find((w) => w.license)?.license ?? record.licence?.name;
  if (!name) return undefined;
  if (/^premier$/i.test(name)) return "proprietary";
  if (/apache/i.test(name)) return "apache-2.0";
  // "Open" and "Labs" are release programmes, not licences.
  if (/^(?:open|labs)$/i.test(name)) return undefined;
  if (/^MNPL|non-production/i.test(name)) return "mnpl";
  if (/^(?:MRL|mistral research)/i.test(name)) return "mrl";
  return name
    .toLowerCase()
    .replace(/\s+license$/, "")
    .replace(/\s+/g, "-");
}

function modelTypeOf(
  record: MistralRecord,
  id: string,
): ModelEntry["model_type"] {
  const has = (f: string) => record.features?.includes(f);
  if (record.outputs?.includes("embeddings")) return "embed";
  if (record.outputs?.includes("timeseries")) return "other";
  if (has("moderations")) return "moderation";
  if (record.outputs?.includes("scores")) return "classification";
  if (has("tts")) return "tts";
  // The id tells code, reasoning and audio models apart from plain chat.
  const inferred = inferModelType(id) as ModelEntry["model_type"];
  if (has("chat-completions")) return inferred ?? "chat";
  if (has("transcriptions")) return "transcription";
  // A current model with no modalities at all is not reached through this API.
  if (!record.inputs?.length && record.status === "ga") return "other";
  return inferred;
}

const isTokenUnit = (unit: string | null) =>
  unit == null || /^\/\s*M tokens$/i.test(unit);

export function toModel(
  record: MistralRecord,
  detailsUrl: string,
): MistralModel {
  const ids = [
    ...new Set(
      [...(record.modelIds ?? []), ...(record.aliases ?? [])].filter(
        (id): id is string => !!id,
      ),
    ),
  ];
  // A dated id names one release for good; `-latest` moves on.
  const id =
    ids.find((i) => detectSnapshot(i)) ??
    ids.find((i) => !i.endsWith("-latest")) ??
    record.slug;

  const has = (f: string) => record.features?.includes(f) ?? false;
  const price = (direction: string) =>
    record.pricing?.find(
      (p) => p.direction === direction && isTokenUnit(p.unit),
    )?.priceUsd;
  const notes = (record.pricing ?? [])
    .filter((p) => !isTokenUnit(p.unit) && p.priceUsd != null)
    .map((p) => `${p.label ?? p.direction}: $${p.priceUsd} ${p.unit}`);

  const modalities = filterModalities(
    record.inputs ?? [],
    (record.outputs ?? []).map((o) => (o === "embeddings" ? "text" : o)),
  );
  const retired = record.status === "deprecated" || record.status === "retired";
  const chat = has("chat-completions");
  const weights = record.weights?.[0];

  return {
    aliases: ids.filter((i) => i !== id),
    entry: {
      id,
      name: id,
      created_by: id.includes("glm")
        ? "zai"
        : id.startsWith("deepseek")
          ? "deepseek"
          : "mistral",
      family: inferFamily(id),
      page_url: `${detailsUrl}${record.slug}`,
      description: record.description ?? undefined,
      status: retired
        ? "deprecated"
        : record.status === "publicPreview"
          ? "preview"
          : "active",
      release_date: record.releasedAt?.slice(0, 10),
      deprecation_date: record.deprecatedAt?.slice(0, 10),
      retirement_date: record.retiredAt?.slice(0, 10),
      model_type: modelTypeOf(record, id),
      context_window: record.contextWindow ?? undefined,
      max_output_tokens: record.maxOutputTokens ?? undefined,
      license: licenseOf(record),
      parameters: weights?.parameters ?? undefined,
      active_parameters: weights?.active ?? undefined,
      modalities:
        modalities.input.length > 0 && modalities.output.length > 0
          ? (modalities as ModelEntry["modalities"])
          : undefined,
      capabilities: {
        ...(chat ? { streaming: true } : {}),
        ...(has("function-calling") ? { tool_call: true } : {}),
        ...(has("structured-outputs") ? { structured_output: true } : {}),
        ...(has("batching") ? { batch: true } : {}),
        ...(record.inputs?.includes("image") ? { vision: true } : {}),
        ...(record.outputs?.includes("reasoning") ? { reasoning: true } : {}),
      },
      pricing: buildPricing({
        input: price("input"),
        output: price("output"),
        cached_input: price("inputCached"),
      }),
      pricing_notes: notes.length > 0 ? notes : undefined,
    },
  };
}

async function main() {
  console.log("Fetching Mistral models from docs...");
  const sources = readSources("mistral");
  const records = parseRecords(await fetchText(sources.models as string));
  assertParsed(records.length, "mistral");

  // Oldest first, so the last release to claim an alias is its current holder.
  const models = records
    .filter((r) => !isFamilyPage(r))
    .sort((a, b) => (a.releasedAt ?? "").localeCompare(b.releasedAt ?? ""))
    .map((r) => toModel(r, sources.details as string));
  console.log(`Parsed ${models.length} of ${records.length} records`);

  let written = 0;
  const canonical = new Set(models.map((m) => m.entry.id));
  const snapshots = new Map<string, string[]>();
  const newest = new Map<string, ModelEntry>();
  const claimed = new Map<string, ModelEntry>();
  for (const { entry, aliases } of models) {
    const base = detectSnapshot(entry.id)?.alias;
    if (base) {
      snapshots.set(base, [...(snapshots.get(base) ?? []), entry.id]);
      newest.set(base, entry);
    }
    for (const alias of aliases) claimed.set(alias, entry);
    if (upsertModel("mistral", { ...entry, alias: base })) written++;
  }

  // An alias is written once, from the release that holds it now: the one whose
  // ids list it ("mistral-large" is Large 4), else its newest dated release.
  // Further listed aliases are followed only where already catalogued.
  const onDisk = [...claimed.keys()].filter((id) =>
    readModelJson("mistral", sanitizeModelId(id)),
  );
  for (const alias of new Set([...snapshots.keys(), ...onDisk])) {
    if (canonical.has(alias)) continue;
    const holder = claimed.get(alias) ?? newest.get(alias)!;
    const previous = readModelJson("mistral", sanitizeModelId(alias));
    const entry: ModelEntry = {
      ...holder,
      id: alias,
      name: alias,
      snapshots: snapshots.get(alias),
    };
    // The previous holder's retirement does not apply to its successor.
    if (previous?.retirement_date && !holder.retirement_date) {
      entry.retirement_date = null;
    }
    if (upsertModel("mistral", entry)) written++;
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
