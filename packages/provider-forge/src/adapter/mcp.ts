// MCP servers the editor hands over in session/new, exposed to the model as
// client tools named mcp__<server>__<tool>. The gateway only relays them; the
// adapter lists and calls them over MCP's streamable HTTP transport.

import type { AgentClientTool, AgentToolResult } from "./contracts.js";

export const ClientToolPrefix = "mcp__";
// Gateway bounds (AgentTools.cs); a tool over them is left out rather than failing the request.
const MaxClientTools = 32;
const MaxClientToolNameLength = 64;
// Tool definitions are resent on every invocation; a short description is enough to pick a tool.
const MaxDescriptionLength = 300;
const MaxSchemaBytes = 8192;
const ProtocolVersion = "2025-06-18";
const RequestTimeoutMs = 30_000;
const CallTimeoutMs = 120_000;

export interface McpServerConfig {
  name: string;
  url: string;
  headers: Record<string, string>;
}

export interface McpTool {
  /** The name the model sees: mcp__<server>__<tool>. */
  qualifiedName: string;
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The server marked it read-only, so it runs without asking the user. */
  readOnly: boolean;
}

/** session/new's mcpServers, keeping the HTTP entries; stdio servers are not supported yet. */
export function httpMcpServers(value: unknown): McpServerConfig[] {
  if (!Array.isArray(value)) return [];
  const servers: McpServerConfig[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const server = entry as { type?: unknown; name?: unknown; url?: unknown; headers?: unknown };
    if (
      server.type !== "http" ||
      typeof server.name !== "string" ||
      typeof server.url !== "string"
    ) {
      continue;
    }
    const headers: Record<string, string> = {};
    if (Array.isArray(server.headers)) {
      for (const header of server.headers) {
        const { name, value: headerValue } = (header ?? {}) as { name?: unknown; value?: unknown };
        if (typeof name === "string" && typeof headerValue === "string")
          headers[name] = headerValue;
      }
    }
    servers.push({ name: server.name, url: server.url, headers });
  }
  return servers;
}

type JsonRpcResponse = {
  id?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};

export class McpHttpClient {
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(
    readonly config: McpServerConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async connect(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: ProtocolVersion,
      capabilities: {},
      clientInfo: { name: "forge-acp-adapter", version: "1" },
    });
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, RequestTimeoutMs);
  }

  async listTools(): Promise<
    Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      annotations?: { readOnlyHint?: boolean };
    }>
  > {
    const tools: Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
      annotations?: { readOnlyHint?: boolean };
    }> = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = (await this.request("tools/list", cursor ? { cursor } : {})) as {
        tools?: typeof tools;
        nextCursor?: string;
      };
      tools.push(...(result?.tools ?? []));
      if (!result?.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.request("tools/call", { name, arguments: args ?? {} }, CallTimeoutMs, signal);
  }

  async close(): Promise<void> {
    if (this.sessionId === null) return;
    try {
      await this.fetchImpl(this.config.url, { method: "DELETE", headers: this.headers() });
    } catch {
      // The editor ends its MCP sessions with the thread anyway.
    }
    this.sessionId = null;
  }

  private headers(): Record<string, string> {
    return {
      ...this.config.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": ProtocolVersion,
      ...(this.sessionId === null ? {} : { "mcp-session-id": this.sessionId }),
    };
  }

  private async request(
    method: string,
    params: unknown,
    timeoutMs = RequestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs, signal, id);
    if (response === null) throw new Error(`${this.config.name}: no answer to ${method}`);
    if (response.error) throw new Error(`${this.config.name}: ${response.error.message}`);
    return response.result;
  }

  private async post(
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    id?: number,
  ): Promise<JsonRpcResponse | null> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await this.fetchImpl(this.config.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) this.sessionId = sessionId;
    if (!response.ok) {
      throw new Error(`${this.config.name}: HTTP ${response.status}`);
    }
    if (id === undefined) return null;
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    if (contentType.includes("text/event-stream")) {
      // Each SSE event carries one JSON-RPC message; the server may send notifications first.
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data === "") continue;
        const message = JSON.parse(data) as JsonRpcResponse;
        if (message.id === id) return message;
      }
      return null;
    }
    return text === "" ? null : (JSON.parse(text) as JsonRpcResponse);
  }
}

const sanitize = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");

/** Gateway-safe tools from every server, in server order, capped at the gateway's limits. */
export function qualifyTools(
  server: string,
  listed: Awaited<ReturnType<McpHttpClient["listTools"]>>,
  taken: Set<string>,
): McpTool[] {
  const tools: McpTool[] = [];
  for (const tool of listed) {
    if (typeof tool?.name !== "string" || tool.name === "") continue;
    const schema =
      tool.inputSchema !== null &&
      typeof tool.inputSchema === "object" &&
      !Array.isArray(tool.inputSchema)
        ? (tool.inputSchema as Record<string, unknown>)
        : { type: "object", properties: {} };
    if (schema.type !== undefined && schema.type !== "object") continue;
    if (Buffer.byteLength(JSON.stringify(schema), "utf8") > MaxSchemaBytes) continue;
    let qualified = `${ClientToolPrefix}${sanitize(server)}__${sanitize(tool.name)}`.slice(
      0,
      MaxClientToolNameLength,
    );
    for (let suffix = 2; taken.has(qualified); suffix += 1) {
      qualified = `${qualified.slice(0, MaxClientToolNameLength - 3)}_${suffix}`;
    }
    taken.add(qualified);
    tools.push({
      qualifiedName: qualified,
      server,
      name: tool.name,
      description: (tool.description ?? "")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
        .slice(0, MaxDescriptionLength),
      inputSchema: schema,
      readOnly: tool.annotations?.readOnlyHint === true,
    });
  }
  return tools;
}

/** Connected servers and their tools for one ACP session. */
export class McpToolset {
  private constructor(
    private readonly clients: Map<string, McpHttpClient>,
    readonly tools: McpTool[],
  ) {}

  static empty(): McpToolset {
    return new McpToolset(new Map(), []);
  }

  /** A server that cannot be reached is skipped, so one bad entry never blocks the session. */
  static async connect(
    servers: McpServerConfig[],
    log: (message: string) => void,
    fetchImpl: typeof fetch = fetch,
  ): Promise<McpToolset> {
    const clients = new Map<string, McpHttpClient>();
    const tools: McpTool[] = [];
    const taken = new Set<string>();
    for (const server of servers) {
      const client = new McpHttpClient(server, fetchImpl);
      try {
        await client.connect();
        tools.push(...qualifyTools(server.name, await client.listTools(), taken));
        clients.set(server.name, client);
      } catch (error) {
        log(`MCP server ${server.name} unavailable: ${String(error)}`);
      }
    }
    if (tools.length > MaxClientTools) {
      log(`MCP: offering the first ${MaxClientTools} of ${tools.length} tools`);
    }
    // Sorted so the tool list, and with it the cached request prefix, is identical on every call.
    const kept = tools.slice(0, MaxClientTools);
    return new McpToolset(clients, kept.sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName)));
  }

  find(qualifiedName: string): McpTool | undefined {
    return this.tools.find((tool) => tool.qualifiedName === qualifiedName);
  }

  declarations(): AgentClientTool[] {
    return this.tools.map((tool) => ({
      name: tool.qualifiedName,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }

  async call(tool: McpTool, args: unknown, maxBytes: number): Promise<AgentToolResult> {
    const client = this.clients.get(tool.server);
    if (client === undefined)
      return mcpResult("unavailable", `MCP server ${tool.server} is not connected.`, maxBytes);
    try {
      const result = (await client.callTool(tool.name, args)) as {
        content?: Array<{
          type?: string;
          text?: string;
          uri?: string;
          resource?: { text?: string; uri?: string };
        }>;
        structuredContent?: unknown;
        isError?: boolean;
      };
      const parts = (result?.content ?? []).map((item) => {
        if (item.type === "text") return item.text ?? "";
        if (item.type === "resource")
          return item.resource?.text ?? `[resource ${item.resource?.uri ?? ""}]`;
        if (item.type === "resource_link") return `[resource ${item.uri ?? ""}]`;
        return `[${item.type ?? "content"} omitted]`;
      });
      if (parts.length === 0 && result?.structuredContent !== undefined) {
        parts.push(JSON.stringify(result.structuredContent));
      }
      const text = parts.join("\n") || "(no output)";
      return mcpResult(result?.isError === true ? "unavailable" : "success", text, maxBytes);
    } catch (error) {
      return mcpResult("unavailable", `MCP call failed: ${String(error)}`, maxBytes);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((client) => client.close()));
  }
}

function mcpResult(
  status: AgentToolResult["status"],
  text: string,
  maxBytes: number,
): AgentToolResult {
  const bytes = Buffer.from(text, "utf8");
  const truncated = bytes.length > maxBytes;
  return {
    status,
    text: truncated ? bytes.subarray(0, maxBytes).toString("utf8").replace(/�$/, "") : text,
    truncated,
    paths: [],
    path: null,
    sha256: null,
    editorVersion: null,
  };
}
