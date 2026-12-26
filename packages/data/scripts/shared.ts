import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fetchWithRetry, unquoteMarkdownLine } from "./parse.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

export const PROVIDERS_DIR = path.join(ROOT, "providers");
// ── IO ──

/** Read _sources.json for a provider. */
export function readSources(provider: string): Record<string, unknown> {
  const filePath = path.join(PROVIDERS_DIR, provider, "_sources.json");
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

export function readModelJson(
  provider: string,
  modelId: string,
): Record<string, unknown> | null {
  const filePath = path.join(
    PROVIDERS_DIR,
    provider,
    "models",
    `${modelId}.json`,
  );
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

export function writeModelJson(
  provider: string,
  modelId: string,
  data: Record<string, unknown>,
) {
  const dir = path.join(PROVIDERS_DIR, provider, "models");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${modelId}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  console.log(`  wrote ${provider}/models/${modelId}.json`);
}

/**
 * Number of models a fetch run handed to upsert* this process. Used as a
 * fail-loud signal: a scraper that parses nothing (the usual symptom when a
 * provider restructures its site) reaches runGenerate() with a zero count and
 * is stopped before it can regenerate over stale data with a green exit.
 */
let upsertAttempts = 0;

/**
 * Model ids each provider's scraper touched this process.
 *
 * `last_updated` cannot answer "is this model still listed upstream": it moves
 * only when a field changes, so a model seen daily and a model delisted in
 * March are indistinguishable by timestamp. Recording sightings here, at the
 * one function every scraper already routes through, makes the distinction
 * exact without touching any of the 51 scripts.
 */
const seenByProvider = new Map<string, Set<string>>();

/** Models whose status this run's scraper stated itself. */
const statusStated = new Set<string>();

/**
 * Whether a stored retirement no longer holds because the model is listed again.
 *
 * The sweep retires a model without a date, and most scrapers never state a
 * status, so a model that dropped out of one run stayed retired for good. A
 * dated retirement comes from the provider and a hand-set status from a person;
 * both stay.
 */
export function isRelisted(
  existing: Record<string, unknown> | null,
  statedStatus: boolean,
): boolean {
  if (statedStatus || existing?.status !== "deprecated") return false;
  if (existing.deprecation_date || existing.retirement_date) return false;
  const generated = existing._generated as Record<string, string> | undefined;
  return generated?.status === hashValue("deprecated");
}

/** Called by upsertModel for every parsed model (changed or not). */
export function recordUpsertAttempt(provider?: string, modelId?: string): void {
  upsertAttempts++;
  if (!provider || !modelId) return;
  const seen = seenByProvider.get(provider);
  if (seen) seen.add(modelId);
  else seenByProvider.set(provider, new Set([modelId]));
}

/**
 * Persist the sighting manifest for every provider this run touched, and report
 * models on disk that the scraper no longer finds.
 *
 * One file per provider rather than a stamp per model: a per-model timestamp
 * would rewrite all 7681 files every day for no information gain.
 */
function writeSeenManifests(): Map<string, number> {
  const priorCounts = new Map<string, number>();

  for (const [provider, seen] of seenByProvider) {
    const dir = path.join(PROVIDERS_DIR, provider);
    if (!fs.existsSync(dir)) continue;

    const ids = [...seen].sort();
    const manifestPath = path.join(dir, "_seen.json");
    const previous = fs.existsSync(manifestPath)
      ? (JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
          ids?: string[];
          count?: number;
        })
      : null;
    // Captured before the overwrite below: the sweep compares against the
    // previous run, and reading the file back afterwards would compare this
    // run against itself and never detect a shrink.
    if (previous?.count != null) priorCounts.set(provider, previous.count);

    // Rewrite only when the set changes, so a stable catalog produces no diff.
    // A sudden shrink keeps the old record: adopting the smaller set would let
    // the next run's sweep retire everything this run failed to parse.
    const unchanged =
      previous?.ids?.length === ids.length &&
      previous.ids.every((id, i) => id === ids[i]);
    if (!unchanged && !refusesSweep(provider, previous?.count, ids.length)) {
      fs.writeFileSync(
        manifestPath,
        `${JSON.stringify({ date: today(), count: ids.length, ids }, null, 2)}\n`,
        "utf-8",
      );
    }

    const modelsDir = path.join(dir, "models");
    if (!fs.existsSync(modelsDir)) continue;
    const onDisk = fs
      .readdirSync(modelsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -".json".length));
    const unseen = onDisk.filter((id) => !seen.has(id));
    if (unseen.length > 0) {
      console.log(
        `  ${unseen.length} model(s) on disk not seen upstream this run (${unseen.slice(0, 5).join(", ")}${unseen.length > 5 ? ", ..." : ""})`,
      );
    }
  }
  return priorCounts;
}

/**
 * Scrapers that write a deliberate subset of what they discover, so a model
 * they did not write is filtered rather than delisted. Sweeping these would
 * retire perfectly live models.
 */
const PARTIAL_WRITERS = new Set([
  "baseten", // chat models only, out of a larger catalog
  "bytedance", // the Seed page showcases current models, not the catalog
  "deepinfra", // skips models it already knows are deprecated
  "huggingface", // filters the trending list to chat/instruct
  "meta", // chat models only
]);

/**
 * A run that suddenly sees far fewer models than last time is far more likely
 * to be a half-broken scraper than a mass delisting, and sweeping on it would
 * retire the catalog. xai did exactly this: its sweep ran before the guard, so
 * a zero-parse run marked all 24 models deprecated and only then threw.
 * Losing up to SWEEP_SHRINK_FLOOR models always sweeps, so a provider with a
 * handful of models can retire one or two without tripping the ratio.
 */
const SWEEP_SHRINK_TOLERANCE = 0.2;
const SWEEP_SHRINK_FLOOR = 2;

function refusesSweep(
  provider: string,
  priorCount: number | undefined,
  seenCount: number,
): boolean {
  if (PARTIAL_WRITERS.has(provider) || !priorCount) return false;
  const lost = priorCount - seenCount;
  return (
    lost > SWEEP_SHRINK_FLOOR && lost / priorCount > SWEEP_SHRINK_TOLERANCE
  );
}

/**
 * Retire models the provider no longer lists, and return the providers whose
 * sudden shrink refused the sweep.
 *
 * Only 3 of 51 scrapers did this, so directories only ever grew: a delisted
 * model kept its last good data and stayed visible forever. Runs off the
 * sighting record, so no scraper has to pass its id set.
 */
function sweepDeprecated(priorCounts: Map<string, number>): string[] {
  const refused: string[] = [];
  for (const [provider, seen] of seenByProvider) {
    if (PARTIAL_WRITERS.has(provider)) continue;

    const priorCount = priorCounts.get(provider);
    // With no prior manifest there is nothing to compare against, so a
    // half-broken scraper would retire everything it failed to parse on its
    // very first run. Record this run and let the next one decide.
    if (!priorCount) {
      console.log(
        `  ${provider}: first sighting record, skipping deprecation sweep until there is a baseline to compare against`,
      );
      continue;
    }

    if (refusesSweep(provider, priorCount, seen.size)) {
      refused.push(`${provider} saw ${seen.size} models, was ${priorCount}`);
      continue;
    }

    const modelsDir = path.join(PROVIDERS_DIR, provider, "models");
    if (!fs.existsSync(modelsDir)) continue;

    let retired = 0;
    for (const file of fs.readdirSync(modelsDir)) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -".json".length);
      if (seen.has(id)) continue;
      const existing = JSON.parse(
        fs.readFileSync(path.join(modelsDir, file), "utf-8"),
      ) as Record<string, unknown>;
      if (existing.status === "deprecated" || existing.source === "community") {
        continue;
      }
      upsertModel(provider, {
        // The filename is the sanitized id, so passing it back rewrites the
        // canonical one: `amazon.nova-reel-v1:1` became `amazon.nova-reel-v1-1`
        // on every model this retired. upsertModel sanitizes again to locate
        // the file, so handing it the real id still resolves to this one.
        id: (existing.id as string) ?? id,
        name: (existing.name as string) ?? id,
        status: "deprecated",
      } as ModelEntry);
      retired++;
    }
    if (retired > 0) {
      console.log(`  ${provider}: retired ${retired} delisted model(s)`);
    }
  }
  return refused;
}

export function runGenerate(opts?: { requireModels?: boolean }): void {
  if (opts?.requireModels !== false && upsertAttempts === 0) {
    throw new Error(
      "fetch parsed 0 models before generate; the upstream source structure likely changed",
    );
  }
  // Manifest first: the sweep upserts retirements, which would otherwise land
  // in the sighting record and inflate the count the next run compares against.
  const priorCounts = writeSeenManifests();
  const refused = sweepDeprecated(priorCounts);
  console.log("\nRegenerating data.ts...");
  try {
    execSync("bun scripts/generate.ts", { stdio: "inherit", cwd: ROOT });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("bun")) throw err;
    console.warn("bun is not available; falling back to pnpm exec jiti");
    execSync("pnpm exec jiti scripts/generate.ts", {
      stdio: "inherit",
      cwd: ROOT,
    });
  }
  // Thrown last so the data stays regenerated, and failed loudly because a
  // refusal repeats every run until someone fixes the scraper or accepts the
  // smaller catalog.
  if (refused.length > 0) {
    throw new Error(
      `refused to retire models after a sudden catalog shrink (${refused.join("; ")}); fix the scraper, or if the provider really delisted them, delete providers/<provider>/_seen.json so the next run records the smaller catalog`,
    );
  }
}

// ── Env ──

export function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    console.error(`Missing env var: ${name}`);
    process.exit(1);
  }
  return val;
}

export function envOrNull(...names: string[]): string | null {
  for (const name of names) {
    if (process.env[name]) return process.env[name]!;
  }
  return null;
}

// ── Utils ──

/** Short hash of a JSON value for change detection. */
function hashValue(val: unknown): string {
  return createHash("md5")
    .update(JSON.stringify(val))
    .digest("hex")
    .slice(0, 8);
}

export function sanitizeModelId(id: string): string {
  return id.replace(/[^a-z0-9._-]/gi, "-").toLowerCase();
}

export function today(): string {
  return new Date().toISOString().split("T")[0];
}

export function firstSentence(text: string): string {
  const m = text.match(/^(.+?\.)\s/);
  return m ? m[1] : text.slice(0, 200);
}

const VALID_MODALITIES = new Set(["text", "image", "audio", "video"]);

/**
 * Throw when a fetch extracted no models from its source. Scrapers fail
 * silently when a provider restructures its site: the parser matches nothing,
 * the script writes zero files, calls runGenerate(), and exits 0, leaving the
 * existing model files stale forever with no signal. This guard converts that
 * into a loud non-zero exit so the breakage surfaces in CI.
 *
 * Pass the count of models PARSED FROM THE SOURCE, not the count written by
 * upsert (which is legitimately 0 on a run where nothing changed).
 */
export function assertParsed(parsedCount: number, label: string): void {
  if (parsedCount <= 0) {
    throw new Error(
      `${label}: parsed 0 models from source; the upstream structure likely changed`,
    );
  }
}

export function filterModalities(input: string[], output: string[]) {
  return {
    input: input.filter((m) => VALID_MODALITIES.has(m)),
    output: output.filter((m) => VALID_MODALITIES.has(m)),
  };
}

// ── Markdown ──

/**
 * Parse a markdown pipe table into rows × cells. Drops separator rows and
 * strips bold markers. Lines without a leading `|` are ignored — pass only
 * the table slice.
 */
export function parseMarkdownTable(lines: string[]): string[][] {
  const rows: string[][] = [];
  for (const raw of lines) {
    const line = unquoteMarkdownLine(raw);
    if (!line.startsWith("|")) continue;
    // Separator row: contains only `|`, `:`, `-`, whitespace.
    if (line.replace(/[|:\-\s]/g, "") === "") continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.replace(/\*\*/g, "").trim());
    rows.push(cells);
  }
  return rows;
}

/**
 * Index of the header cell matching `pattern`, or -1. Price tables gain and
 * reorder columns without notice, and a fixed index then reads a neighbouring
 * price that still looks plausible, so locate every price column by its label.
 */
export function columnIndex(header: string[], pattern: RegExp): number {
  return header.findIndex((cell) => pattern.test(cell.trim()));
}

// ── HTTP cache ──

/**
 * Fetch `url` with a simple on-disk TTL cache. Cache files are keyed by
 * `label` under `.cache/<scope>/`. Bypass with `FETCH_NO_CACHE=1`.
 *
 * Designed for fetch scripts that hit a small set of slow docs endpoints —
 * keeps dev iterations fast without leaking cache state across providers.
 */
export async function fetchCached(
  url: string,
  opts: { scope: string; label: string; ttlMs?: number },
): Promise<string> {
  const ttl = opts.ttlMs ?? 10 * 60 * 1000;
  const dir = path.join(ROOT, ".cache", opts.scope);
  fs.mkdirSync(dir, { recursive: true });
  const cachePath = path.join(dir, `${opts.label}.txt`);
  const bypass = process.env.FETCH_NO_CACHE === "1";
  if (!bypass && fs.existsSync(cachePath)) {
    const ageMs = Date.now() - fs.statSync(cachePath).mtimeMs;
    if (ageMs < ttl) {
      console.log(
        `  cache hit: ${opts.scope}/${opts.label} (${Math.round(ageMs / 1000)}s old)`,
      );
      return fs.readFileSync(cachePath, "utf-8");
    }
  }
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`${opts.label} fetch failed: ${res.status}`);
  const body = await res.text();
  fs.writeFileSync(cachePath, body, "utf-8");
  return body;
}

// ── Date normalization ──

const MONTH_MAP: Record<string, string> = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
};

/**
 * Normalize a date string to YYYY-MM-DD or YYYY-MM format.
 * Handles: "May 2025", "October 31, 2025", "Sep 2021",
 *          "May 31, 2024", "2025-05", "2025-05-31", etc.
 * Returns null if the value is empty or can't be parsed into one of the
 * accepted formats. Schema-only formats are what data validation accepts,
 * so unparseable junk like "-" or "TBD" must not pass through.
 */
export function normalizeDate(date: string | null | undefined): string | null {
  if (!date) return null;
  const s = date.trim();

  // Already YYYY-MM-DD or YYYY-MM
  if (/^\d{4}-\d{2}(-\d{2})?$/.test(s)) return s;

  // "Month Day, Year" → "2025-10-31"
  const mdy = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (mdy) {
    const mm = MONTH_MAP[mdy[1].toLowerCase()];
    if (mm) return `${mdy[3]}-${mm}-${String(mdy[2]).padStart(2, "0")}`;
  }

  // "Month Year" → "2025-10"
  const my = s.match(/^([A-Za-z]+)\s+(\d{4})$/);
  if (my) {
    const mm = MONTH_MAP[my[1].toLowerCase()];
    if (mm) return `${my[2]}-${mm}`;
  }

  return null;
}

// ── Family inference ──

/**
 * Infer model family from the model name/ID.
 * Strips provider prefix (e.g. "anthropic/") if present.
 *
 * Examples:
 *   "gpt-5.4-mini"         → "gpt-5.4"
 *   "claude-opus-4.6"      → "claude-opus"
 *   "claude-3.5-haiku"     → "claude-haiku"
 *   "gemini-2.5-pro"       → "gemini-2.5"
 *   "grok-3-mini"          → "grok-3"
 *   "o3-mini"              → "o3"
 */
export function inferFamily(modelId: string): string | undefined {
  const slash = modelId.indexOf("/");
  let name = slash !== -1 ? modelId.slice(slash + 1) : modelId;
  // Normalize Google variant prefixes: gemini-live-2.5 → gemini-2.5, gemini-robotics-er-1.5 → gemini-1.5
  name = name.replace(/^gemini-(?:live|robotics-\w+)-/i, "gemini-");

  // [regex, fixed_family] — null means use capture group m[1]
  const rules: [RegExp, string | null][] = [
    // OpenAI
    [/^gpt-4o/, "gpt-4o"],
    [/^gpt-4-turbo/, "gpt-4-turbo"],
    // One-digit major: Azure writes gpt-3.5 as gpt-35, which is not GPT-35.
    [/^(gpt-\d(?:\.\d+)?)(?!\d)/, null],
    [/^(gpt-image-\d+\.?\d*)/, null],
    [/^gpt-image/, "gpt-image"],
    [/^gpt-realtime/, "gpt-realtime"],
    [/^gpt-audio/, "gpt-audio"],
    [/^gpt-oss/, "gpt-oss"],
    [/^(o\d+)(?:-|$)/, null],
    [/^codex/, "codex"],
    [/^chatgpt/, "chatgpt"],
    // Anthropic
    [/^claude.*opus/, "claude-opus"],
    [/^claude.*sonnet/, "claude-sonnet"],
    [/^claude.*haiku/, "claude-haiku"],
    [/^claude.*fable/, "claude-fable"],
    [/^claude.*mythos/, "claude-mythos"],
    [/^claude/, "claude"],
    // Google
    [/^(gemini-\d+\.?\d*)/, null],
    [/^(gemma-\d+\w*)/, null],
    // xAI
    [/^(grok-\d+\.?\d*)/, null],
    [/^grok-code/, "grok-code"],
    [/^grok-imagine/, "grok-imagine"],
    // DeepSeek
    [/^deepseek-r\d+/, "deepseek-r1"],
    [/^deepseek-reasoner/, "deepseek-reasoner"],
    [/^deepseek-chat/, "deepseek-chat"],
    [/^deepseek/, "deepseek"],
    // Mistral
    [/^mistral-large/, "mistral-large"],
    [/^mistral-small/, "mistral-small"],
    [/^mistral-medium/, "mistral-medium"],
    [/^codestral/, "codestral"],
    [/^ministral/, "ministral"],
    [/^pixtral/, "pixtral"],
    [/^devstral/, "devstral"],
    [/^mixtral/, "mixtral"],
    // Meta
    [/^(?:meta-)?llama-?guard/i, "llama-guard"],
    [/^codellama/i, "codellama"],
    [/^(?:meta-)?(llama-\d+\.?\d*)/i, null],
    // Qwen
    [/^(qwen\d*\.?\d*)/, null],
    [/^qwq/, "qwq"],
    // Cohere
    [/^command-a/, "command-a"],
    [/^command-r-plus/, "command-r-plus"],
    [/^command-r\d*/, "command-r"],
    [/^command/, "command"],
    [/^c4ai-aya/, "aya"],
    [/^embed/, "embed"],
    [/^rerank/, "rerank"],
    // Google non-gemini
    [/^(imagen-\d+\.?\d*)/i, null],
    [/^imagen/i, "imagen"],
    [/^(veo-\d+\.?\d*)/i, null],
    [/^gemini-embedding/, "gemini-embedding"],
    [/^deep-research/, "deep-research"],
    // ZAI / GLM
    [/^(glm-\d+\.?\d*)/i, null],
    [/^glm/i, "glm"],
    // MiniMax
    [/^minimax/i, "minimax"],
    // Xiaomi MiMo
    [/^mimo/i, "mimo"],
    // Moonshot / Kimi
    [/^(kimi-k\d+\.?\d*)/i, null],
    [/^kimi/i, "kimi"],
    [/^(moonshot-v\d+)/i, null],
    [/^moonshot/i, "moonshot"],
    // Mistral non-main
    [/^magistral/, "magistral"],
    [/^mistral-nemo/, "mistral-nemo"],
    [/^mistral-saba/, "mistral-saba"],
    [/^mistral-7b/, "mistral-7b"],
    [/^mistral-embed/, "mistral-embed"],
    [/^mistral-moderation/, "mistral-moderation"],
    [/^voxtral/, "voxtral"],
    // OpenAI non-gpt
    [/^dall-e/, "dall-e"],
    [/^sora-2/, "sora-2"],
    [/^text-embedding/, "text-embedding"],
    [/^omni-moderation/, "omni-moderation"],
    [/^text-moderation/, "text-moderation"],
    [/^tts/, "tts"],
    [/^gpt-4\.5/, "gpt-4.5"],
    // Qwen non-qwen
    [/^(wan\d*\.?\d*)/i, null],
    [/^wanx/, "wanx"],
    // Perplexity
    [/^sonar/, "sonar"],
    // Groq
    [/^compound/, "compound"],
    // Audio
    [/^whisper/, "whisper"],
  ];

  for (const [re, fixed] of rules) {
    const m = name.match(re);
    if (m) return fixed ?? m[1];
  }

  return undefined;
}

// ── Parameter inference ──

/**
 * Extract parameter counts from model name/ID.
 * Returns { parameters, active_parameters } in billions, or undefined.
 *
 * Examples:
 *   "Llama-3.1-405B-Instruct"        → { parameters: 405 }
 *   "qwen3-235b-a22b"                 → { parameters: 235, active_parameters: 22 }
 *   "ministral-8b"                    → { parameters: 8 }
 *   "gpt-5.4"                         → undefined (proprietary, no public params)
 */
export function inferParameters(
  modelId: string,
): { parameters: number; active_parameters?: number } | undefined {
  const id = modelId.toLowerCase();
  // MoE pattern: 235b-a22b
  const moe = id.match(/(\d+)b[\s_-]*a(\d+)b/i);
  if (moe) {
    return {
      parameters: Number(moe[1]),
      active_parameters: Number(moe[2]),
    };
  }
  // Standard pattern: 70B, 8b, 405B (must be preceded by - or start of known prefix)
  const std = id.match(/(?:^|[-_])(\d+(?:\.\d+)?)b(?:[-_]|$)/i);
  if (std) {
    return { parameters: Number(std[1]) };
  }
  return undefined;
}

// ── Model type inference ──

/**
 * Infer model_type from model ID and optional metadata.
 * Returns undefined if cannot be determined.
 */
export function inferModelType(
  modelId: string,
  endpoints?: string[],
): string | undefined {
  // Strip provider prefix (e.g. "stability.sd3-5-large" → "sd3-5-large", "anthropic/claude-opus" → "claude-opus")
  // but keep version dots (e.g. "llama-3.1-8b" stays as-is)
  const raw = modelId.toLowerCase();
  const slashIdx = raw.indexOf("/");
  const stripped = slashIdx !== -1 ? raw.slice(slashIdx + 1) : raw;
  const prefixMatch = stripped.match(/^([a-z]+)\./);
  const id = prefixMatch ? stripped.slice(prefixMatch[0].length) : stripped;

  // Embedding
  if (/^text-embedding|embed/i.test(id)) return "embed";
  // Image generation
  if (
    /^(dall-e|chatgpt-image|gpt-image|stable-diffusion|flux|sdxl|imagen)/i.test(
      id,
    )
  )
    return "image";
  if (/^grok-imagine/i.test(id)) return "image";
  if (/^recraft/i.test(id)) return "image";
  if (/^wanx?[\d.]+-t2i|^wanx?[\d.]+-image/i.test(id)) return "image";
  if (/^stable[-_](?:diffusion|image)|^sd\d/i.test(id)) return "image";
  if (/^titan[-_]image/i.test(id)) return "image";
  if (/^nova[-_]canvas/i.test(id)) return "image";
  if (/^stable[-_](?:outpaint|style|conservative|creative|fast)/i.test(id))
    return "image";
  if (/^titan[-_]e/i.test(id)) return "embed";
  // Video generation
  if (/^(sora|veo|seedance|kling)/i.test(id)) return "video";
  if (/^wanx?[\d.]+-(?:t2v|i2v|kf2v|r2v|s2v|vace|animate)/i.test(id))
    return "video";
  if (/^nova[-_]reel|^ray[-_]v/i.test(id)) return "video";
  if (/^pegasus/i.test(id)) return "video";
  // TTS / music / audio
  if (/^tts-|[-_]tts(?:[-_]|$)/i.test(id)) return "tts";
  if (/^orpheus/i.test(id)) return "tts";
  if (/^lyria/i.test(id)) return "tts";
  if (/^nova[-_]sonic|^voxtral/i.test(id)) return "audio";
  // Deep research
  if (/^deep-research/i.test(id)) return "reasoning";
  // Transcription / ASR
  if (/^whisper|transcribe|^asr/i.test(id)) return "transcription";
  // Moderation
  if (/moderation/i.test(id)) return "moderation";
  // Rerank
  if (/rerank/i.test(id)) return "rerank";
  // Code (dedicated code models, not code-capable chat models)
  if (/^codestral|^devstral|^codellama|^codex/i.test(id)) return "code";
  if (/^grok-code/i.test(id)) return "code";
  // Reasoning (generic, after specific o-series/deepseek checks)
  if (/(?<!non-)reasoning/i.test(id)) return "reasoning";
  // Realtime / search (specialized chat variants)
  if (/realtime/i.test(id)) return "audio";
  if (/search/i.test(id)) return "chat";
  // Translation
  if (/translate/i.test(id)) return "translation";
  // Qwen-specific: coder → code, omni with audio → audio
  if (/^qwen.*coder/i.test(id)) return "code";
  if (/^qwen.*omni/i.test(id)) return "chat";
  // Chat models (after more specific patterns above)
  if (/^command|^c4ai-aya|^qwen/i.test(id)) return "chat";
  if (/^nova[-_](?:pro|lite|micro|premier|2)/i.test(id)) return "chat";
  if (
    /^(?:meta-)?llama|^jamba|^palmyra|^mixtral|^mistral|^ministral|^pixtral/i.test(
      id,
    )
  )
    return "chat";
  if (/^titan[-_]t/i.test(id)) return "chat";
  if (/^glm|^kimi|^nemotron|^minimax|^gpt-oss|^m\d+-/i.test(id)) return "chat";
  if (/^claude/i.test(id)) return "chat";
  if (/^gemma/i.test(id)) return "chat";
  if (/^gemini/i.test(id)) return "chat";
  if (/^grok/i.test(id)) return "chat";
  if (/^wan.*(?:t2i|image)/i.test(id)) return "image";
  if (/^wan/i.test(id)) return "video";
  if (/^sonar/i.test(id)) return "chat";
  if (/^moonshot/i.test(id)) return "chat";
  if (/^deepseek[-_]v\d|^deepseek[-_]chat/i.test(id)) return "chat";
  if (/^r1|^v3/i.test(id)) return "chat"; // deepseek on bedrock
  if (/^gpt-\d|^gpt[-_]audio/i.test(id)) return "chat";
  if (/^cogito|^granite|^lfm|^rnj|^mimo|^phi|^falcon/i.test(id)) return "chat";
  if (/^computer-use/i.test(id)) return "chat";
  if (/^ultravox/i.test(id)) return "audio";
  if (/^cogview/i.test(id)) return "image";
  if (/^cogvideo/i.test(id)) return "video";
  if (/^tts$|^tts-/i.test(id)) return "tts";
  if (/^composer/i.test(id)) return "chat"; // Grok Build, formerly Cursor
  // Reasoning
  if (/^(o\d+)(?:-|$)/.test(id)) return "reasoning";
  if (/^deepseek-r\d/i.test(id)) return "reasoning";
  if (/^qwq/i.test(id)) return "reasoning";
  if (/^kimi.*thinking|^magistral/i.test(id)) return "reasoning";
  // Guard / safety
  if (/guard|safeguard/i.test(id)) return "moderation";
  // Endpoint-based inference
  if (
    endpoints?.includes("embeddings") &&
    !endpoints.includes("chat_completions")
  )
    return "embed";

  return undefined;
}

// ── Pricing helper ──

/**
 * Build a pricing object from a source record, only including non-null fields.
 * Eliminates the repeated pattern of checking each pricing field individually.
 */
export function buildPricing(source: {
  input?: number | null;
  output?: number | null;
  cached_input?: number | null;
  cache_write?: number | null;
  batch_input?: number | null;
  batch_output?: number | null;
  tiers?: unknown;
}): Record<string, unknown> | undefined {
  const p: Record<string, unknown> = {};
  if (source.input != null) p.input = source.input;
  if (source.output != null) p.output = source.output;
  if (source.cached_input != null) p.cached_input = source.cached_input;
  if (source.cache_write != null) p.cache_write = source.cache_write;
  if (source.batch_input != null) p.batch_input = source.batch_input;
  if (source.batch_output != null) p.batch_output = source.batch_output;
  if (source.tiers != null) p.tiers = source.tiers;
  return Object.keys(p).length > 0 ? p : undefined;
}

// ── Upsert ──

import type { ModelData } from "../src/types";

/**
 * Entry passed to upsertModel. All fields optional except id/name.
 * `source` and `last_updated` are set automatically.
 * `pricing` accepts any record (tiers are handled internally).
 */
export type ModelEntry = Omit<
  Partial<ModelData>,
  "id" | "name" | "source" | "last_updated" | "pricing"
> & {
  id: string;
  name: string;
  pricing?: Record<string, unknown>;
};

function mergeObjects(
  existing: Record<string, unknown> | undefined,
  entry: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!existing && !entry) return undefined;
  const merged: Record<string, unknown> = {};
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  if (entry) {
    for (const [k, v] of Object.entries(entry)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function pick<T>(...values: (T | undefined)[]): T | undefined {
  for (const v of values) {
    if (v !== undefined) return v;
  }
  return undefined;
}

// Fields excluded from change tracking (metadata, not model data)
const GENERATED_SKIP = new Set([
  "id",
  "created_by",
  "source",
  "last_updated",
  "_generated",
  "snapshots",
  "alias",
]);

/**
 * Protect user-edited fields from being overwritten by script.
 *
 * Stores a short hash per field. On next run:
 * - user changed + script unchanged → keep user value
 * - user changed + script also changed → script wins (upstream updated)
 * - user unchanged → script value (normal update)
 *
 * Mutates `data` in place (restores user values where needed).
 * Returns the new `_generated` hash map.
 */
function protectUserEdits(
  data: Record<string, unknown>,
  existing: Record<string, unknown> | null,
  generated: Record<string, string>,
): Record<string, string> {
  const newGenerated: Record<string, string> = {};

  for (const field of Object.keys(data)) {
    if (GENERATED_SKIP.has(field) || data[field] === undefined) continue;

    const scriptHash = hashValue(data[field]);
    newGenerated[field] = scriptHash;

    if (existing) {
      const currentVal = existing[field];
      const lastGenHash = generated[field];
      if (currentVal !== undefined && lastGenHash !== undefined) {
        const userChanged = hashValue(currentVal) !== lastGenHash;
        const scriptChanged = scriptHash !== lastGenHash;

        if (userChanged && !scriptChanged) {
          data[field] = currentVal;
          newGenerated[field] = lastGenHash;
        }
      }
    }
  }

  return newGenerated;
}

// Cache the original on-disk state per model (before any writes in this run).
// Used to detect when multiple passes produce the same final result as the original.
const _originalOnDisk = new Map<
  string,
  { data: Record<string, unknown>; raw: string }
>();

function getOriginal(
  provider: string,
  modelId: string,
): Record<string, unknown> | null {
  const key = `${provider}/${modelId}`;
  if (_originalOnDisk.has(key)) return _originalOnDisk.get(key)!.data;
  const filePath = path.join(
    PROVIDERS_DIR,
    provider,
    "models",
    `${modelId}.json`,
  );
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf-8");
  const data = JSON.parse(raw) as Record<string, unknown>;
  _originalOnDisk.set(key, { data: JSON.parse(JSON.stringify(data)), raw });
  return data;
}

function restoreOriginal(provider: string, modelId: string): void {
  const key = `${provider}/${modelId}`;
  const cached = _originalOnDisk.get(key);
  if (!cached) return;
  const filePath = path.join(
    PROVIDERS_DIR,
    provider,
    "models",
    `${modelId}.json`,
  );
  fs.writeFileSync(filePath, cached.raw, "utf-8");
}

/**
 * Compare two model records ignoring last_updated and _generated.
 */
function dataEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const skip = new Set(["last_updated", "_generated"]);
  const keysA = Object.keys(a).filter((k) => !skip.has(k));
  const keysB = Object.keys(b).filter((k) => !skip.has(k));
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  }
  return true;
}

/**
 * Upsert a model entry, merging with existing data.
 * Skips if existing model has source: "community".
 */
export function upsertModel(provider: string, entry: ModelEntry): boolean {
  const modelId = sanitizeModelId(entry.id);
  recordUpsertAttempt(provider, modelId);
  const existing = readModelJson(provider, modelId);
  const original = getOriginal(provider, modelId);

  if (existing && existing.source === "community") {
    console.log(`  skip ${modelId} (community)`);
    return false;
  }

  // _generated: hash of each field's value when last written by script.
  // If a field's current hash differs from _generated, a user manually changed it → preserve it.
  const generated = (existing?._generated as Record<string, string>) ?? {};

  // Start from existing data to preserve all fields, then overlay new values
  const data: Record<string, unknown> = existing ? { ...existing } : {};

  // Always set core fields
  data.id = entry.id;
  // Prefer display name (e.g. "GPT-5.4 nano") over raw ID (e.g. "gpt-5.4-nano")
  const existingName = existing?.name as string | undefined;
  const isRawId = entry.name === entry.id;
  data.name =
    isRawId && existingName && existingName !== entry.id
      ? existingName
      : entry.name;
  data.created_by =
    entry.created_by ?? (existing?.created_by as string) ?? provider;
  data.source = "official";

  const scalars = [
    "family",
    "description",
    "status",
    "release_date",
    "deprecation_date",
    "retirement_date",
    "knowledge_cutoff",
    "context_window",
    "max_context_window",
    "max_output_tokens",
    "batch_max_output_tokens",
    "max_input_tokens",
    "model_type",
    "reasoning_tokens",
    "license",
    "parameters",
    "active_parameters",
    "alias",
    "performance",
    "reasoning",
    "speed",
    "tagline",
    "page_url",
    "successor",
    "training_data_cutoff",
    "architecture",
    "open_weight",
  ] as const;

  const DATE_FIELDS = new Set([
    "release_date",
    "deprecation_date",
    "retirement_date",
    "knowledge_cutoff",
    "training_data_cutoff",
  ]);

  for (const key of scalars) {
    const val = pick(entry[key], existing?.[key] as any);
    if (val !== undefined) {
      data[key] =
        DATE_FIELDS.has(key) && typeof val === "string"
          ? normalizeDate(val)
          : val;
    }
  }

  const statusKey = `${provider}/${modelId}`;
  if (entry.status) statusStated.add(statusKey);
  if (isRelisted(data, statusStated.has(statusKey))) delete data.status;

  // Auto-infer model_type if not explicitly set
  if (!data.model_type) {
    const inferred = inferModelType(
      entry.id,
      entry.endpoints as string[] | undefined,
    );
    if (inferred) data.model_type = inferred;
  }

  // Auto-generate tagline from description if not set
  if (!data.tagline && data.description) {
    const candidate = firstSentence(data.description as string);
    if (candidate && candidate !== "N/A" && candidate.length > 5) {
      data.tagline = candidate;
    }
  }

  const caps = mergeObjects(
    existing?.capabilities as Record<string, unknown> | undefined,
    entry.capabilities as Record<string, unknown> | undefined,
  );
  if (caps) data.capabilities = caps;

  const mods = mergeObjects(
    existing?.modalities as Record<string, unknown> | undefined,
    entry.modalities as Record<string, unknown> | undefined,
  );
  if (mods) data.modalities = mods;

  // Pricing: merge scalar fields but replace tiers array entirely
  const existingPricing = existing?.pricing as
    | Record<string, unknown>
    | undefined;
  const entryPricing = entry.pricing as Record<string, unknown> | undefined;
  const pricing = mergeObjects(existingPricing, entryPricing);
  if (pricing) {
    // tiers should come from entry (current fetch), not be merged
    if (entryPricing?.tiers) {
      pricing.tiers = entryPricing.tiers;
    }
    data.pricing = pricing;
  }

  // Clear deprecation fields when status is not deprecated
  if (data.status && data.status !== "deprecated") {
    delete data.deprecation_date;
    delete data.successor;
  }

  // Array fields
  // Auto-derive open_weight from license if not explicitly set
  if (data.open_weight == null && data.license) {
    data.open_weight = data.license !== "proprietary";
  }

  // Auto-infer fine_tuning for non-proprietary (open-weight) models
  if (data.capabilities && data.license && data.license !== "proprietary") {
    const c = data.capabilities as Record<string, unknown>;
    if (c.fine_tuning == null) {
      c.fine_tuning = true;
    }
  }

  // structured_output implies json_mode
  if (data.capabilities) {
    const c = data.capabilities as Record<string, unknown>;
    if (c.structured_output && !c.json_mode) {
      c.json_mode = true;
    }
  }

  // endpoints containing "batch" implies batch capability
  if (data.capabilities && Array.isArray(data.endpoints)) {
    const c = data.capabilities as Record<string, unknown>;
    if ((data.endpoints as string[]).includes("batch") && c.batch == null) {
      c.batch = true;
    }
  }

  // Auto-default modalities for chat/reasoning/code models
  if (!data.modalities && data.model_type) {
    const chatTypes = new Set([
      "chat",
      "reasoning",
      "code",
      "moderation",
      "translation",
    ]);
    if (chatTypes.has(data.model_type as string)) {
      data.modalities = { input: ["text"], output: ["text"] };
    }
  }

  for (const key of ["tools", "endpoints", "pricing_notes"] as const) {
    const val = entry[key] ?? (existing?.[key] as string[] | undefined);
    if (val && Array.isArray(val) && val.length > 0) data[key] = val;
  }

  // Auto-infer tools from capabilities if not explicitly set
  if (
    !data.tools &&
    (data.capabilities as Record<string, unknown> | undefined)?.tool_call
  ) {
    data.tools = ["function_calling"];
  }

  // Provider-specific extra fields (not in ModelEntry schema but passed via spread)
  // Derived from scalars + core/object/array fields to stay in sync
  const knownKeys = new Set<string>([
    ...scalars,
    "id",
    "name",
    "created_by",
    "source",
    "last_updated",
    "capabilities",
    "modalities",
    "pricing",
    "tools",
    "endpoints",
    "snapshots",
    "pricing_notes",
    "_generated",
  ]);
  for (const [key, val] of Object.entries(entry)) {
    if (!knownKeys.has(key) && val !== undefined) {
      data[key] = val;
    }
  }

  // Snapshots: merge (append new, keep existing, deduplicate)
  const existingSnapshots = (existing?.snapshots as string[] | undefined) ?? [];
  const newSnapshots = entry.snapshots ?? [];
  const allSnapshots = [...new Set([...existingSnapshots, ...newSnapshots])];
  if (allSnapshots.length > 0) data.snapshots = allSnapshots;

  data._generated = protectUserEdits(data, existing, generated);

  // Compare against the original on-disk state (before any writes in this run).
  // This handles cases where a model is processed multiple times (e.g. multiple
  // snapshots overwriting the same alias file) — the final result may match the
  // original even though intermediate writes differed.
  if (original && dataEqual(data, original)) {
    // Restore original file byte-for-byte if intermediate writes modified it
    if (existing && !dataEqual(existing, original)) {
      restoreOriginal(provider, modelId);
    }
    console.log(`  skip ${modelId} (no changes)`);
    return false;
  }

  // Only update last_updated when there are real data changes (or new model)
  data.last_updated = today();

  if (existing) {
    const changed: string[] = [];
    for (const [k, v] of Object.entries(data)) {
      if (k === "last_updated" || k === "_generated") continue;
      if (JSON.stringify(v) !== JSON.stringify((original ?? existing)[k])) {
        changed.push(k);
      }
    }
    console.log(
      `  update ${provider}/models/${modelId}.json [${changed.join(", ")}]`,
    );
  }

  writeModelJson(provider, modelId, data);
  return true;
}

/**
 * Delete a model entry and record to changes.
 */
export function deleteModel(provider: string, modelId: string): boolean {
  const sanitized = sanitizeModelId(modelId);
  const filePath = path.join(
    PROVIDERS_DIR,
    provider,
    "models",
    `${sanitized}.json`,
  );
  if (!fs.existsSync(filePath)) {
    console.log(`  skip ${sanitized} (not found)`);
    return false;
  }
  fs.unlinkSync(filePath);
  console.log(`  deleted ${provider}/models/${sanitized}.json`);
  return true;
}

// ── Snapshot detection ──

/**
 * Detect if a model ID is a dated snapshot and return its alias.
 * Patterns:
 *   "gpt-5.4-2026-03-05"       → alias "gpt-5.4"
 *   "claude-opus-4-5-20251101"  → alias "claude-opus-4-5"
 *   "mistral-large-2407"        → alias "mistral-large"
 * Returns null if the ID is not a snapshot.
 */
export function detectSnapshot(
  modelId: string,
): { alias: string; snapshot: string } | null {
  // YYYY-MM-DD suffix (OpenAI style)
  const dashDate = modelId.match(/^(.+)-\d{4}-\d{2}-\d{2}$/);
  if (dashDate) return { alias: dashDate[1], snapshot: modelId };

  // YYYYMMDD suffix (Anthropic style)
  const compactDate = modelId.match(/^(.+)-\d{8}$/);
  if (compactDate) return { alias: compactDate[1], snapshot: modelId };

  // YYMM suffix (Mistral style, e.g. mistral-large-2407)
  const shortDate = modelId.match(/^(.+)-(\d{4})$/);
  if (shortDate) {
    const [yy, mm] = [
      Number(shortDate[2].slice(0, 2)),
      Number(shortDate[2].slice(2)),
    ];
    if (yy >= 20 && yy <= 30 && mm >= 1 && mm <= 12) {
      return { alias: shortDate[1], snapshot: modelId };
    }
  }

  return null;
}

/**
 * Write both alias and snapshot model files with proper relationship.
 * - Alias model gets `snapshots: [snapshotId]` (appended via merge)
 * - Snapshot model gets `alias: aliasId`
 * If the model is not a snapshot, writes a single file.
 * Returns number of models written.
 */
export function upsertWithSnapshot(
  provider: string,
  entry: ModelEntry,
): number {
  const detected = detectSnapshot(entry.id);

  if (!detected) {
    // Not a snapshot — write single file
    return upsertModel(provider, entry) ? 1 : 0;
  }

  const { alias, snapshot } = detected;
  let written = 0;

  // Write alias model (with snapshot in snapshots list)
  // Use alias as name if entry.name is the same as snapshot id
  const aliasName =
    entry.name === snapshot || entry.name === entry.id ? alias : entry.name;
  const aliasEntry: ModelEntry = {
    ...entry,
    id: alias,
    name: aliasName,
    snapshots: [snapshot],
    alias: undefined,
  };
  if (upsertModel(provider, aliasEntry)) written++;

  // Write snapshot model (with alias back-reference)
  // Inherit missing fields from the alias file so snapshots are self-contained
  const aliasData = readModelJson(provider, sanitizeModelId(alias));
  const inheritableKeys = [
    "context_window",
    "max_output_tokens",
    "max_input_tokens",
    "knowledge_cutoff",
    "description",
    "model_type",
    "reasoning_tokens",
    "license",
    "parameters",
    "active_parameters",
    "performance",
    "reasoning",
    "speed",
  ] as const;
  const snapshotEntry: ModelEntry = {
    ...entry,
    id: snapshot,
    alias,
    snapshots: undefined,
  };
  if (aliasData) {
    for (const key of inheritableKeys) {
      if (snapshotEntry[key] == null && aliasData[key] != null) {
        (snapshotEntry as any)[key] = aliasData[key];
      }
    }
    // Merge pricing: inherit flat fields from alias, keep snapshot-specific tiers
    if (aliasData.pricing) {
      const aliasPricing = aliasData.pricing as Record<string, unknown>;
      if (!snapshotEntry.pricing) {
        snapshotEntry.pricing = aliasPricing as Record<string, number>;
      } else {
        // Inherit flat pricing fields (input, output, etc.) that snapshot lacks
        for (const pk of [
          "input",
          "output",
          "cached_input",
          "cache_write",
          "batch_input",
          "batch_output",
        ]) {
          if (
            (snapshotEntry.pricing as Record<string, unknown>)[pk] == null &&
            aliasPricing[pk] != null
          ) {
            (snapshotEntry.pricing as Record<string, unknown>)[pk] =
              aliasPricing[pk];
          }
        }
      }
    }
    if (!snapshotEntry.capabilities && aliasData.capabilities) {
      snapshotEntry.capabilities = aliasData.capabilities as Record<
        string,
        boolean
      >;
    }
    if (!snapshotEntry.modalities && aliasData.modalities) {
      snapshotEntry.modalities = aliasData.modalities as {
        input?: string[];
        output?: string[];
      };
    }
  }
  if (upsertModel(provider, snapshotEntry)) written++;

  return written;
}
