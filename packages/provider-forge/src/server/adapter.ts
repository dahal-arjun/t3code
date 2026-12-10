import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import { ForgeSettings } from "../settings.ts";
import { FORGE_PROVIDER, makeForgeAcpRuntime } from "./runtime.ts";

const decodeForgeSettings = Schema.decodeSync(ForgeSettings);

// v1: the Forge adapter is a spec-compliant generic ACP agent. Model choice
// arrives with session/new configOptions; switching mid-session is not
// supported yet, matching the base capabilities.
const ForgeProviderCapabilitiesV2 = AcpProviderCapabilitiesV2;

export interface ForgeAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: ForgeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
}

function makeForgeAcpAdapterFlavor(options: ForgeAdapterV2Options): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeForgeAcpRuntime({
        ...runtimeInput,
        environment: { ...options.environment, ...processEnvironment },
      });
    });
  return {
    driver: FORGE_PROVIDER,
    capabilities: ForgeProviderCapabilitiesV2,
    makeRuntime,
    // The adapter speaks MCP over HTTP itself, which is how it reaches T3's preview browser.
    mcpOverHttp: true,
    permissionDisposition: (policy, request) =>
      forgeApprovalRequired(request._meta) ? "ask" : acpPermissionDisposition(policy, request),
  };
}

/** The organization requires a person to approve; T3's full-access mode must not answer for them. */
export function forgeApprovalRequired(meta: unknown): boolean {
  if (meta === null || typeof meta !== "object") return false;
  const forge = (meta as { forge?: unknown }).forge;
  return (
    forge !== null &&
    typeof forge === "object" &&
    (forge as { approvalRequired?: unknown }).approvalRequired === true
  );
}

export const makeForgeAdapterV2 = Effect.fn("ForgeProvider.makeForgeAdapterV2")(function* (
  options: ForgeAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeForgeAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
});

export type ForgeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const ForgeAdapterV2Driver: ProviderAdapterDriver<ForgeSettings, ForgeAdapterV2DriverEnv> = {
  driverKind: FORGE_PROVIDER,
  configSchema: ForgeSettings,
  defaultConfig: (): ForgeSettings => decodeForgeSettings({}),
  create: Effect.fn("ForgeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<ForgeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeForgeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: FORGE_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: FORGE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create the Forge ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
