// End-to-end turn loop: runTurn against a mock of the Forge gateway's
// HTTP+SSE surface. Verifies invocation chaining (PreviousRequestId), message
// accumulation, tool execution and stop reasons — the heart of the adapter.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { normalizeToolArguments, runTurn, type AcpClient, type Session } from "../session.js";
import { ForgeAcpAgent } from "../agent.js";
import type { JsonRpcMessage } from "../jsonrpc.js";
import { ForgeClient } from "../forge.js";
import type { AgentInferenceRequest, StreamEvent } from "../contracts.js";
import type { SessionUpdate } from "../mapping.js";
import { sha256Hex } from "../tools.js";
import { uuidV5 } from "../ids.js";
import { McpToolset } from "../mcp.js";
import { DefaultPolicy } from "../policy.js";

interface CapturedInvocation {
  body: AgentInferenceRequest;
  idempotencyKey: string;
}

function sse(events: StreamEvent[]): string {
  return events
    .map(
      (event) =>
        `id: ${event.requestId}:${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join(": ping\n\n");
}

function baseEvent(
  requestId: string,
  sequence: number,
): { contractVersion: 1; requestId: string; sequence: number } {
  return { contractVersion: 1, requestId, sequence };
}

const bootstrapResponse = {
  contractVersion: 1,
  billingMode: "simulation",
  accountId: "00000000-0000-0000-0000-000000000001",
  organizationId: "00000000-0000-0000-0000-000000000002",
  sessionId: "00000000-0000-0000-0000-000000000003",
  permissions: ["Agent.Use"],
  canUseAgent: true,
  canRunCommands: true,
  catalogVersion: "mock-catalog-v1",
  toolSchemaVersion: "forge-tools-v3",
  limits: {
    maxRequestBytes: 262144,
    maxMessages: 100,
    defaultMaxOutputTokens: 1024,
    maxToolCallsPerInvocation: 4,
    maxToolCallsPerTurn: 16,
    maxInvocationsPerTurn: 8,
    invocationDeadlineSeconds: 120,
    heartbeatSeconds: 15,
    maxEventBytes: 65536,
    maxToolArgumentsBytes: 32768,
    maxContextFiles: 10,
    maxContextBytes: 65536,
    maxReadResultBytes: 32768,
  },
  memberBudget: {},
  organizationBudget: {},
};

describe("normalizeToolArguments", () => {
  it("clamps values the gateway re-validates", () => {
    expect(normalizeToolArguments("list_files", { glob: "**/*", maxResults: 100 })).toEqual({
      glob: "**/*",
      maxResults: 10,
    });
    expect(
      normalizeToolArguments("search_text", { query: "x".repeat(300), maxResults: 99 }),
    ).toEqual({ query: "x".repeat(256), maxResults: 50 });
    expect(
      normalizeToolArguments("run_command", { command: "npm test", timeoutSeconds: 999 }),
    ).toEqual({ command: "npm test", timeoutSeconds: 120 });
    expect(
      normalizeToolArguments("read_file", { path: "a.ts", startLine: null, endLine: null }),
    ).toEqual({ path: "a.ts" });
    expect(
      normalizeToolArguments("read_file", { path: "a.ts", startLine: 9, endLine: 3 }),
    ).toEqual({ path: "a.ts", startLine: 9 });
    expect(normalizeToolArguments("git_status", "not json")).toEqual({});
  });
});

describe("runTurn against a mock Forge gateway", () => {
  let server: Server;
  let baseUrl: string;
  let invocations: CapturedInvocation[];
  let workspace: string;

  beforeAll(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "forge-turn-"));
    await writeFile(path.join(workspace, "note.txt"), "forge acp adapter\n", "utf8");

    invocations = [];
    server = createServer((request, response) => {
      if (request.url === "/agent/bootstrap") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(bootstrapResponse));
        return;
      }
      if (request.url === "/agent/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            contractVersion: 1,
            catalogVersion: "mock-catalog-v1",
            billingMode: "simulation",
            defaultModelId: "economy",
            models: [
              {
                id: "economy",
                name: "Economy",
                capabilities: { text: true, vision: false, toolNames: ["read_file"] },
                contextWindow: 128000,
                maxOutputTokens: 8192,
                priceVersion: "mock-prices-v1",
                currency: "USD",
                inputRateMicrocents: "1",
                outputRateMicrocents: "2",
              },
              {
                id: "premium",
                name: "Premium",
                capabilities: { text: true, vision: true, toolNames: ["read_file"] },
                contextWindow: 256000,
                maxOutputTokens: 8192,
                priceVersion: "mock-prices-v1",
                currency: "USD",
                inputRateMicrocents: "3",
                outputRateMicrocents: "4",
                reasoningEfforts: ["none", "low", "high"],
                defaultReasoningEffort: "low",
              },
            ],
          }),
        );
        return;
      }
      if (request.url === "/agent/inference" && request.method === "POST") {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const parsed = JSON.parse(body) as AgentInferenceRequest;
          const idempotencyKey = request.headers["idempotency-key"] as string;
          invocations.push({ body: parsed, idempotencyKey });

          const requestId = parsed.invocationId;
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          if (parsed.invocationIndex === 1) {
            response.end(
              sse([
                {
                  ...baseEvent(requestId, 1),
                  type: "request.accepted",
                  modelId: "economy",
                  catalogVersion: "mock-catalog-v1",
                  priceVersion: "mock-prices-v1",
                  toolSchemaVersion: "forge-tools-v3",
                  billingMode: "simulation",
                },
                {
                  ...baseEvent(requestId, 2),
                  type: "text.delta",
                  partIndex: 0,
                  delta: "Let me read the file.",
                },
                {
                  ...baseEvent(requestId, 3),
                  type: "text.delta",
                  partIndex: 0,
                  delta: " Then I will fix it.",
                },
                {
                  ...baseEvent(requestId, 4),
                  type: "tool.call.complete",
                  callIndex: 0,
                  toolCallId: "call-1",
                  name: "read_file",
                  arguments: { path: "note.txt" },
                },
                {
                  ...baseEvent(requestId, 5),
                  type: "request.completed",
                  finishReason: "tool_calls",
                  accountingStatus: "reserved",
                  usageEntryId: "u1",
                  billingMode: "simulation",
                },
              ]),
            );
          } else {
            response.end(
              sse([
                {
                  ...baseEvent(requestId, 1),
                  type: "request.accepted",
                  modelId: "economy",
                  catalogVersion: "mock-catalog-v1",
                  priceVersion: "mock-prices-v1",
                  toolSchemaVersion: "forge-tools-v3",
                  billingMode: "simulation",
                },
                {
                  ...baseEvent(requestId, 2),
                  type: "text.delta",
                  partIndex: 0,
                  delta: "The file says hi.",
                },
                {
                  ...baseEvent(requestId, 3),
                  type: "request.completed",
                  finishReason: "stop",
                  accountingStatus: "finalized",
                  usageEntryId: "u2",
                  billingMode: "simulation",
                },
              ]),
            );
          }
        });
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.close();
    await rm(workspace, { recursive: true, force: true });
  });

  function session(): Session {
    return {
      id: "sess-1",
      cwd: workspace,
      canRunCommands: true,
      policy: { ...DefaultPolicy, writeApproval: "allow", executeApproval: "allow" },
      mcp: McpToolset.empty(),
      userAllowedKinds: new Set(),
      limits: {
        maxInvocationsPerTurn: 8,
        maxToolCallsPerTurn: 16,
        maxContextFiles: 10,
        maxContextBytes: 65536,
        maxReadResultBytes: 32768,
        maxToolArgumentsBytes: 32768,
        defaultMaxOutputTokens: 1024,
        maxTaskDurationSeconds: null,
      },
      modelId: "economy",
      catalogModels: null,
      reasoningEffort: null,
      catalogVersion: "mock-catalog-v1",
      workspaceRootId: uuidV5(workspace),
      active: null,
    };
  }

  function client(updates: SessionUpdate[], permissions: "allow" | "reject" = "allow"): AcpClient {
    return {
      update: (_sessionId, update) => updates.push(update),
      requestPermission: async () => (permissions === "allow" ? "allow_once" : "reject_once"),
      readTextFile: async (_sessionId, absolutePath) => readFile(absolutePath, "utf8"),
      writeTextFile: async (_sessionId, absolutePath, content) =>
        writeFile(absolutePath, content, "utf8"),
    };
  }

  it("chains invocations, executes tools and ends the turn", async () => {
    const forge = new ForgeClient({ baseUrl, getToken: () => "test-token" });
    const updates: SessionUpdate[] = [];

    const stopReason = await runTurn(session(), [{ type: "text", text: "Fix the note." }], {
      forge,
      client: client(updates),
    });

    expect(stopReason).toBe("end_turn");
    expect(invocations).toHaveLength(2);

    const [first, second] = invocations.map((captured) => captured.body);
    expect(first.invocationIndex).toBe(1);
    expect(first.previousRequestId).toBeNull();
    expect(first.turnId).toBe(second.turnId);
    expect(second.invocationIndex).toBe(2);
    expect(second.previousRequestId).toBe(first.invocationId);
    // The gateway requires a non-null workspaceRootId when tools are requested.
    expect(first.workspaceRootId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(second.workspaceRootId).toBe(first.workspaceRootId);

    // The second invocation carries the assistant message with the tool call
    // and the tool result from the locally executed read_file.
    const roles = second.messages.map((message) => message.role);
    expect(roles).toEqual(["user", "assistant", "tool"]);
    const toolMessage = second.messages[2];
    expect(toolMessage).toMatchObject({
      role: "tool",
      toolCallId: "call-1",
      result: {
        status: "success",
        path: "note.txt",
        sha256: sha256Hex("forge acp adapter\n"),
      },
    });
    expect(toolMessage.role === "tool" && toolMessage.result.text).toContain("forge acp adapter");

    // The user saw streamed text and tool progress.
    const chunkText = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => (update.content as { text: string }).text)
      .join("");
    expect(chunkText).toContain("Let me read the file. Then I will fix it.");
    expect(
      updates.some(
        (update) => update.sessionUpdate === "tool_call" && update.toolCallId === "call-1",
      ),
    ).toBe(true);
    expect(
      updates.some(
        (update) =>
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === "call-1" &&
          update.status === "completed",
      ),
    ).toBe(true);

    // Every invocation got its own idempotency key.
    expect(invocations[0].idempotencyKey).not.toBe(invocations[1].idempotencyKey);
  });

  it("uses the selected model's live max output and tool list", async () => {
    invocations.length = 0;
    const forge = new ForgeClient({ baseUrl, getToken: () => "test-token" });
    const selected = {
      ...session(),
      catalogModels: [
        {
          id: "economy",
          name: "Economy",
          contextWindow: 16384,
          maxOutputTokens: 16384,
          toolNames: ["read_file"],
          reasoningEfforts: [],
          defaultReasoningEffort: null,
        },
      ],
    };
    await runTurn(selected, [{ type: "text", text: "Read note.txt." }], {
      forge,
      client: client([]),
    });

    expect(invocations[0]?.body.maxOutputTokens).toBe(16384);
    expect(invocations[0]?.body.toolNames).toEqual(["read_file"]);
  });

  it("sends the picked reasoning effort only when the selected model lists it", async () => {
    invocations.length = 0;
    const forge = new ForgeClient({ baseUrl, getToken: () => "test-token" });
    const model = {
      id: "economy",
      name: "Economy",
      contextWindow: 16384,
      maxOutputTokens: 16384,
      toolNames: ["read_file"],
      reasoningEfforts: ["none", "low", "high"],
      defaultReasoningEffort: "low",
    };
    const deps = { forge, client: client([]) };
    const prompt = [{ type: "text" as const, text: "Hi." }];

    // Every invocation of a turn (the mock answers with a tool call first) carries it.
    const effortsSent = async (reasoningEffort: string | null) => {
      invocations.length = 0;
      await runTurn({ ...session(), catalogModels: [model], reasoningEffort }, prompt, deps);
      expect(invocations.length).toBeGreaterThan(0);
      return [...new Set(invocations.map((invocation) => invocation.body.reasoningEffort))];
    };

    expect(await effortsSent("high")).toEqual(["high"]);
    expect(await effortsSent(null)).toEqual([undefined]);
    expect(invocations.every((invocation) => !("reasoningEffort" in invocation.body))).toBe(true);
    expect(await effortsSent("medium")).toEqual([undefined]);
  });

  it("maps a length finish reason to max_tokens", async () => {
    const forge = new ForgeClient({
      baseUrl,
      getToken: () => "test-token",
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (String(input).endsWith("/agent/inference")) {
          const body = await response.text();
          const rewritten = body.replace('"finishReason":"stop"', '"finishReason":"length"');
          return new Response(rewritten, {
            status: response.status,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return response;
      }) as typeof fetch,
    });
    const updates: SessionUpdate[] = [];
    const stopReason = await runTurn(session(), [{ type: "text", text: "Write a lot." }], {
      forge,
      client: client(updates),
    });
    expect(stopReason).toBe("max_tokens");
  });

  it("maps request.cancelled to the cancelled stop reason", async () => {
    const forge = new ForgeClient({
      baseUrl,
      getToken: () => "test-token",
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        if (String(input).endsWith("/agent/inference")) {
          const body = await response.text();
          // The parser trusts the JSON "type" discriminator, so rewriting the
          // first completed event into a cancellation is enough.
          const rewritten = body.replace(
            '"type":"request.completed"',
            '"type":"request.cancelled"',
          );
          return new Response(rewritten, {
            status: response.status,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return response;
      }) as typeof fetch,
    });
    const updates: SessionUpdate[] = [];
    const stopReason = await runTurn(session(), [{ type: "text", text: "Long task." }], {
      forge,
      client: client(updates),
    });
    expect(stopReason).toBe("cancelled");
  });

  describe("session/set_config_option", () => {
    // Regression: the adapter advertises a `model` config option in session/new,
    // and T3 aborts the whole turn when the setter is missing (live failure:
    // -32601 "Method not supported" -> ProviderAdapterTurnStartError).
    function harness(): {
      agent: ForgeAcpAgent;
      request: (
        id: number,
        method: string,
        params: Record<string, unknown>,
      ) => Promise<JsonRpcMessage>;
    } {
      const waiters = new Map<number, (message: JsonRpcMessage) => void>();
      const agent = new ForgeAcpAgent({ baseUrl, getToken: () => "test-token" }, (line) => {
        const message = JSON.parse(line) as JsonRpcMessage;
        if ("id" in message && typeof message.id === "number") {
          waiters.get(message.id)?.(message);
          waiters.delete(message.id);
        }
      });
      return {
        agent,
        request: (id, method, params) =>
          new Promise<JsonRpcMessage>((resolve) => {
            waiters.set(id, resolve);
            agent.handleMessage({ jsonrpc: "2.0", id, method, params });
          }),
      };
    }

    it("offers the selected model's reasoning efforts and keeps the pick per model", async () => {
      const { request } = harness();
      await request(1, "initialize", {});
      const created = (await request(2, "session/new", { cwd: workspace })) as {
        result: { sessionId: string; configOptions: Array<Record<string, unknown>> };
      };
      const sessionId = created.result.sessionId;
      // economy lists no efforts, so no picker.
      expect(created.result.configOptions.map((option) => option.id)).toEqual(["model"]);

      const set = async (id: number, configId: string, value: string) =>
        (await request(id, "session/set_config_option", { sessionId, configId, value })) as {
          result?: { configOptions: Array<Record<string, unknown>> };
          error?: { code: number };
        };

      const premium = await set(3, "model", "premium");
      expect(premium.result?.configOptions[1]).toMatchObject({
        id: "reasoningEffort",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "none", name: "None" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      });

      expect((await set(4, "reasoningEffort", "high")).result?.configOptions[1]).toMatchObject({
        currentValue: "high",
      });
      expect((await set(5, "reasoningEffort", "medium")).error?.code).toBe(-32602);

      // A model without that effort drops the pick; coming back shows the default again.
      expect((await set(6, "model", "economy")).result?.configOptions).toHaveLength(1);
      expect((await set(7, "reasoningEffort", "high")).error?.code).toBe(-32602);
      expect((await set(8, "model", "premium")).result?.configOptions[1]).toMatchObject({
        currentValue: "low",
      });
    });

    it("applies the advertised model option and echoes current values", async () => {
      const { request } = harness();
      await request(1, "initialize", {});

      const created = (await request(2, "session/new", { cwd: workspace })) as {
        result: { sessionId: string; configOptions: Array<Record<string, unknown>> };
      };
      expect(created.result.configOptions).toMatchObject([
        { id: "model", type: "select", currentValue: "economy" },
      ]);

      const applied = (await request(3, "session/set_config_option", {
        sessionId: created.result.sessionId,
        configId: "model",
        value: "premium",
      })) as { result: { configOptions: Array<Record<string, unknown>> } };
      expect(applied.result.configOptions).toMatchObject([
        { id: "model", currentValue: "premium" },
        { id: "reasoningEffort", currentValue: "low" },
      ]);

      const refused = (await request(4, "session/set_config_option", {
        sessionId: created.result.sessionId,
        configId: "model",
        value: "not-a-model",
      })) as { error: { code: number } };
      expect(refused.error.code).toBe(-32602);

      const lost = (await request(5, "session/set_config_option", {
        sessionId: "missing-session",
        configId: "model",
        value: "premium",
      })) as { error: { code: number } };
      expect(lost.error.code).toBe(-32002);
    });
  });
});
