import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { httpMcpServers, McpToolset } from "../mcp.js";
import { DefaultPolicy } from "../policy.js";
import { authorizeTool, type AcpClient, type PermissionRequest, type Session } from "../session.js";

// A streamable-HTTP MCP server: SSE answers, a session id, and a paged tools/list.
let server: Server;
let url = "";
const seen: Array<{ method: string; session: string | undefined; auth: string | undefined }> = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method === "DELETE") return void response.writeHead(204).end();
      const message = JSON.parse(body) as { id?: number; method: string; params?: { cursor?: string; name?: string; arguments?: { url?: string } } };
      seen.push({
        method: message.method,
        session: request.headers["mcp-session-id"] as string | undefined,
        auth: request.headers.authorization,
      });
      if (message.id === undefined) return void response.writeHead(202).end();
      const result = (() => {
        switch (message.method) {
          case "initialize":
            return {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "t3" },
            };
          case "tools/list":
            return message.params?.cursor
              ? { tools: [{ name: "preview_click", inputSchema: { type: "object" } }] }
              : {
                  tools: [
                    {
                      name: "preview_open",
                      description: "Open a preview tab.",
                      inputSchema: { type: "object", properties: { url: { type: "string" } } },
                    },
                    {
                      name: "preview_status",
                      inputSchema: { type: "object" },
                      annotations: { readOnlyHint: true },
                    },
                    { name: "bad schema", inputSchema: { type: "string" } },
                  ],
                  nextCursor: "page-2",
                };
          case "tools/call":
            return message.params?.name === "preview_open"
              ? { content: [{ type: "text", text: `opened ${message.params?.arguments?.url}` }] }
              : { content: [{ type: "text", text: "no tab" }], isError: true };
          default:
            return {};
        }
      })();
      response.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-42" });
      response.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n` +
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  url = `http://127.0.0.1:${address.port}/mcp`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("httpMcpServers", () => {
  it("keeps HTTP servers with their headers and skips the rest", () => {
    expect(
      httpMcpServers([
        {
          type: "http",
          name: "t3-code",
          url: "http://x/mcp",
          headers: [{ name: "Authorization", value: "Bearer a" }],
        },
        { name: "local", command: "node", args: [], env: [] },
        null,
      ]),
    ).toEqual([{ name: "t3-code", url: "http://x/mcp", headers: { Authorization: "Bearer a" } }]);
    expect(httpMcpServers(undefined)).toEqual([]);
  });
});

describe("McpToolset", () => {
  it("connects, lists every page, names tools for the gateway and calls them", async () => {
    const logs: string[] = [];
    const toolset = await McpToolset.connect(
      [
        { name: "t3-code", url, headers: { Authorization: "Bearer token" } },
        { name: "down", url: "http://127.0.0.1:1/mcp", headers: {} },
      ],
      (message) => logs.push(message),
    );

    expect(toolset.tools.map((tool) => tool.qualifiedName)).toEqual([
      "mcp__t3-code__preview_open",
      "mcp__t3-code__preview_status",
      "mcp__t3-code__preview_click",
    ]);
    expect(toolset.find("mcp__t3-code__preview_status")?.readOnly).toBe(true);
    expect(toolset.declarations()[0]).toEqual({
      name: "mcp__t3-code__preview_open",
      description: "Open a preview tab.",
      inputSchema: { type: "object", properties: { url: { type: "string" } } },
    });
    expect(logs.some((line) => line.includes("down unavailable"))).toBe(true);
    // The session id from initialize rides on every later request, with the server's headers.
    expect(
      seen
        .filter((entry) => entry.method !== "initialize")
        .every((entry) => entry.session === "sess-42"),
    ).toBe(true);
    expect(seen.every((entry) => entry.auth === "Bearer token")).toBe(true);

    const opened = await toolset.call(
      toolset.find("mcp__t3-code__preview_open")!,
      { url: "http://localhost:5173" },
      1000,
    );
    expect(opened).toMatchObject({ status: "success", text: "opened http://localhost:5173" });
    const failed = await toolset.call(toolset.find("mcp__t3-code__preview_status")!, {}, 1000);
    expect(failed).toMatchObject({ status: "unavailable", text: "no tab" });
    await toolset.close();
  });
});

describe("authorizeTool for MCP tools", () => {
  async function decide(readOnly: boolean, policy = DefaultPolicy) {
    const requests: PermissionRequest[] = [];
    const client: AcpClient = {
      update: () => {},
      requestPermission: async (_sessionId, request) => {
        requests.push(request);
        return "allow_once";
      },
      readTextFile: async () => "",
      writeTextFile: async () => {},
    };
    const toolset = await McpToolset.connect([{ name: "t3-code", url, headers: {} }], () => {});
    const name = readOnly ? "mcp__t3-code__preview_status" : "mcp__t3-code__preview_open";
    const session = {
      id: "s",
      policy,
      mcp: toolset,
      userAllowedKinds: new Set(),
    } as unknown as Session;
    const result = await authorizeTool(session, client, { toolCallId: "c", name, arguments: {} });
    return { result, requests };
  }

  it("runs read-only tools without asking", async () => {
    const { result, requests } = await decide(true);
    expect(result).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it("asks before other tools when the organization asks before commands", async () => {
    const { result, requests } = await decide(false);
    expect(result).toBeNull();
    expect(requests[0]).toMatchObject({ approvalRequired: true, kind: "other" });
  });

  it("refuses every MCP tool when the organization turned them off", async () => {
    const { result, requests } = await decide(true, { ...DefaultPolicy, mcpTools: "deny" });
    expect(result).toMatchObject({ status: "denied" });
    expect(requests).toHaveLength(0);
  });
});
