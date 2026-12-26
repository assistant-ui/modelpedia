import { describe, expect, test } from "bun:test";
import { createReleaseDateLookup, dateInId } from "./release-dates";
import { sortModels } from "./sort";

const model = (id: string, rest: Record<string, unknown> = {}) => ({
  id,
  name: id,
  provider: "acme",
  created_by: "acme",
  model_type: "chat",
  ...rest,
});

function order(models: ReturnType<typeof model>[], catalog = models) {
  return sortModels(models, createReleaseDateLookup(catalog)).map((m) => m.id);
}

describe("dateInId", () => {
  test("reads the ways providers write a date", () => {
    expect(dateInId("gpt-image-2-2026-04-21")).toBe("2026-04-21");
    expect(dateInId("deepseek41-flash-20261214")).toBe("2026-12-14");
    expect(dateInId("command-a-plus-05-2026")).toBe("2026-05");
    expect(dateInId("jamba-mini-2-2026-01")).toBe("2026-01");
    expect(dateInId("mistral-small-2603")).toBe("2026-03");
  });

  test("leaves sizes and versions alone", () => {
    for (const id of ["mistral-7b-01", "moonshot-v1-128k", "llama-405b"]) {
      expect(dateInId(id)).toBeUndefined();
    }
  });
});

describe("sortModels", () => {
  test("a parameter count does not outrank a newer model", () => {
    expect(
      order([
        model("mistral-7b-01", { release_date: "2023-09-27" }),
        model("mistral-large-4", { release_date: "2026-10-05" }),
        model("mistral-small-2603"),
      ]),
    ).toEqual(["mistral-large-4", "mistral-small-2603", "mistral-7b-01"]);
  });

  test("undated models follow, highest version first", () => {
    expect(
      order([
        model("nova-2"),
        model("nova-3"),
        model("nova-1", { release_date: "2024-01-01" }),
      ]),
    ).toEqual(["nova-1", "nova-3", "nova-2"]);
  });

  test("a retired model stays last however new it is", () => {
    expect(
      order([
        model("new", { release_date: "2026-12-01", status: "deprecated" }),
        model("old", { release_date: "2024-01-01" }),
      ]),
    ).toEqual(["old", "new"]);
  });

  test("a reseller borrows the creator's date", () => {
    const catalog = [
      model("glm-5.4", { release_date: "2026-11-24" }),
      model("other/glm-5.4", { provider: "mall", release_date: "2026-12-20" }),
    ];
    const lookup = createReleaseDateLookup(catalog);
    expect(lookup(model("org/GLM-5.4", { provider: "shop" }))).toBe(
      "2026-11-24",
    );
  });

  test("a same-named model by someone else lends no date", () => {
    const lookup = createReleaseDateLookup([
      model("video/v1/tts", {
        provider: "mall",
        created_by: "other",
        release_date: "2025-09-13",
      }),
    ]);
    expect(lookup(model("tts", { provider: "shop" }))).toBeUndefined();
  });

  test("an alias uses the date its snapshot publishes", () => {
    const mini = model("jamba-mini", { snapshots: ["jamba-mini-2"] });
    const lookup = createReleaseDateLookup([
      mini,
      model("jamba-mini-2", { release_date: "2026-01" }),
    ]);
    expect(lookup(mini)).toBe("2026-01");
  });
});
