import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";
import { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";

import { FORGE_PROVIDER } from "../server/runtime.ts";

// Mirrors checkForgeProviderStatus + the identity stamp in ForgeDriver: the
// snapshot the client must be able to decode, or the whole providerStatuses
// frame is dropped and the composer shows "No provider available".
const snapshot = {
  ...buildServerProvider({
    driver: FORGE_PROVIDER,
    presentation: {
      displayName: "Forge",
      showInteractionModeToggle: false,
      supportedRuntimeModes: ["approval-required", "full-access"],
    },
    enabled: true,
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    probe: {
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
    },
  }),
  instanceId: ProviderInstanceId.make("forge"),
  driver: FORGE_PROVIDER,
  continuation: { groupKey: "forge:instance:forge" },
};

describe("Forge snapshot wire shape", () => {
  it("decodes as a ServerProvider", () => {
    const decoded = Schema.decodeSync(ServerProvider)(snapshot);
    expect(decoded.driver).toBe("forge");
    expect(decoded.enabled).toBe(true);
  });

  it("survives a wire encode/decode round trip", () => {
    const encoded = Schema.encodeSync(ServerProvider)(Schema.decodeSync(ServerProvider)(snapshot));
    const decoded = Schema.decodeSync(ServerProvider)(encoded);
    expect(decoded.status).toBe("ready");
  });
});
