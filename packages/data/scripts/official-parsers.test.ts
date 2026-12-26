import { describe, expect, test } from "bun:test";
import { parseTables } from "./fetch-alibaba.ts";
import {
  parseLibrary,
  parseModelPage as parseBasetenPage,
  toModalities,
  typeOf,
} from "./fetch-baseten.ts";
import {
  parseDeprecations as parseCerebrasDeprecations,
  parseOverview,
} from "./fetch-cerebras.ts";
import {
  parseChangelog,
  parsePricingPage as parseDeepSeek,
} from "./fetch-deepseek.ts";
import { parseCatalog as parseMinimax } from "./fetch-minimax.ts";
import {
  parseModelList,
  parsePricingPage as parseMoonshot,
} from "./fetch-moonshot.ts";
import {
  parseCatalog,
  parseDeprecations,
  parseModelPage,
  parsePricing,
} from "./openai-parser.ts";

/**
 * Fixtures are excerpts of the upstream pages as served in December 2026, cut
 * down to the structure each parser depends on.
 */

describe("openai", () => {
  test("lists the catalog", () => {
    const catalog = parseCatalog(`
- [GPT-6.3 Astra](/api/docs/models/gpt-6.3-astra.md): Our flagship model for your hardest projects
- [GPT-6.2 Sol](/api/docs/models/gpt-6.2-sol.md): Our go-to model for everyday work
- [Compare models](/api/docs/models/compare)
`);
    expect([...catalog.keys()]).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(catalog.get("gpt-6.3-astra")).toMatchObject({
      display_name: "GPT-6.3 Astra",
      tagline: "Our flagship model for your hardest projects",
    });
  });

  test("reads prices by column", () => {
    const pricing = parsePricing(`
### Standard pricing data

| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Long context input | Long context output |
| --- | --- | --- | --- | --- | --- | --- |
| gpt-6.3-astra | $8.00 | $40.00 | $0.40 | $10.00 | $16.00 | $60.00 |
| gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.20 | $0.75 |
`);
    expect(pricing.get("gpt-6.3-astra")?.main).toMatchObject({
      input: 8,
      output: 40,
      cached_input: 0.4,
    });
    expect(pricing.get("gpt-6-luna")?.main).toMatchObject({
      input: 0.1,
      output: 0.5,
      cached_input: 0.01,
    });
  });

  test("joins every id of a deprecation row, and models only", () => {
    const deprecations = parseDeprecations(`
## Upcoming deprecations

| Shutdown date | Affected model | Status | Recommended replacement | Notice date |
| --- | --- | --- | --- | --- |
| **Jan 14, 2027** | <a id="gpt-4-series"></a>\`gpt-4o\`, \`gpt-4o-2024-08-06\` | Deprecated | \`gpt-6-luna\` | Oct 14, 2026 |

## Feature and endpoint deprecations

| Shutdown date | Affected feature or endpoint | Status | Recommended replacement | Notice date |
| --- | --- | --- | --- | --- |
| **Feb 26, 2027** | \`/v1/audio/translations\` | Deprecated | \`/v1/realtime/translations\` | Aug 26, 2026 |
`);
    expect([...deprecations.keys()]).toEqual(["gpt-4o", "gpt-4o-2024-08-06"]);
    expect(deprecations.get("gpt-4o-2024-08-06")).toMatchObject({
      deprecation_date: "2026-10-14",
      retirement_date: "2027-01-14",
      successor: "gpt-6-luna",
    });
  });

  test("reads limits and modalities from a model page", () => {
    const { detail, compare } = parseModelPage(
      `# GPT-6.3 Astra

> For the complete documentation index, see [llms.txt](/llms.txt).

> Our flagship model for your hardest projects

Model ID: \`gpt-6.3-astra\`

## Model details

- 1,050,000 context window
- 128,000 max output tokens
- Input modalities: text, image
- Output modalities: text
`,
      "",
      "gpt-6.3-astra",
    );
    expect(detail).toMatchObject({
      name: "gpt-6.3-astra",
      tagline: "Our flagship model for your hardest projects",
      deprecated: false,
    });
    expect(compare).toMatchObject({
      context_window: 1050000,
      max_output_tokens: 128000,
      modalities: { input: ["text", "image"], output: ["text"] },
    });
  });
});

describe("deepseek", () => {
  const page = `<table><tr><td colspan="3">MODEL</td><td>deepseek-flash<sup>(1)</sup></td><td>deepseek-v4-pro</td></tr>
<tr><td colspan="3">MODEL VERSION</td><td>DeepSeek-V4.1-Flash-1214</td><td>DeepSeek-V4-Pro-0813</td></tr>
<tr><td colspan="3">CONTEXT LENGTH</td><td colspan="2">1M</td></tr>
<tr><td colspan="3">MAX OUTPUT</td><td colspan="2">MAXIMUM: 384K</td></tr>
<tr><td rowspan="2">FEATURES</td><td colspan="2">Tool Calls</td><td>✓</td><td>✓</td></tr>
<tr><td colspan="2">Vision</td><td>✓</td><td>Not supported</td></tr>
<tr><td rowspan="6">PRICING<sup>(2)</sup></td><td rowspan="2">1M INPUT TOKENS<br>(CACHE HIT)</td><td>OFF-PEAK</td><td>$0.003</td><td>$0.022</td></tr>
<tr><td>PEAK</td><td>$0.006</td><td>$0.044</td></tr>
<tr><td rowspan="2">1M INPUT TOKENS<br>(CACHE MISS)</td><td>OFF-PEAK</td><td>$0.15</td><td>$0.66</td></tr>
<tr><td>PEAK</td><td>$0.3</td><td>$1.32</td></tr>
<tr><td rowspan="2">1M OUTPUT TOKENS</td><td>OFF-PEAK</td><td>$0.6</td><td>$1.98</td></tr>
<tr><td>PEAK</td><td>$1.2</td><td>$3.96</td></tr></table>`;

  test("gives each model its own off-peak price (#101)", () => {
    const [flash, pro] = parseDeepSeek(page);
    expect(flash).toMatchObject({
      id: "deepseek-flash",
      version: "DeepSeek-V4.1-Flash-1214",
      max_output_tokens: 384000,
      features: ["Tool Calls", "Vision"],
      pricing: { input: 0.15, output: 0.6, cached_input: 0.003 },
    });
    expect(pro).toMatchObject({
      id: "deepseek-v4-pro",
      features: ["Tool Calls"],
      pricing: { input: 0.66, output: 1.98, cached_input: 0.022 },
    });
  });

  test("still reads a table without peak hours", () => {
    const flat = page
      .replace(/<tr><td>PEAK<\/td>.*<\/tr>/g, "")
      .replaceAll("<td>OFF-PEAK</td>", "");
    expect(parseDeepSeek(flat).map((m) => m.pricing?.input)).toEqual([
      0.15, 0.66,
    ]);
  });

  test("reads releases, and nothing from a blocked page (#140)", () => {
    expect(
      parseChangelog(`<h2>Date: 2026-12-25</h2><h3>Search API now supports image search</h3>
<h2>Date: 2026-12-14</h2><h3>DeepSeek-V4.1-Flash-1214 Update</h3><p>use <code>deepseek-flash</code></p>`),
    ).toEqual([
      {
        date: "2026-12-14",
        version: "DeepSeek-V4.1-Flash-1214",
        models: ["deepseek-flash"],
      },
    ]);
    expect(parseChangelog("<p>Please verify you are human</p>")).toEqual([]);
  });
});

describe("cerebras", () => {
  const link = "https://inference-docs.cerebras.ai/models";

  test("finds catalog columns by header", () => {
    const table = (first: string, second: string, rows: string[][]) =>
      `## Available Models\n\n| ${first} | ${second} | Parameters | Speed (tokens/s) |\n| :- | :- | :- | :- |\n${rows
        .map((row) => `| ${row.join(" | ")} |`)
        .join("\n")}\n\n## Model Compression\n`;
    const name = `[OpenAI GPT OSS](${link}/openai-oss.md)`;
    const expected = [
      {
        id: "gpt-oss-120b",
        name: "OpenAI GPT OSS",
        slug: "openai-oss",
        parameters: "120 billion",
        speed: 3000,
        status: "active" as const,
      },
    ];
    expect(
      parseOverview(
        table("Model Name", "Model ID", [
          [name, "`gpt-oss-120b`", "120 billion", "\\~3000"],
        ]),
      ),
    ).toEqual(expected);
    expect(
      parseOverview(
        table("Model ID", "Model Name", [
          ["`gpt-oss-120b`", name, "120 billion", "\\~3000"],
        ]),
      ),
    ).toEqual(expected);
  });

  test("reads retired models, not deprecated parameters", () => {
    const entries = parseCerebrasDeprecations(
      `**2026-09-03**

**Gemma 4 31B availability changes with Shared Inference**

Starting September 3, 2026, \`gemma-4-31b\` is no longer available.

Use [\`qwen-3.8-27b\`](${link}/qwen-3.8-27b) for Shared Inference workloads.

**2026-05-27**

**Deprecated \`llama3.1-8b\` and \`qwen-3-235b-a22b-instruct-2507\`**

We recommend migrating to [GPT OSS 120B](${link}/openai-oss.md).

**2026-03-24**

**Deprecating \`disable_reasoning\` parameter for \`zai-glm-4.7\`**

The parameter will no longer be supported after **July 21, 2026**.
`,
      new Map([["openai-oss", "gpt-oss-120b"]]),
    );
    expect(entries.map((e) => [e.id, e.date, e.successor])).toEqual([
      ["gemma-4-31b", "2026-09-03", "qwen-3.8-27b"],
      ["llama3.1-8b", "2026-05-27", "gpt-oss-120b"],
      ["qwen-3-235b-a22b-instruct-2507", "2026-05-27", "gpt-oss-120b"],
    ]);
  });
});

describe("moonshot", () => {
  test("keeps the deprecated list out of the catalog", () => {
    expect(
      parseModelList(`## Multi-modal Model

| Model Name | Description |
| - | - |
| \`kimi-k3.1-pro\` | The first model of the new K3.1 series |
| \`kimi-k3\` | Kimi's previous-generation flagship |

## Deprecated Models

| Model Name | Description |
| - | - |
| \`kimi-k2.5\` | Deprecated |
`),
    ).toEqual(["kimi-k3.1-pro", "kimi-k3"]);
  });

  test("reads prices and the context window of the series", () => {
    expect(
      parseMoonshot(
        "rows:[[_jsx(_components.a,{href:`/guide/k`,children:`kimi-k3.1-pro`}),`$2.00 / MTok`,`$10.00 / MTok`,`$0.20 / MTok`,`$2.00 / MTok`,`$4.00 / MTok`]]",
        "All K3 series models support a 1,048,576-token context window.",
      ),
    ).toEqual([
      {
        id: "kimi-k3.1-pro",
        input: 2,
        output: 10,
        cached_input: 0.2,
        cache_write: 2,
        cache_write_1h: 4,
        context_window: 1048576,
      },
    ]);
  });
});

describe("alibaba tables", () => {
  test("reads HTML and markdown tables alike", () => {
    const expected = {
      header: ["model", "input price", "output price"],
      cells: ["qwen3.8-max", "$1.2", "$6"],
      ids: ["qwen3.8-max"],
    };
    for (const page of [
      "<table><tr><th>Model</th><th>Input price</th><th>Output price</th></tr><tr><td>qwen3.8-max</td><td>$1.2</td><td>$6</td></tr></table>",
      "| **Model** | **Input price** | **Output price** |\n| --- | --- | --- |\n| qwen3.8-max | $1.2 | $6 |\n",
    ]) {
      const [table] = parseTables(page);
      expect(table.header).toEqual(expected.header);
      expect(table.rows[0].cells).toEqual(expected.cells);
      expect(table.rows[0].ids).toEqual(expected.ids);
    }
  });
});

describe("baseten", () => {
  test("reads the model list, not links or text on the page", () => {
    const item = (url: string) => ({
      id: "PooHGVuAR_K99KttpkosMQ",
      name: "GLM-5.4",
      releaseDate: "2026-11-23",
      details: "Z AI/GLM-5.4",
      url,
      badges: [{ text: "Model API" }],
      filters: { tag: ["model-apis", "llms"], publisher: ["z-ai"] },
    });
    const list = JSON.stringify([
      item("/library/glm-54/"),
      item("https://example.org/library/gpt-demo/"),
      item("/blog/gpt-2-to-kimi-k3-explained/"),
    ]);
    // Cut mid-record: the page streams the list in chunks.
    const push = (chunk: string) =>
      `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`;
    expect(
      parseLibrary(`<a href="/library/gpt-link/">x</a>
<p>"/library/gpt-text/"</p><a href="/author/philip-kiely/">Philip</a>
${push(list.slice(0, 60))}${push(list.slice(60))}`),
    ).toEqual([
      {
        slug: "glm-54",
        name: "GLM-5.4",
        releaseDate: "2026-11-23",
        publisher: ["z-ai"],
        tag: ["model-apis", "llms"],
      },
    ]);
  });
});

describe("baseten model pages", () => {
  const spec = (rows: [string, string][]) =>
    rows
      .map(([k, v]) => `<div><dt>${k}</dt><dd class="x">${v}</dd></div>`)
      .join("");

  test("reads the spec and token pricing tables", () => {
    expect(
      parseBasetenPage(`<meta name="description" content="Z.AI&#x27;s first Loop Transformer."/>
${spec([
  ["Size", "754B-A40B"],
  ["License", "Apache 2.0"],
  ["Input modalities", "Text, Image"],
  ["Output modalities", "Text"],
])}<h2>Pricing per 1M tokens</h2>${spec([
        ["Input", "$1.40"],
        ["Cache input", "$0.18"],
        ["Output", "$4.40"],
      ])}`),
    ).toEqual({
      description: "Z.AI's first Loop Transformer.",
      license: "apache-2.0",
      parameters: 754,
      active_parameters: 40,
      input: ["text", "image"],
      output: ["text"],
      pricing: { input: 1.4, output: 4.4, cached_input: 0.18 },
    });
  });

  test("leaves a model without token pricing unpriced", () => {
    const page = parseBasetenPage(
      spec([
        ["Size", "600M"],
        ["Input", "$0.50"],
        ["License", "Proprietary - Runway"],
      ]),
    );
    expect(page.pricing).toBeUndefined();
    expect(page.parameters).toBe(0.6);
    expect(page.license).toBe("proprietary");
  });

  test("does not take a training price for a token price", () => {
    const training = `<h2>Training per 1M tokens</h2>${spec([
      ["Input", "$0.48"],
      ["Output", "$2.88"],
    ])}`;
    const tokens = `<h2>Pricing per 1M tokens</h2>${spec([
      ["Input", "$0.25"],
      ["Output", "$1.00"],
    ])}`;
    const expected = { input: 0.25, output: 1 };
    expect(parseBasetenPage(training + tokens).pricing).toEqual(expected);
    expect(parseBasetenPage(tokens + training).pricing).toEqual(expected);
    expect(parseBasetenPage(training).pricing).toBeUndefined();
  });

  test("a type decides the output its page leaves out", () => {
    const text = { input: ["text"], output: ["text"] };
    expect(toModalities(text, "tts")?.output).toEqual(["audio"]);
    expect(toModalities(text, "video")?.output).toEqual(["video"]);
    expect(toModalities(text, "chat")?.output).toEqual(["text"]);
    expect(
      toModalities({ input: ["text"], output: ["embedding"] }, "embed")?.output,
    ).toEqual(["text"]);
    expect(toModalities({ input: [], output: [] }, "chat")).toBeUndefined();
  });

  test("types a model by what it puts out before its section", () => {
    expect(typeOf("glm-54", ["llms", "image-to-text"], ["text"])).toBe("chat");
    expect(typeOf("sid-2", ["embedding"], ["reranked list"])).toBe("rerank");
    expect(typeOf("qwen3-8b-reranker", ["embedding"], [])).toBe("rerank");
    expect(typeOf("wan-2-2-t2v", ["image-generation"], ["video"])).toBe(
      "video",
    );
    expect(typeOf("bison-1", ["system-one"], ["structured decision"])).toBe(
      "classification",
    );
    expect(typeOf("deepseek-r1", ["llms"], ["text"])).toBe("reasoning");
    expect(typeOf("shieldstral-1-3b", ["llms"], ["text"])).toBe("moderation");
    expect(typeOf("bionemo-evo2-7b", ["biology"], [])).toBe("other");
  });
});

describe("minimax", () => {
  test("splits a row that covers several models", () => {
    const models = parseMinimax(
      `## Available Models

### Video Models

| Model | Description |
| :- | :- |
| [T2V-01 / T2V-01-Director](https://platform.minimax.io/docs/t2v.md) | Legacy text-to-video models. |
`,
      "",
    );
    expect(models.map((m) => m.name)).toEqual(["T2V-01", "T2V-01-Director"]);
  });
});
