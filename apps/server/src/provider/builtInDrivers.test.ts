import { expect, it } from "vite-plus/test";

import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

it("registers Forge as the only built-in provider", () => {
  expect(BUILT_IN_DRIVERS.map((driver) => driver.driverKind)).toEqual(["forge"]);
});
