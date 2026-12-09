import { makeProviderSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// forge: Forge is the built-in agent. There is deliberately nothing to
// configure here — the gateway URL and credentials come from the desktop's
// Forge session (token broker) or, during internal bring-up, from
// FORGE_BASE_URL / FORGE_TOKEN / FORGE_TENANT_ID environment variables.
export const ForgeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["enabled"],
  },
);
export type ForgeSettings = typeof ForgeSettings.Type;
