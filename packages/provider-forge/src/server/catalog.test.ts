import { describe, expect, it } from "vitest";

import { gatewayCatalogToProviderModels } from "./status.ts";

describe("gatewayCatalogToProviderModels", () => {
  const models = gatewayCatalogToProviderModels({
    defaultModelId: "economy",
    models: [
      {
        id: "economy",
        name: "Economy",
        reasoningEfforts: ["none", "low", "high"],
        defaultReasoningEffort: "low",
      },
      { id: "fast", name: "Fast", reasoningEfforts: ["low", "max"] },
      { id: "plain", name: "Plain" },
    ],
  });

  it("offers each model's efforts as a reasoning picker, defaulting to the admin's choice", () => {
    expect(models[0]?.capabilities?.optionDescriptors).toMatchObject([
      {
        id: "reasoningEffort",
        label: "Reasoning",
        options: [
          { id: "none", label: "None" },
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ]);
  });

  it("adds a provider default choice when the model names no default", () => {
    expect(models[1]?.capabilities?.optionDescriptors).toMatchObject([
      {
        id: "reasoningEffort",
        options: [
          { id: "default", label: "Default", isDefault: true },
          { id: "low", label: "Low" },
          { id: "max", label: "Max" },
        ],
      },
    ]);
  });

  it("offers no picker for a model without efforts", () => {
    expect(models[2]?.capabilities?.optionDescriptors).toEqual([]);
  });
});
