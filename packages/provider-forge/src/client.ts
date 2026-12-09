import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { ForgeSettings } from "./settings.ts";

const TILE =
  "M260 0H940A260 260 0 0 1 1200 260V940A260 260 0 0 1 940 1200H260A260 260 0 0 1 0 940V260A260 260 0 0 1 260 0Z";
// Stylized spark: the Forge mark is cut out of the tile so a monochrome
// rendering still shows it.
const SPARK = "M600 240L690 525L960 600L690 675L600 960L510 675L240 600L510 525L600 240Z";

export const forgeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("forge"),
  label: "Forge",
  settingsSchema: ForgeSettings,
  hasDefaultInstance: true,
  icon: {
    viewBox: "0 0 1200 1200",
    fill: { light: "#FF5A1F", dark: "#FF6A33" },
    paths: [{ d: `${TILE}${SPARK}`, fillRule: "evenodd" }],
  },
});
