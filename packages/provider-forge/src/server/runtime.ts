import { createRequire } from "node:module";

import { ProviderDriverKind } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

export const FORGE_PROVIDER = ProviderDriverKind.make("forge");

const require = createRequire(import.meta.url);

/**
 * Resolve `<pkg>/dist-adapter/index.js` through the package.json export so the
 * driver works when bundled into the server (dev). WP9 moves the entry into
 * the desktop bundle and resolves it asar-safely.
 */
export function resolveForgeAdapterEntry(): string {
  const packageJsonPath = require.resolve("@t3tools/provider-forge/package.json");
  const packageDir = packageJsonPath.slice(0, packageJsonPath.length - "/package.json".length);
  return `${packageDir}/dist-adapter/adapter/index.js`;
}

export function forgeAdapterMissingMessage(entry: string): string {
  return `The bundled Forge agent is not built yet (expected at ${entry}). Run \`pnpm --filter @t3tools/provider-forge build:adapter\`.`;
}

export interface ForgeAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly environment?: NodeJS.ProcessEnv;
}

// The adapter is spawned with the server's own Node. Credentials reach it via
// the environment: FORGE_TOKEN_BROKER (WP3) or, for internal bring-up,
// FORGE_TOKEN / FORGE_TENANT_ID / FORGE_BASE_URL.
export const makeForgeAcpRuntime = Effect.fn("ForgeProvider.makeForgeAcpRuntime")(function* (
  input: ForgeAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: process.execPath,
        args: [resolveForgeAdapterEntry()],
        cwd: input.cwd,
        ...(environment === undefined ? {} : { env: environment }),
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
