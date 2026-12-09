// JSON-RPC 2.0 over newline-delimited JSON, as ACP requires on stdio.
// One message per line; empty lines are ignored.

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

export const ErrorCodes = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  cancelled: -32800,
  authRequired: -32000,
  resourceNotFound: -32002,
} as const;

export function error(code: number, message: string, data?: unknown): JsonRpcErrorObject {
  return data === undefined ? { code, message } : { code, message, data };
}

/**
 * Incremental ndjson decoder: feed raw chunks, get parsed messages.
 * Invalid JSON lines are reported through onParseError rather than thrown,
 * so one bad line cannot kill the connection (ACP: parse error -32700).
 */
export class NdjsonDecoder {
  private buffer = "";

  constructor(
    private readonly onMessage: (message: JsonRpcMessage) => void,
    private readonly onParseError: (error: JsonRpcErrorObject) => void,
  ) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() === "") continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isMessage(parsed)) {
          this.onMessage(parsed);
        } else {
          this.onParseError(error(ErrorCodes.invalidRequest, "Not a valid JSON-RPC 2.0 message"));
        }
      } catch {
        this.onParseError(error(ErrorCodes.parse, "Line is not valid JSON"));
      }
    }
  }
}

export function encodeMessage(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

function isMessage(value: unknown): value is JsonRpcMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.jsonrpc === "2.0" && typeof candidate.method === "string") ||
    "result" in candidate ||
    "error" in candidate
  );
}
