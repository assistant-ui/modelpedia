import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getModel, getPriceHistory, getProvider } from "../src/index.ts";
import { findPriceProblems } from "./check-prices.ts";
import { discoverDetailPages } from "./fetch-alibaba.ts";
import {
  lookupPricing as cohereLookup,
  parsePricing as parseCohere,
} from "./fetch-cohere.ts";
import { parsePricing as parseFireworks } from "./fetch-fireworks.ts";
import {
  parseLifecycle,
  parseModelPage as parseGooglePage,
  parsePricing as parseGoogle,
  priceAt,
} from "./fetch-google.ts";
import { parsePricing as parseGrokBuild } from "./fetch-grok-build.ts";
import { parseRecords, toModel } from "./fetch-mistral.ts";
import { parseCatalog as parseNebius, toEntry } from "./fetch-nebius.ts";
import { extractCreator, parseLibrary } from "./fetch-ollama.ts";
import { parseSunsets } from "./fetch-perplexity.ts";
import { parseTokenTable } from "./fetch-stepfun.ts";
import { parseCatalog as parseTogether } from "./fetch-together.ts";
import { parseTextPricing as parseXai } from "./fetch-xai.ts";
import { buildPriceHistory } from "./price-history.ts";
import { isRelisted } from "./shared.ts";

/**
 * Fixtures are excerpts of the upstream pages as served in December 2026, cut
 * down to the structure each parser depends on.
 */

describe("together", () => {
  const md = `
## Chat models

| Organization | Model name | API model string | Context length | Input pricing (per 1M tokens) | Cached input pricing (per 1M tokens) | Output pricing (per 1M tokens) | Quantization | Function calling | Structured outputs |
| :- | :- | :- | :- | :- | :- | :- | :- | :- | :- |
| Z.ai | GLM-5.3 | zai-org/GLM-5.3 | 1048575 | \\$1.26 | \\$0.234 | \\$3.96 | FP4 | Yes | Yes |
| StepFun | StepFun Step 5 | stepfun-ai/Step-5 | 1048576 | \\$1.00 | \\$0.10 | \\$2.70 | NVFP4 | Yes | - |

## US-only inference

| Model | Input | Cached input | Output |
| :- | -: | -: | -: |
| GLM-5.3 (US-only) | \\$1.575 | \\$0.2925 | \\$4.95 |

## Vision models

| Organization | Model name | API model string | Context length | Input pricing (per 1M tokens) | Output pricing (per 1M tokens) |
| :- | :- | :- | :- | :- | :- |
| StepFun | StepFun Step 5 | stepfun-ai/Step-5 | 1048576 | \\$1.00 | \\$2.70 |

## Audio models

| Organization | Modality | Model name | Model string for API | Pricing |
| :- | :- | :- | :- | :- |
| Kokoro | Text-to-Speech | Kokoro | hexgrad/Kokoro-82M | \\$4.00 per 1M chars |
`;
  const models = new Map(parseTogether(md).map((m) => [m.id, m]));

  test("keeps input, cached and output prices apart", () => {
    expect(models.get("zai-org/GLM-5.3")?.pricing).toEqual({
      input: 1.26,
      output: 3.96,
      cached_input: 0.234,
    });
  });

  test("marks models repeated in the vision table and skips US-only rows", () => {
    expect([...models.keys()]).toEqual([
      "zai-org/GLM-5.3",
      "stepfun-ai/Step-5",
      "hexgrad/Kokoro-82M",
    ]);
    expect(models.get("stepfun-ai/Step-5")?.vision).toBe(true);
    expect(models.get("hexgrad/Kokoro-82M")?.model_type).toBe("tts");
  });

  test("fails when the price columns are renamed", () => {
    expect(() => parseTogether(md.replaceAll("Output pricing", "Out"))).toThrow(
      "lost its price columns",
    );
  });
});

describe("stepfun", () => {
  const row = { id: "step-5", inputCny: 7, cachedCny: 0.7, outputCny: 20 };

  test("reads prices past an inserted billing-period column", () => {
    expect(
      parseTokenTable([
        "| Model ID | 计费时段 | 输入价格（缓存未命中） | 输入价格（缓存命中） | 输出价格 |",
        "| - | - | - | - | - |",
        "| `step-5` | 全天 | 7 | 0.70 | 20 |",
      ]),
    ).toEqual([row]);
  });

  test("reads the table without that column", () => {
    expect(
      parseTokenTable([
        "| Model ID | 输入价格（缓存未命中） | 输入价格（缓存命中） | 输出价格 | 状态 |",
        "| - | - | - | - | - |",
        "| `step-5` | 7 | 0.70 | 20 | 按量计费 |",
      ]),
    ).toEqual([row]);
  });
});

describe("cohere", () => {
  const html = `
<p>Command pricing is $1.00/1M tokens for input and $2.00/1M tokens for output</p>
<p>Command R 03-2024 pricing is $0.50/1M tokens for input and $1.50/1M tokens for output</p>
<p>Command R+ 08-2024 pricing is $2.50/1M tokens for input and $10.00/1M tokens for output</p>
<script>{\\"cardName\\":\\"Command A+\\",\\"pricingRows\\":[{\\"label\\":\\"Input\\",\\"value\\":\\"$$2.50 / 1 M tokens\\"},{\\"label\\":\\"Output\\",\\"value\\":\\"$$10.00 / 1 M tokens\\"}]},
{\\"modelName\\":\\"Command A+\\",\\"per\\":\\"Free\\",\\"inputPrice\\":\\"0\\",\\"outputPrice\\":\\"0\\"},
{\\"modelName\\":\\"Command R\\",\\"inputPrice\\":\\"0.15\\",\\"outputPrice\\":\\"0.6\\"},
{\\"modelName\\":\\"Command R7B\\",\\"inputPrice\\":\\"0.0375\\",\\"outputPrice\\":\\"0.15\\"}</script>`;
  const price = (id: string) => cohereLookup(parseCohere(html), id);

  test("tells R, R+ and R7B apart", () => {
    expect(price("command-r-08-2024")).toEqual({ input: 0.15, output: 0.6 });
    expect(price("command-r-plus-08-2024")).toEqual({ input: 2.5, output: 10 });
    expect(price("command-r7b-12-2024")).toEqual({
      input: 0.0375,
      output: 0.15,
    });
    expect(price("command-r-03-2024")).toEqual({ input: 0.5, output: 1.5 });
  });

  test("uses the paid price, not the free trial card", () => {
    expect(price("command-a-plus-05-2026")).toEqual({ input: 2.5, output: 10 });
  });

  test("leaves an unlisted model unpriced", () => {
    expect(price("command-a-vision-07-2025")).toBeUndefined();
  });
});

describe("fireworks", () => {
  const md = `
| Model | Standard | Priority | Spot |
| - | - | - | - |
| [GLM 5.3](https://app.fireworks.ai/models/fireworks/glm-5p3) | \\$1.40 / \\$0.26 / \\$4.40 | \\$1.75 / \\$0.325 / \\$5.50 | — |
| [GLM 5.3 Flex](https://app.fireworks.ai/models/fireworks/glm-5p3) | \\$0.70 / \\$0.13 / \\$2.20 | — | — |

| Model | \\$ / 1M tokens |
| - | - |
| Less than 4B parameters | \\$0.10 |
`;

  test("takes the base row and no size-based price", () => {
    expect([...parseFireworks(md)]).toEqual([
      ["fireworks/glm-5p3", { input: 1.4, output: 4.4, cached_input: 0.26 }],
    ]);
  });
});

describe("alibaba", () => {
  test("follows section links whatever they are worded", () => {
    const base = "https://www.alibabacloud.com/help/en/model-studio";
    expect(
      discoverDetailPages(
        "[View more](/help/en/model-studio/omni)\n[Learn more](/help/en/model-studio/tts-model)\n[More](/help/en/model-studio/asr-model)\n[View more](https://example.com/x)",
      ),
    ).toEqual([`${base}/omni`, `${base}/tts-model`, `${base}/asr-model`]);
  });
});

describe("nebius", () => {
  const model = {
    id: "Qwen/Qwen3.8-27B",
    name: "Qwen3.8-27B",
    description: "Dense reasoning model.",
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    specs: { contextWindowTokens: 1024000, quantization: "FP4" },
    capabilities: { toolCalling: true, reasoning: false, visionInput: true },
    availability: { public_endpoint: true },
    prices: { inputPer1M: 0.45, cachedInputPer1M: 0.1, outputPer1M: 3 },
  };
  const page = (models: unknown) =>
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { tokenFactoryCatalog: { models } } } })}</script>`;

  test("keeps public endpoints only", () => {
    const hidden = {
      ...model,
      id: "a/b",
      availability: { public_endpoint: false },
    };
    expect(parseNebius(page([model, hidden])).map((m) => m.id)).toEqual([
      model.id,
    ]);
    expect(() => parseNebius(page(undefined))).toThrow("no model catalog");
  });

  test("believes stated capabilities over the description", () => {
    const entry = toEntry(model);
    expect(entry.capabilities).toMatchObject({
      tool_call: true,
      vision: true,
      reasoning: false,
    });
    expect(entry.pricing).toEqual({
      input: 0.45,
      output: 3,
      cached_input: 0.1,
    });
  });
});

describe("google", () => {
  const table = (rows: string[][]) =>
    `<table>\n<tbody>\n${rows.map((cells, i) => `<tr>\n${cells.map((c) => (i === 1 ? `<th>\n\n${c}\n\n</th>` : `<td>\n\n${c}\n\n</td>`)).join("\n")}\n</tr>`).join("\n")}\n</tbody>\n</table>`;
  const before = new Date("2026-12-31T12:00:00Z");
  const after = new Date("2027-01-01T00:00:00Z");

  test("follows an announced price change by date", () => {
    const cell =
      "$0.75 through December 31, 2026. $1.50 starting January 1, 2027.";
    expect(priceAt(cell, before)).toBe(0.75);
    expect(priceAt(cell, after)).toBe(1.5);
    expect(priceAt("$2.00, prompts <= 200k tokens $4.00", after)).toBe(2);
  });

  test("does not read a price per image as a token price", () => {
    expect(priceAt("$0.039 per image*")).toBeUndefined();
  });

  test("splits a section by service tier", () => {
    const md = `## Gemini Carbon {#gemini-4-carbon}

*[\`gemini-4-carbon\`](/docs/models/gemini-4-carbon)*

Standard

${table([
  ["Feature", "Free Tier", "Paid Tier"],
  ["Input price", "Not available", "$4.00"],
  ["Output price (including thinking tokens)", "Not available", "$20.00"],
  ["Context caching price", "Not available", "$0.20 Implicit only"],
])}

Batch

${table([
  ["Feature", "Free Tier", "Paid Tier"],
  ["Input price", "Not available", "$2.00"],
  ["Output price", "Not available", "$10.00"],
])}
`;
    expect(parseGoogle(md, before).get("gemini-4-carbon")).toMatchObject({
      input: 4,
      output: 20,
      cached_input: 0.2,
      batch_input: 2,
      batch_output: 10,
    });
  });

  test("reads release and shutdown dates by column", () => {
    const md = table([
      ["Model", "Release date", "Shutdown date", "Recommended replacement"],
      [
        "`gemini-helium`",
        "December 18, 2026",
        "No shutdown date announced",
        "",
      ],
      [
        "`gemini-4-argon`",
        "October 13, 2026",
        "December 15, 2026",
        "`gemini-4-carbon` (see the guide)",
      ],
    ]);
    const lifecycle = parseLifecycle(md);
    expect(lifecycle.get("gemini-helium")).toEqual({
      release: "December 18, 2026",
      shutdown: undefined,
      replacement: undefined,
    });
    expect(lifecycle.get("gemini-4-argon")).toEqual({
      release: "October 13, 2026",
      shutdown: "December 15, 2026",
      replacement: "gemini-4-carbon",
    });
  });

  test("reads capability states written as text", () => {
    const spec = parseGooglePage(
      "gemini-x",
      `# Gemini X

A model built for long and complex software engineering tasks.

> **Info:**
> Use your coding agent to migrate to Gemini X today.

## gemini-x {#gemini-x}

${table([
  ["Property", "Description"],
  ["Model code", "`gemini-x`"],
  [
    "Supported data types",
    "**Inputs**\nText, Image, and [Documents](/docs/x)\n\n**Output**\nText",
  ],
  [
    "Token limits[[*]](/docs/tokens)",
    "**Context window (unified input and output token limit)**\n1,048,576\n\n**Max output**\n65,536 (default)",
  ],
  [
    "Capabilities",
    "[**Function calling**](/docs/f)\n\nsupported\n\n[**Structured outputs**](/docs/s)\n\nnot-supported\n\n[**Thinking**](/docs/t)\n\nSupported (low, high)\n\n[**Batch API**](/docs/b)\n\nNot supported",
  ],
])}`,
    );
    expect(spec).toMatchObject({
      description:
        "A model built for long and complex software engineering tasks.",
      input_tokens: 1048576,
      output_tokens: 65536,
      capabilities: { streaming: true, tool_call: true, reasoning: true },
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
    });
    expect(spec.capabilities.structured_output).toBeUndefined();
    expect(spec.capabilities.batch).toBeUndefined();
  });
});

describe("mistral", () => {
  const record = {
    id: 100,
    slug: "mistral-large-4-0",
    version: "26.10",
    status: "ga",
    description: 'Quotes " and braces } inside text.',
    releasedAt: "2026-10-05T12:00:00.000Z",
    modelIds: ["mistral-large-4", "mistral-large-latest"],
    aliases: ["mistral-large"],
    inputs: ["text", "image"],
    outputs: ["reasoning", "text"],
    features: ["function-calling", "chat-completions"],
    contextWindow: 1000000,
    weights: [
      { license: "Mistral Ecosystem Open Weight License", parameters: 1050 },
    ],
    pricing: [
      { direction: "input", priceUsd: 0.7, unit: "/M Tokens" },
      { direction: "inputCached", priceUsd: 0.07, unit: "/M Tokens" },
      { direction: "output", priceUsd: 2.1, unit: "/M Tokens" },
    ],
    replacedBy: null,
  };
  const push = (chunk: string) =>
    `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`;

  test("finds a record split across payload chunks", () => {
    const payload = `7:["$","$L1",null,{"models":[${JSON.stringify(record)}]}]`;
    const html = push(payload.slice(0, 180)) + push(payload.slice(180));
    expect(parseRecords(html)).toEqual([record] as never);
  });

  test("maps prices by direction and prefers a stable id", () => {
    const { entry, aliases } = toModel(record as never, "https://d/");
    expect(entry).toMatchObject({
      id: "mistral-large-4",
      status: "active",
      license: "mistral-ecosystem-open-weight",
      release_date: "2026-10-05",
      pricing: { input: 0.7, output: 2.1, cached_input: 0.07 },
    });
    expect(aliases).toEqual(["mistral-large-latest", "mistral-large"]);
  });

  test("keeps prices in other units out of token pricing", () => {
    const { entry } = toModel(
      {
        ...record,
        modelIds: ["mistral-ocr-2512"],
        pricing: [
          {
            direction: "input",
            priceUsd: 2,
            unit: "/1000 Pages",
            label: "Input",
          },
        ],
      } as never,
      "https://d/",
    );
    expect(entry.pricing).toBeUndefined();
    expect(entry.pricing_notes).toEqual(["Input: $2 /1000 Pages"]);
  });
});

describe("grok-build", () => {
  test("reads priced lines, fast variants and the older list", () => {
    const models = parseGrokBuild(`### Model pricing

* GPT-6 Sol (OpenAI): input $2/M, cache write $2.5/M, cache read $0.2/M, output $10/M

* Muse Ember 1.1 (Meta): input free, cache write -, cache read free, output free

### Older models

* Claude Opus 4.7 (fast mode) (Anthropic): input $30/M, cache write $37.5/M, cache read $3/M, output $150/M
`);
    expect(models).toMatchObject([
      {
        id: "gpt-6-sol",
        input: 2,
        cacheWrite: 2.5,
        cacheRead: 0.2,
        output: 10,
      },
      { id: "muse-ember-1.1", input: 0, cacheWrite: undefined, output: 0 },
      { id: "claude-opus-4.7-fast", vendor: "Anthropic", older: true },
    ]);
  });
});

describe("xai", () => {
  test("reads a long-context row as a price of the same model, beta or not", () => {
    const models = parseXai(`### Text API Pricing

| Model | Context | Input / 1M tokens | Cached input / 1M tokens | Output / 1M tokens |
| --- | --- | --- | --- | --- |
| grok-5-beta (Beta) (< 256k prompt tokens) | 576k | $1.00 (list price $2.00) | $0.10 (list price $0.20) | $3.00 (list price $6.00) |
| grok-5-beta (Beta) (≥ 256k prompt tokens) | 576k | $2.00 (list price $4.00) | $0.20 (list price $0.40) | $6.00 (list price $12.00) |
| grok-4.7 (< 200k prompt tokens) | 500k | $2.00 | $0.50 | $6.00 |
| grok-4.7 (≥ 200k prompt tokens) | 500k | $4.00 | $1.00 | $12.00 |
`);
    expect([...models.keys()]).toEqual(["grok-5-beta", "grok-4.7"]);
    expect(models.get("grok-5-beta")).toMatchObject({
      context_window: 576_000,
      pricing: { input: 1, cached_input: 0.1, output: 3 },
      pricing_notes: [
        "Base rate applies < 256k prompt tokens.",
        "≥ 256k prompt tokens: $2 input / $6 output per 1M tokens.",
      ],
    });
    expect(models.get("grok-4.7")).toMatchObject({
      pricing: { input: 2, cached_input: 0.5, output: 6 },
      pricing_notes: [
        "Base rate applies < 200k prompt tokens.",
        "≥ 200k prompt tokens: $4 input / $12 output per 1M tokens.",
      ],
    });
  });
});

describe("ollama", () => {
  test("reads each model's own tags from the library page", () => {
    const models = parseLibrary(`
<li class="a"><a href="/library/clef"><span class="group-hover">clef</span>
  <span class="x">vision</span><span class="x">8b</span></a></li>
<li class="a"><a href="/library/bge-m3"><span class="x">embedding</span>
  <span class="x">567m</span></a></li>`);
    expect(models.get("clef")).toEqual({
      capabilities: ["vision"],
      paramSizes: [8],
    });
    expect(models.get("bge-m3")).toEqual({
      capabilities: ["embedding"],
      paramSizes: [],
    });
  });

  test("credits the lab that made a model, not the one it builds on", () => {
    expect(extractCreator("phi4-mini")).toBe("microsoft");
    expect(extractCreator("llama3.3")).toBe("meta");
    expect(extractCreator("dolphin3")).toBe("unknown");
    expect(extractCreator("medllama2")).toBe("unknown");
  });
});

describe("perplexity", () => {
  test("reads announced sunsets", () => {
    expect([
      ...parseSunsets(
        "> `anthropic/claude-opus-4-5` and `anthropic/claude-sonnet-4-5` are deprecated. They sunset on January 22, 2027, and are not available from that date.",
      ),
    ]).toEqual([
      ["anthropic/claude-opus-4-5", "2027-01-22"],
      ["anthropic/claude-sonnet-4-5", "2027-01-22"],
    ]);
  });
});

describe("relisted models", () => {
  // The hash upsertModel records when a script writes "deprecated".
  const swept = {
    status: "deprecated",
    _generated: { status: "2e2f74dc" },
  };

  test("come back when only the sweep had retired them", () => {
    expect(isRelisted(swept, false)).toBe(true);
  });

  test("stay retired when the provider or a person said so", () => {
    expect(isRelisted(swept, true)).toBe(false);
    expect(
      isRelisted({ ...swept, deprecation_date: "2027-01-22" }, false),
    ).toBe(false);
    expect(
      isRelisted({ ...swept, _generated: { status: "other" } }, false),
    ).toBe(false);
    expect(isRelisted({ status: "active" }, false)).toBe(false);
  });
});

describe("renamed providers", () => {
  test("resolve by their former id", () => {
    expect(getProvider("cursor")?.id).toBe("grok-build");
    expect(getModel("cursor", "composer-2.5")).toEqual(
      getModel("grok-build", "composer-2.5"),
    );
    expect(getPriceHistory("cursor", "auto")).toEqual(
      getPriceHistory("grok-build", "auto"),
    );
  });

  test("keep the price history logged under the former id", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelpedia-"));
    const log = path.join(dir, "changes.jsonl");
    fs.writeFileSync(
      log,
      `${JSON.stringify({ ts: "2026-05-01T00:00:00.000Z", provider: "old", model: "m", action: "update", changes: { pricing: { from: { input: 1 }, to: { input: 2 } } } })}\n`,
    );
    const history = buildPriceHistory(
      [{ id: "new", models: [{ id: "m", pricing: { input: 2 } }] }],
      log,
      new Map([["old", "new"]]),
    );
    expect(Object.keys(history)).toEqual(["new/m"]);
  });
});

describe("price check", () => {
  const model = (provider: string, input: number, output: number, id = "m") =>
    ({
      id,
      provider,
      model_type: "chat",
      pricing: { input, output },
    }) as never;
  const peers = [model("a", 1.4, 4.4), model("b", 1.4, 4.4), model("c", 1, 4)];

  test("flags one misread column, not an overall discount", () => {
    expect(findPriceProblems([...peers, model("x", 0.2, 4)])).toHaveLength(1);
    expect(findPriceProblems([...peers, model("x", 0.2, 0.6)])).toEqual([]);
  });

  test("flags output priced below input", () => {
    expect(findPriceProblems([model("x", 0.97, 0.097)])).toHaveLength(1);
  });

  test("flags a catalog stuck on one price", () => {
    const stuck = Array.from({ length: 30 }, (_, i) =>
      model("x", 1, 1, `model-${i}`),
    );
    expect(findPriceProblems(stuck)).toEqual([
      { model: "x", problem: "30 of 30 models share the price $1/$1" },
    ]);
  });
});
