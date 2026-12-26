/** Model lifecycle status */
export type ModelStatus = "active" | "deprecated" | "preview";

/** Data source: "official" (auto-fetched, scripts can overwrite) or "community" (manual, scripts skip) */
export type ModelSource = "official" | "community";

/** Supported input/output data types */
export type Modality = "text" | "image" | "audio" | "video";

/**
 * Model capabilities.
 * All fields optional — omit if unknown, present if known.
 */
export interface ModelCapabilities {
  /** Can process image inputs */
  vision?: boolean;
  /** Supports function/tool calling */
  tool_call?: boolean;
  /** Supports structured JSON output (schema-constrained) */
  structured_output?: boolean;
  /** Uses chain-of-thought reasoning (o1/o3-style) */
  reasoning?: boolean;
  /** Supports JSON mode output */
  json_mode?: boolean;
  /** Supports streaming responses */
  streaming?: boolean;
  /** Available for fine-tuning */
  fine_tuning?: boolean;
  /** Supports batch API */
  batch?: boolean;
  /** Supports prompt caching */
  prompt_caching?: boolean;
}

/** Input and output modality support */
export interface ModelModalities {
  /** Accepted input types (e.g. ["text", "image"]) */
  input?: Modality[];
  /** Produced output types (e.g. ["text"]) */
  output?: Modality[];
}

/**
 * Pricing in USD per 1M tokens.
 * - field omitted = price unknown
 * - null = not supported / not applicable
 * - number = known price
 */
export interface ModelPricing {
  /** Cost per 1M input tokens */
  input?: number | null;
  /** Cost per 1M output tokens */
  output?: number | null;
  /** Cost per 1M cached input tokens (cache read) */
  cached_input?: number | null;
  /** Cost per 1M tokens written to cache (cache write, 5-minute default) */
  cache_write?: number | null;
  /** Cost per 1M tokens written to cache with 1-hour TTL (Anthropic) */
  cache_write_1h?: number | null;
  /** Cost per 1M batch input tokens */
  batch_input?: number | null;
  /** Cost per 1M batch output tokens */
  batch_output?: number | null;
  /** Cost per 1M cached output tokens (reasoning models) */
  cached_output?: number | null;
  /** Detailed pricing breakdown by category (text/audio/image tokens, per-image, etc.) */
  tiers?: PricingTier[];
}

/** A pricing section for a specific category (e.g. "Text tokens", "Image generation") */
export interface PricingTier {
  /** Section label (e.g. "Text tokens", "Audio tokens", "Image generation") */
  label: string;
  /** Pricing unit (e.g. "Per 1M tokens", "Per image") */
  unit: string;
  /** Column headers (e.g. ["Input", "Cached input", "Output"] or ["1024x1024", "1024x1536"]) */
  columns: string[];
  /** Rows of pricing data (e.g. Standard, Batch, Flex, Priority or Low, Medium, High) */
  rows: PricingTierRow[];
}

/** A single row in a pricing tier table */
export interface PricingTierRow {
  /** Row label (e.g. "Standard", "Batch", "Low quality") */
  label: string;
  /** Values aligned with columns, null if not applicable */
  values: (number | null)[];
}

/**
 * Raw model data as stored in JSON files.
 * Optional fields: omit if unknown, null if not applicable.
 */
export interface ModelData {
  /** Unique model identifier used in API calls (e.g. "gpt-5.4", "anthropic/claude-opus-4.6") */
  id: string;
  /** Human-readable display name (e.g. "GPT-5.4", "Claude Opus 4.6") */
  name: string;
  /** Original model creator (e.g. "openai", "anthropic"). May differ from provider for aggregators. */
  created_by: string;
  /** Data source: "official" (auto-fetched) or "community" (manual contribution) */
  source: ModelSource;
  /** Last data update date (YYYY-MM-DD) */
  last_updated: string;

  /** Model family/series for grouping (e.g. "gpt-5.4", "claude-opus", "gemini-2.5") */
  family?: string;
  /** Short description of the model */
  description?: string;
  /** One-line tagline / subtitle */
  tagline?: string;
  /** URL to the model's official page / introduction page */
  page_url?: string;
  /** Current lifecycle status */
  status?: ModelStatus;
  /** Release date (YYYY-MM-DD), null if not applicable */
  release_date?: string | null;
  /** Deprecation date (YYYY-MM-DD), null if not deprecated */
  deprecation_date?: string | null;
  /** Tentative retirement / shutdown date (YYYY-MM-DD) — after this, requests fail */
  retirement_date?: string | null;
  /** Training data cutoff (YYYY-MM or YYYY-MM-DD), null if not disclosed */
  knowledge_cutoff?: string | null;
  /** Default context window in tokens, null if unlimited */
  context_window?: number | null;
  /** Extended context window in tokens (e.g. Max Mode, long-context tier). Omit if same as context_window. */
  max_context_window?: number | null;
  /** Maximum output tokens per request, null if unlimited */
  max_output_tokens?: number | null;
  /** Maximum output tokens per request in batch mode, if higher than max_output_tokens (e.g. Anthropic 300k beta) */
  batch_max_output_tokens?: number | null;
  /** Maximum input tokens per request (if different from context_window), null if same */
  max_input_tokens?: number | null;
  /** Model capabilities */
  capabilities?: ModelCapabilities;
  /** Supported input/output modalities */
  modalities?: ModelModalities;
  /** Pricing per 1M tokens */
  pricing?: ModelPricing;
  /** Model type classification */
  model_type?:
    | "chat"
    | "reasoning"
    | "embed"
    | "rerank"
    | "image"
    | "video"
    | "audio"
    | "tts"
    | "transcription"
    | "moderation"
    | "code"
    | "translation"
    | "classification"
    | "other";
  /** Supported tools and integrations (e.g. "function_calling", "web_search", "computer_use", "mcp") */
  tools?: string[];
  /** Supported API endpoints (e.g. "chat_completions", "responses", "batch") */
  endpoints?: string[];
  /** Whether output includes reasoning/thinking tokens (o-series, extended thinking) */
  reasoning_tokens?: boolean;
  /** License: SPDX ID ("apache-2.0", "mit"), custom name ("llama-3.3"), or "proprietary" */
  license?: string;
  /** Total parameters in billions (e.g. 70 for 70B) */
  parameters?: number;
  /** Active parameters in billions for MoE architectures (e.g. 22 for 235B-A22B) */
  active_parameters?: number;
  /**
   * For alias models: list of snapshot IDs this alias has pointed to.
   * e.g. on "claude-opus-4-6": ["claude-opus-4-6-20260101", "claude-opus-4-6-20260701"]
   * Each snapshot has its own file with its own specs.
   */
  snapshots?: string[];
  /**
   * For snapshot models: the stable alias ID this snapshot belongs to.
   * e.g. on "claude-opus-4-6-20260101": "claude-opus-4-6"
   */
  alias?: string;
  /** Intelligence/performance rating (1-5 scale, provider-defined) */
  performance?: number;
  /** Reasoning capability level (1-5 scale, null if not supported) */
  reasoning?: number;
  /** Speed/latency rating (1-5 scale, 1=slow 5=fast) */
  speed?: number;
  /** Recommended successor model ID(s) (for deprecated models) */
  successor?: string | string[];
  /** Pricing notes/caveats (e.g. long-context surcharges, regional uplifts) */
  pricing_notes?: string[];
  /** Training data cutoff date (YYYY-MM or YYYY-MM-DD). Distinct from knowledge_cutoff which is the model's effective knowledge boundary. */
  training_data_cutoff?: string | null;
  /** Model architecture (e.g. "transformer", "moe", "ssm", "hybrid") */
  architecture?: string;
  /** Whether the model weights are publicly available for download */
  open_weight?: boolean;
  /** Provider-specific extra fields */
  [key: string]: unknown;
}

/** Model data with provider context, used at runtime */
export interface Model extends ModelData {
  /** Provider this model belongs to (directory name, e.g. "openai", "openrouter") */
  provider: string;
}

/** Provider type classification */
export type ProviderType = "direct" | "aggregator" | "cloud";

/** An id and name a provider was listed under before it was renamed */
export interface ProviderFormerIdentity {
  /** Provider id at the time (e.g. "cursor") */
  id: string;
  /** Display name at the time (e.g. "Cursor") */
  name: string;
  /** Date the rename was announced (YYYY-MM-DD) */
  until: string;
}

/** AI model provider / API service */
export interface Provider {
  /** Unique provider identifier (directory name, e.g. "openai", "openrouter") */
  id: string;
  /** Display name (e.g. "OpenAI", "OpenRouter") */
  name: string;
  /** Short description of the provider */
  description?: string;
  /** Provider type: direct (creates models), aggregator (resells), cloud (platform) */
  type?: ProviderType;
  /** Alternative names / IDs this provider is known by (e.g. ["zhipu"] for "zai") */
  aliases?: string[];
  /**
   * Identities this provider had before a rename, oldest first. Lookups by a
   * former id resolve to this provider, so links and API calls keep working.
   */
  formerly?: ProviderFormerIdentity[];
  /** Headquarters country, ISO 3166-1 alpha-2 (e.g. "US", "CN", "FR") */
  region: string;
  /** Headquarters city (e.g. "San Francisco, CA", "Paris", "Beijing") */
  headquarters?: string;
  /** Year the company was founded (e.g. 2021) */
  founded?: number;
  /** Provider website URL */
  url: string;
  /** API base URL */
  api_url: string;
  /** Documentation URL */
  docs_url: string;
  /** Pricing page URL */
  pricing_url: string;
  /** Playground base URL */
  playground_url?: string;
  /** Status / uptime page URL */
  status_url?: string;
  /** Changelog / release notes URL */
  changelog_url?: string;
  /** Official SDK packages (e.g. { python: "openai", javascript: "@anthropic-ai/sdk" }) */
  sdk?: Record<string, string>;
  /** Whether the provider offers a free tier / free credits */
  free_tier?: boolean;
  /** Whether the API is OpenAI-compatible (accepts OpenAI SDK requests) */
  openai_compatible?: boolean;
  /** GitHub organization or repository URL */
  github_url?: string;
  /** URL to the provider's model listing / catalog page */
  models_url?: string;
  /** URL to the provider's tokenizer tool */
  tokenizer_url?: string;
  /** X/Twitter profile URL */
  twitter_url?: string;
  /** Discord community invite URL */
  discord_url?: string;
  /** Official blog or research blog URL */
  blog_url?: string;
  /** Terms of service URL */
  terms_url?: string;
  /** Support or contact page URL */
  support_url?: string;
  /** Inline SVG icon (monochrome, viewBox 0 0 24 24, fill="currentColor"). Auto-read from icon.svg. */
  icon?: string;
}

/** Scalar pricing fields tracked in price history (everything except `tiers`) */
export type PriceField =
  | "input"
  | "output"
  | "cached_input"
  | "cache_write"
  | "cache_write_1h"
  | "batch_input"
  | "batch_output"
  | "cached_output";

/**
 * One step in a model's price history.
 * Prices are the full scalar state as of `date`, not a delta.
 */
export interface PricePoint {
  /** Date this price took effect (YYYY-MM-DD) */
  date: string;
  /** Git commit that introduced it, absent for the first and current points */
  commit?: string;
  input?: number | null;
  output?: number | null;
  cached_input?: number | null;
  cache_write?: number | null;
  cache_write_1h?: number | null;
  batch_input?: number | null;
  batch_output?: number | null;
  cached_output?: number | null;
  /** The nested tier tables changed at this step */
  tiers?: true;
  /** Pricing appeared here where the model previously had none */
  introduced?: true;
  /** Pricing was removed at this step */
  removed?: true;
  /** Anchored on live model data rather than on a change log entry */
  current?: true;
}

/**
 * Price history index, keyed by `<provider>/<model id>`.
 * Only models with at least two distinct price points are present.
 */
export type PriceHistoryIndex = Record<string, PricePoint[]>;

/** A single entry in the changes log */
export interface ChangeEntry {
  /** ISO-8601 timestamp */
  ts: string;
  /** Provider id */
  provider: string;
  /** Model id */
  model: string;
  /** Type of change */
  action: "create" | "update" | "delete";
  /** Git commit hash */
  commit?: string;
  /** Field-level diffs (for updates) */
  changes?: Record<string, { from: unknown; to: unknown }>;
}

/** Provider with its full model list, used in generated data */
export interface ProviderWithModels extends Provider {
  /** All models under this provider */
  models: ModelData[];
}
