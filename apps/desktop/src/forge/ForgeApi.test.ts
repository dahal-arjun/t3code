import { describe, expect, it } from "vitest";

import { ForgeApiError, isForgeAuthFailure } from "./ForgeApi.ts";

describe("isForgeAuthFailure", () => {
  it("treats the gateway's invalid-refresh-token 400 as an auth failure", () => {
    expect(isForgeAuthFailure(new ForgeApiError({ message: "invalid", status: 400 }))).toBe(true);
    expect(isForgeAuthFailure(new ForgeApiError({ message: "unauthorized", status: 401 }))).toBe(
      true,
    );
    expect(isForgeAuthFailure(new ForgeApiError({ message: "forbidden", status: 403 }))).toBe(true);
    expect(isForgeAuthFailure(new ForgeApiError({ message: "missing", status: 404 }))).toBe(false);
    expect(isForgeAuthFailure(new ForgeApiError({ message: "offline" }))).toBe(false);
  });
});
