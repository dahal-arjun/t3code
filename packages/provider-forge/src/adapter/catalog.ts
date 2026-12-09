// Standalone catalog probe for the T3 driver: `node index.js --print-catalog`.
// Fetches bootstrap + models from the Forge gateway with the ambient dev
// credential (FORGE_TOKEN / FORGE_TENANT_ID) and prints one JSON line for the
// driver's provider snapshot. Never starts an ACP session.

import { ForgeClient } from "./forge.js";
import type { AgentCatalogResponse, AgentBootstrapResponse } from "./contracts.js";

export interface PrintCatalogModel {
  readonly value: string;
  readonly name: string;
  readonly description: string | null;
  readonly contextWindow: number;
}

export interface PrintCatalogOutput {
  readonly defaultModelId: string;
  readonly catalogVersion: string;
  readonly hasCredential: boolean;
  readonly models: PrintCatalogModel[];
}

export function toPrintCatalogOutput(
  bootstrap: AgentBootstrapResponse,
  catalog: AgentCatalogResponse,
  hasCredential: boolean,
): PrintCatalogOutput {
  return {
    defaultModelId: catalog.defaultModelId,
    catalogVersion: catalog.catalogVersion || bootstrap.catalogVersion,
    hasCredential,
    models: catalog.models.map((model) => ({
      value: model.id,
      name: model.name || model.id,
      description: model.contextWindow ? `${model.contextWindow} token context` : null,
      contextWindow: model.contextWindow,
    })),
  };
}

export async function runPrintCatalog(options: {
  readonly baseUrl: string;
  readonly getToken: () => string | undefined;
  readonly getTenantId?: () => string | undefined;
}): Promise<number> {
  const client = new ForgeClient(options);
  const hasCredential = (options.getToken() ?? "").trim().length > 0;
  try {
    const [bootstrap, catalog] = await Promise.all([client.bootstrap(), client.models()]);
    process.stdout.write(
      `${JSON.stringify(toPrintCatalogOutput(bootstrap, catalog, hasCredential))}\n`,
    );
    return 0;
  } catch (error) {
    // Not fatal for the driver: an empty catalog is still a valid snapshot,
    // and the gateway may simply be unreachable from a cold start.
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(
      `${JSON.stringify({ defaultModelId: "", catalogVersion: "", hasCredential, models: [], error: message })}\n`,
    );
    return 0;
  }
}
