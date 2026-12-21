import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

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

// Dev runs the adapter from the workspace package; packaged builds ship it bundled beside the server chunks.
export function resolveForgeAdapterEntry(): string {
  try {
    const packageJsonPath = require.resolve("@t3tools/provider-forge/package.json");
    const packageDir = packageJsonPath.slice(0, packageJsonPath.length - "/package.json".length);
    return `${packageDir}/dist-adapter/adapter/index.js`;
  } catch {
    return fileURLToPath(new URL("./forge-adapter.mjs", import.meta.url));
  }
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
        // Inside Electron, execPath is the app binary; it must run as plain Node.
        env: {
          ...(environment ?? process.env),
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
