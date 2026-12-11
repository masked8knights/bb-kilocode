import { describe, expect, it } from "vitest";

import { parseVerboseCatalog, pickerRows } from "../adapter/catalog.mjs";

const VERBOSE = [
  // id line + pretty JSON, exactly as `kilo models --verbose` prints them
  "kilo/kilo-auto/free",
  JSON.stringify({
    id: "kilo-auto/free",
    providerID: "kilo",
    name: "Kilo Auto Free",
    status: "active",
    variants: {},
  }),
  "kilo/~anthropic/claude-fable-5.2",
  JSON.stringify({
    id: "~anthropic/claude-fable-5.2",
    providerID: "kilo",
    name: "Anthropic: Claude Fable 5.2 ($$$$)",
    status: "active",
    options: { description: "The strongest Fable.\nSecond line with { braces }." },
    cost: { input: 8, output: 40 },
    variants: {
      low: { reasoning: { enabled: true, effort: "low" } },
      medium: { reasoning: { enabled: true, effort: "medium" } },
      high: { reasoning: { enabled: true, effort: "high" } },
      xhigh: { reasoning: { enabled: true, effort: "xhigh" } },
      max: { reasoning: { enabled: true, effort: "max" } },
    },
  }),
  "kilo/deepseek/deepseek-v4.1-flash",
  JSON.stringify({
    id: "deepseek/deepseek-v4.1-flash",
    providerID: "kilo",
    name: "DeepSeek: V4.1 Flash",
    status: "active",
    cost: { input: 0.5, output: 2 },
    variants: { none: {}, low: {}, high: {}, max: {} },
  }),
  "kilo/gemini/gemini-3-pro-image",
  JSON.stringify({
    id: "gemini/gemini-3-pro-image",
    providerID: "kilo",
    name: "Google: Gemini 3 Pro Image",
    status: "active",
    variants: { thinking: {} },
  }),
  "kilo/retired/old-model",
  JSON.stringify({
    id: "retired/old-model",
    providerID: "kilo",
    name: "Retired",
    status: "disabled",
    variants: { high: {} },
  }),
].join("\n");

describe("parseVerboseCatalog", () => {
  it("recovers every JSON block, skipping id lines", () => {
    const models = parseVerboseCatalog(VERBOSE);
    expect(models.map((model) => model.id)).toEqual([
      "kilo-auto/free",
      "~anthropic/claude-fable-5.2",
      "deepseek/deepseek-v4.1-flash",
      "gemini/gemini-3-pro-image",
      "retired/old-model",
    ]);
  });

  it("survives braces inside strings and nested objects", () => {
    const models = parseVerboseCatalog(VERBOSE);
    expect(models[1].options.description).toContain("{ braces }");
    expect(models[1].variants.max).toBeDefined();
  });

  it("returns nothing for garbage input instead of throwing", () => {
    expect(parseVerboseCatalog("")).toEqual([]);
    expect(parseVerboseCatalog("not json at all")).toEqual([]);
  });
});

describe("pickerRows", () => {
  const rows = pickerRows(parseVerboseCatalog(VERBOSE));

  it("keeps active models only, Kilo Auto first, catalog order after", () => {
    expect(rows.map((row) => row.id)).toEqual([
      "kilo/kilo-auto/free",
      "kilo/~anthropic/claude-fable-5.2",
      "kilo/deepseek/deepseek-v4.1-flash",
      "kilo/gemini/gemini-3-pro-image",
    ]);
  });

  it("prefixes ids with kilo/ so they match the ACP model option values", () => {
    for (const row of rows) expect(row.model).toBe(row.id);
  });

  it("maps variant keys to BB reasoning efforts in ladder order", () => {
    const fable = rows[1];
    expect(fable.supportedReasoningEfforts.map((e: any) => e.reasoningEffort)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(fable.defaultReasoningEffort).toBe("medium");
  });

  it("sorts a sparse variant set and prefers medium for the default", () => {
    const deepseek = rows[2];
    expect(deepseek.supportedReasoningEfforts.map((e: any) => e.reasoningEffort)).toEqual([
      "none",
      "low",
      "high",
      "max",
    ]);
    expect(deepseek.defaultReasoningEffort).toBe("high");
  });

  it("falls back to the provider default when no BB variant matches", () => {
    const image = rows[3];
    expect(image.supportedReasoningEfforts).toEqual([
      { reasoningEffort: "medium", description: "Provider default" },
    ]);
    expect(image.defaultReasoningEffort).toBe("medium");
  });

  it("uses the CLI's display name and first description line", () => {
    const fable = rows[1];
    expect(fable.displayName).toBe("Anthropic: Claude Fable 5.2 ($$$$)");
    expect(fable.description).toBe("The strongest Fable.");
  });

  it("describes a model without a description from its cost", () => {
    expect(rows[2].description).toBe("Costs $0.50/M in / $2/M out per million tokens.");
  });

  it("marks kilo-auto/free as the default and keeps the router's copy", () => {
    expect(rows.filter((row) => row.isDefault).map((row) => row.id)).toEqual([
      "kilo/kilo-auto/free",
    ]);
    expect(rows[0].description).toBe(
      "Kilo's automatic router on the free tier — runs without signing in.",
    );
    expect(rows[0].supportedReasoningEfforts).toEqual([
      { reasoningEffort: "medium", description: "Provider default" },
    ]);
  });
});
