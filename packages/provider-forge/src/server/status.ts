import { type RuntimeMode, type ServerProviderModel } from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";

import type { ForgeSettings } from "../settings.ts";
import {
  AuthRequiredError,
  makeTokenSource,
} from "../shared/tokenSource.js";
import {
  REASONING_EFFORT_OPTION_ID,
  reasoningEffortChoices,
  reasoningEffortLabel,
} from "../shared/reasoningEffort.js";
import { FORGE_PROVIDER, forgeAdapterMissingMessage, resolveForgeAdapterEntry } from "./runtime.ts";

const FORGE_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

const FORGE_PRESENTATION = {
  displayName: "Forge",
  showInteractionModeToggle: false,
  supportedRuntimeModes: FORGE_SUPPORTED_RUNTIME_MODES,
} as const;

const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const CATALOG_PROBE_TIMEOUT = "10 seconds";
const CATALOG_PROBE_MAX_BYTES = 1024 * 1024;

interface ForgeCatalogBody {
  readonly defaultModelId: string;
  readonly models: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly contextWindow?: number;
    readonly reasoningEfforts?: ReadonlyArray<string>;
    readonly defaultReasoningEffort?: string;
  }>;
}

// The composer's effort picker for a model; the adapter advertises the same
// choices as a session config option, which the generic option loop then sets.
function forgeModelCapabilities(model: ForgeCatalogBody["models"][number]) {
  const effort = reasoningEffortChoices(model.reasoningEfforts, model.defaultReasoningEffort);
  if (effort.values.length === 0) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: REASONING_EFFORT_OPTION_ID,
        label: "Reasoning",
        options: effort.values.map((value) => ({
          value,
          label: reasoningEffortLabel(value),
          isDefault: value === effort.defaultValue,
        })),
      }),
    ],
  });
}

// The gateway catalog is the source of truth for the picker's model list
// (WP6 filters it by org policy before it reaches sessions).
export function gatewayCatalogToProviderModels(
  catalog: ForgeCatalogBody,
): ReadonlyArray<ServerProviderModel> {
  const defaultSlug =
    catalog.defaultModelId.trim().length > 0 ? catalog.defaultModelId : catalog.models[0]?.id;
  return catalog.models.map((model) => ({
    slug: model.id,
    name: model.name,
    isCustom: false,
    ...(model.id === defaultSlug ? { isDefault: true } : {}),
    capabilities: forgeModelCapabilities(model),
  }));
}

interface CatalogFetchOutcome {
  readonly status: number;
  readonly text: string;
  readonly failed?: string;
}

export function catalogOutcomeToProviderModels(outcome: CatalogFetchOutcome): {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly error: string | undefined;
} {
  if (outcome.failed !== undefined) {
    return { models: [], error: outcome.failed };
  }
  if (outcome.status < 200 || outcome.status >= 300) {
    return { models: [], error: `catalog request failed with HTTP ${outcome.status}` };
  }
  try {
    const catalog = JSON.parse(outcome.text) as ForgeCatalogBody;
    if (!Array.isArray(catalog.models)) {
      return { models: [], error: "catalog response had no models" };
    }
    return { models: gatewayCatalogToProviderModels(catalog), error: undefined };
  } catch {
    return { models: [], error: "catalog response was not valid JSON" };
  }
}

// Passive probe: an HTTP GET on the gateway's model catalog using the ambient
// credential from the instance environment. No processes, no ACP.
function fetchForgeCatalog(
  environment: NodeJS.ProcessEnv,
): Effect.Effect<
  { readonly models: ReadonlyArray<ServerProviderModel>; readonly error: string | undefined },
  AuthRequiredError,
  HttpClient.HttpClient
> {
  return Effect.gen(function* () {
    const baseUrl = (environment.FORGE_BASE_URL ?? "http://localhost:5050").replace(/\/$/, "");
    // forge: credentials come from the desktop token broker; FORGE_TOKEN remains
    // the internal bring-up fallback (spec WP3 SS5.5).
    const tokenSource = makeTokenSource({
      brokerEndpoint: environment.FORGE_TOKEN_BROKER,
      staticToken: environment.FORGE_TOKEN,
      staticTenantId: environment.FORGE_TENANT_ID,
    });
    const credentials = yield* Effect.tryPromise({
      try: () => tokenSource.get().catch(() => undefined),
      catch: (cause) =>
        new AuthRequiredError({
          reason: "signed_out",
          message: cause instanceof Error ? cause.message : undefined,
        }),
    });
    if (credentials === undefined) {
      return { models: [], error: "not signed in" };
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credentials.accessToken}`,
      Accept: "application/json",
    };
    const tenantId = credentials.tenantId;
    if (tenantId !== undefined && tenantId.trim().length > 0) {
      headers["X-Tenant-Id"] = tenantId;
    }
    const work = Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
      httpClient.execute(HttpClientRequest.get(`${baseUrl}/agent/models`, { headers })),
    ).pipe(
      Effect.flatMap((response) =>
        collectUint8StreamText({ stream: response.stream, maxBytes: CATALOG_PROBE_MAX_BYTES }).pipe(
          Effect.map((collected) => ({ status: response.status, text: collected.text }) as const),
        ),
      ),
      Effect.timeoutOrElse({
        duration: CATALOG_PROBE_TIMEOUT,
        orElse: () =>
          Effect.succeed({ status: 0, text: "", failed: "catalog request timed out" } as const),
      }),
      Effect.orElseSucceed(
        () => ({ status: 0, text: "", failed: "catalog request failed" }) as const,
      ),
      Effect.catchDefect(() =>
        Effect.succeed({
          status: 0,
          text: "",
          failed: "catalog request failed unexpectedly",
        } as const),
      ),
    );
    return catalogOutcomeToProviderModels(yield* work);
  });
}

// The catalog arrives with the first successful probe; model configOptions
// per session stay authoritative.
export const buildInitialForgeProviderSnapshot = Effect.fn(
  "ForgeProvider.buildInitialForgeProviderSnapshot",
)(function* (settings: ForgeSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return {
    ...buildServerProvider({
      driver: FORGE_PROVIDER,
      presentation: FORGE_PRESENTATION,
      enabled: settings.enabled,
      checkedAt: DateTime.formatIso(now),
      models: [],
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Checking the bundled Forge agent...",
      },
    }),
    supportsTextGeneration: false,
  };
});

export function checkForgeProviderStatus(
  settings: ForgeSettings,
  environment: NodeJS.ProcessEnv,
): Effect.Effect<ServerProviderDraft, never, FileSystem.FileSystem | HttpClient.HttpClient> {
  return Effect.gen(function* () {
    const entry = resolveForgeAdapterEntry();
    const fileSystem = yield* FileSystem.FileSystem;
    const entryExists = yield* fileSystem.exists(entry).pipe(Effect.orElseSucceed(() => false));
    const hasCredential =
      (environment.FORGE_TOKEN_BROKER ?? environment.FORGE_TOKEN ?? "").trim().length > 0;
    const probe =
      entryExists && hasCredential
        ? yield* fetchForgeCatalog(environment).pipe(
            Effect.catchTags({
              AuthRequiredError: () => Effect.succeed({ models: [], error: "not signed in" } as const),
            }),
          )
        : { models: [], error: undefined };
    const message = !entryExists
      ? forgeAdapterMissingMessage(entry)
      : !hasCredential
        ? "Forge is not signed in. Sign in from the Forge login screen; during internal bring-up set FORGE_TOKEN and FORGE_TENANT_ID."
        : probe.error === undefined
          ? undefined
          : `Forge catalog is unavailable: ${probe.error}`;
    const now = yield* DateTime.now;
    return {
      ...buildServerProvider({
        driver: FORGE_PROVIDER,
        presentation: FORGE_PRESENTATION,
        enabled: settings.enabled,
        checkedAt: DateTime.formatIso(now),
        models: probe.models,
        probe: {
          installed: entryExists,
          version: null,
          status: !entryExists || !hasCredential || probe.error !== undefined ? "warning" : "ready",
          auth: { status: hasCredential ? "authenticated" : "unknown" },
          ...(message === undefined ? {} : { message }),
        },
      }),
      supportsTextGeneration: false,
    };
  });
}
