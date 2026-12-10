import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";

import { buildInitialForgeProviderSnapshot, gatewayCatalogToProviderModels } from "./status.ts";

describe("Forge provider snapshot", () => {
  it("declares that background text generation is unsupported", async () => {
    const snapshot = await Effect.runPromise(
      buildInitialForgeProviderSnapshot({ enabled: true }),
    );
    expect(snapshot.supportsTextGeneration).toBe(false);
  });
});

const catalog = {
  defaultModelId: "economy",
  models: [
    { id: "economy", name: "Economy", contextWindow: 16384 },
    { id: "pro", name: "Pro", contextWindow: 16384 },
  ],
};

describe("gatewayCatalogToProviderModels", () => {
  it("maps gateway models to picker models with the default marked", () => {
    const models = gatewayCatalogToProviderModels(catalog);
    expect(models.map((model) => model.slug)).toEqual(["economy", "pro"]);
    expect(models[0]).toMatchObject({ isDefault: true, isCustom: false });
    expect(models[1]).not.toMatchObject({ isDefault: true });
  });

  it("falls back to the first model when the gateway names no default", () => {
    const models = gatewayCatalogToProviderModels({ ...catalog, defaultModelId: "" });
    expect(models[0]).toMatchObject({ isDefault: true });
  });

  it("keeps an empty catalog empty", () => {
    expect(gatewayCatalogToProviderModels({ defaultModelId: "", models: [] })).toEqual([]);
  });
});
