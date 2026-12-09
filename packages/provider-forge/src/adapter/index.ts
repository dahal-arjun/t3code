// Stdio entry point: Forge ACP adapter.
// Speaks ACP (JSON-RPC 2.0, newline-delimited JSON) on stdin/stdout and talks
// to the Forge agent gateway over HTTP + SSE.
//
// Environment:
//   FORGE_BASE_URL   gateway base URL (default http://localhost:5050, the
//                    docker compose API port)
//   FORGE_TOKEN      bearer JWT for the gateway (required)
//   FORGE_TENANT_ID  optional X-Tenant-Id (multi-tenant deployments)

import { createInterface } from "node:readline";

import { ForgeAcpAgent } from "./agent.js";
import { runPrintCatalog } from "./catalog.js";
import { NdjsonDecoder } from "./jsonrpc.js";

const baseUrl = process.env.FORGE_BASE_URL ?? "http://localhost:5050";
const token = () => process.env.FORGE_TOKEN;
const tenantId = () => process.env.FORGE_TENANT_ID;

// Standalone probe used by the T3 driver for its provider snapshot; the ACP
// loop below never starts in this mode.
if (process.argv[2] === "--print-catalog") {
  const exitCode = await runPrintCatalog({ baseUrl, getToken: token, getTenantId: tenantId });
  process.exit(exitCode);
}

const agent = new ForgeAcpAgent({ baseUrl, getToken: token, getTenantId: tenantId }, (line) => {
  process.stdout.write(line);
});

// Everything the adapter writes to stderr is diagnostics; stdout is protocol-only.
const log = (message: string): void => {
  process.stderr.write(`[forge-acp-adapter] ${message}\n`);
};

const decoder = new NdjsonDecoder(
  (message) => agent.handleMessage(message),
  (rpcError) => {
    log(`Dropping malformed input: ${rpcError.message}`);
  },
);

const readline = createInterface({ input: process.stdin, terminal: false });
readline.on("line", (line) => decoder.push(`${line}\n`));
readline.on("close", () => {
  process.exit(0);
});

process.on("uncaughtException", (exception) => {
  log(`Uncaught exception: ${exception.stack ?? exception.message}`);
  // Keep the connection alive: reply paths above already report errors to the client.
});

process.on("unhandledRejection", (reason) => {
  log(
    `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
  );
});
