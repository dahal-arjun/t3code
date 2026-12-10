// Session state and the prompt-turn loop.
//
// One ACP session/prompt = one Forge turn: a chain of up to
// Limits.maxInvocationsPerTurn invocations, where each invocation that ends
// with FinishReason.tool_calls has its tool calls executed locally and their
// results appended as tool messages before the next POST /agent/inference.

import { randomUUID } from "node:crypto";

import type {
  AgentContextEntry,
  AgentInferenceRequest,
  AgentMessage,
  AgentToolResult,
  FinishReason,
  StreamEvent,
  ToolMessage,
  ToolStatus,
} from "./contracts.js";
import { ForgeApiError, type ForgeClient } from "./forge.js";
import {
  agentMessageChunk,
  intakePrompt,
  requiresPermission,
  toolCallToAcp,
  toolCallUpdate,
  toolKind,
  type AcpStopReason,
  type ContentBlock,
  type SessionUpdate,
} from "./mapping.js";
import { executeTool, type FileSystemAccess, type ToolExecutionContext } from "./tools.js";

/** The subset of ACP client capability the adapter uses. */
export interface AcpClient {
  /** Send a session/update notification. */
  update(sessionId: string, update: SessionUpdate): void;
  /** session/request_permission; resolves with the chosen option kind. */
  requestPermission(
    sessionId: string,
    toolCallId: string,
    toolName: string,
  ): Promise<"allow_once" | "allow_always" | "reject_once" | "reject_always">;
  /** fs/read_text_file; rejects when the client did not advertise the capability. */
  readTextFile(
    sessionId: string,
    absolutePath: string,
    line?: number,
    limit?: number,
  ): Promise<string>;
  /** fs/write_text_file; rejects when the client did not advertise the capability. */
  writeTextFile(sessionId: string, absolutePath: string, content: string): Promise<void>;
  /** terminal/create + wait, when the client advertises the terminal capability. */
  runInTerminal?(
    sessionId: string,
    command: string,
    cwd: string,
    timeoutSeconds: number,
  ): Promise<{ exitCode?: number; output: string } | undefined>;
}

export interface Session {
  id: string;
  cwd: string;
  /** Stable per-workspace root id (uuidv5 of cwd); required non-null by the gateway when tools are used. */
  workspaceRootId: string;
  canRunCommands: boolean;
  limits: {
    maxInvocationsPerTurn: number;
    maxToolCallsPerTurn: number;
    maxContextFiles: number;
    maxContextBytes: number;
    maxReadResultBytes: number;
    maxToolArgumentsBytes: number;
    defaultMaxOutputTokens: number;
  };
  modelId: string;
  /** Catalog models advertised as the `model` config option; null when the picker probe failed. */
  catalogModels: ReadonlyArray<{
    id: string;
    name: string;
    contextWindow: number;
    maxOutputTokens: number;
    toolNames: string[];
  }> | null;
  catalogVersion: string;
  /** In-flight request id + abort handle, for session/cancel. */
  active: { requestId: string; abort(): void } | null;
}

export interface TurnDeps {
  forge: ForgeClient;
  client: AcpClient;
}

export async function runTurn(
  session: Session,
  prompt: ContentBlock[],
  deps: TurnDeps,
): Promise<AcpStopReason> {
  const { client } = deps;
  const intake = intakePrompt(
    prompt,
    session.limits.maxContextFiles,
    session.limits.maxContextBytes,
  );

  const turnId = randomUUID();
  let invocationIndex = 1;
  let previousRequestId: string | null = null;
  const messages: AgentMessage[] = [{ role: "user", content: intake.userContent }];

  for (;;) {
    const invocationId = randomUUID();
    const collected = await runInvocation(session, deps, {
      turnId,
      invocationId,
      invocationIndex,
      previousRequestId,
      contextManifest: invocationIndex === 1 ? intake.manifest : [],
      messages,
      onUpdate: (update) => client.update(session.id, update),
    });

    if (collected.cancelled) return "cancelled";

    if (collected.error !== null) {
      client.update(
        session.id,
        agentMessageChunk(
          `Forge gateway error (${collected.error.code}): ${collected.error.message}`,
          invocationId,
        ),
      );
      return "end_turn";
    }

    const terminal = collected.finishReason;
    if (terminal === "stop") return "end_turn";
    if (terminal === "length") return "max_tokens";
    if (terminal !== "tool_calls") return "end_turn"; // unreachable; guarded by runInvocation

    // Tool-call chain: execute, append messages, run the next invocation.
    if (invocationIndex >= session.limits.maxInvocationsPerTurn) {
      client.update(
        session.id,
        agentMessageChunk(
          `Stopped: the turn reached the gateway limit of ${session.limits.maxInvocationsPerTurn} invocations.`,
          invocationId,
        ),
      );
      return "max_turn_requests";
    }

    const toolMessages = await executeCollectedTools(session, client, collected.toolCalls);
    messages.push(
      {
        role: "assistant",
        content: collected.assistantContent,
        toolCalls: collected.toolCalls.map((call) => ({
          id: call.toolCallId,
          name: call.name,
          arguments: call.arguments,
        })),
      },
      ...toolMessages,
    );
    previousRequestId = collected.requestId;
    invocationIndex += 1;
  }
}

interface InvocationResult {
  requestId: string;
  finishReason: "stop" | "length" | "tool_calls";
  toolCalls: { toolCallId: string; name: string; arguments: unknown }[];
  assistantContent: string;
  cancelled: boolean;
  error: { code: string; message: string } | null;
}

async function runInvocation(
  session: Session,
  deps: TurnDeps,
  options: {
    turnId: string;
    invocationId: string;
    invocationIndex: number;
    previousRequestId: string | null;
    contextManifest: AgentContextEntry[];
    messages: AgentMessage[];
    onUpdate: (update: SessionUpdate) => void;
  },
): Promise<InvocationResult> {
  const { forge } = deps;
  const selectedModel = session.catalogModels?.find((model) => model.id === session.modelId);
  const request: AgentInferenceRequest = {
    contractVersion: 1,
    localSessionId: session.id,
    turnId: options.turnId,
    invocationId: options.invocationId,
    invocationIndex: options.invocationIndex,
    previousRequestId: options.previousRequestId,
    modelId: session.modelId,
    catalogVersion: session.catalogVersion,
    workspaceRootId: session.workspaceRootId,
    contextManifest: options.contextManifest,
    messages: options.messages,
    toolNames: selectedModel?.toolNames ?? TOOL_NAMES_FOR_SESSION,
    maxOutputTokens: selectedModel?.maxOutputTokens ?? session.limits.defaultMaxOutputTokens,
  };

  const partialText = new Map<number, string>();
  const toolCallOrder: string[] = [];
  const toolCallBuffer = new Map<
    string,
    { toolCallId: string; name: string; arguments: unknown }
  >();

  const handleEvent = (event: StreamEvent): void => {
    switch (event.type) {
      case "request.accepted":
        if (session.active) session.active.requestId = event.requestId;
        break;
      case "text.delta": {
        const merged = (partialText.get(event.partIndex) ?? "") + event.delta;
        partialText.set(event.partIndex, merged);
        options.onUpdate(agentMessageChunk(event.delta, `${event.requestId}-${event.partIndex}`));
        break;
      }
      case "tool.call.delta": {
        const buffered = toolCallBuffer.get(event.toolCallId);
        if (buffered && event.name) buffered.name = event.name;
        break;
      }
      case "tool.call.complete": {
        if (!toolCallBuffer.has(event.toolCallId)) toolCallOrder.push(event.toolCallId);
        toolCallBuffer.set(event.toolCallId, {
          toolCallId: event.toolCallId,
          name: event.name,
          arguments: event.arguments,
        });
        options.onUpdate({ sessionUpdate: "tool_call", ...toolCallToAcp(event) });
        break;
      }
      case "usage.final":
      case "request.completed":
      case "request.failed":
      case "request.cancelled":
        // Terminal events are handled after the stream ends.
        break;
    }
  };

  const stream = forge.inference(request, handleEvent);
  session.active = { requestId: "", abort: stream.abort };

  let events: StreamEvent[];
  try {
    events = await stream.events;
  } catch (exception) {
    session.active = null;
    if (exception instanceof ForgeApiError && exception.status === 401) {
      throw exception; // propagates as ACP auth_required
    }
    return {
      requestId: "",
      finishReason: "stop",
      toolCalls: [],
      assistantContent: "",
      cancelled: false,
      error: {
        code:
          exception instanceof ForgeApiError
            ? (exception.code ?? `HTTP ${exception.status}`)
            : "Transport.Error",
        message: messageOf(exception),
      },
    };
  }
  session.active = null;

  const completed = events.find(
    (event): event is Extract<StreamEvent, { type: "request.completed" }> =>
      event.type === "request.completed",
  );
  const failed = events.find(
    (event): event is Extract<StreamEvent, { type: "request.failed" }> =>
      event.type === "request.failed",
  );
  const cancelledEvent = events.find((event) => event.type === "request.cancelled");
  const requestId = events[0]?.requestId ?? "";

  if (cancelledEvent) {
    return {
      requestId,
      finishReason: "stop",
      toolCalls: [],
      assistantContent: assistantText(partialText),
      cancelled: true,
      error: null,
    };
  }
  if (failed) {
    return {
      requestId,
      finishReason: "stop",
      toolCalls: [],
      assistantContent: assistantText(partialText),
      cancelled: false,
      error: { code: failed.code, message: forgeErrorMessage(failed.code) },
    };
  }
  if (!completed) {
    return {
      requestId,
      finishReason: "stop",
      toolCalls: [],
      assistantContent: assistantText(partialText),
      cancelled: false,
      error: {
        code: "Agent.Unavailable",
        message: "The inference stream ended without a terminal event.",
      },
    };
  }

  const finishReason: FinishReason = completed.finishReason;
  if (finishReason === "tool_calls" && toolCallBuffer.size === 0) {
    return {
      requestId,
      finishReason: "stop",
      toolCalls: [],
      assistantContent: assistantText(partialText),
      cancelled: false,
      error: {
        code: "Agent.InvalidRequest",
        message: "Model requested tool calls but none were streamed.",
      },
    };
  }

  return {
    requestId,
    finishReason: finishReason === "tool_calls" ? "tool_calls" : finishReason,
    toolCalls: toolCallOrder
      .map((id) => toolCallBuffer.get(id))
      .filter(
        (call): call is { toolCallId: string; name: string; arguments: unknown } =>
          call !== undefined,
      ),
    assistantContent: assistantText(partialText),
    cancelled: false,
    error: null,
  };
}

async function executeCollectedTools(
  session: Session,
  client: AcpClient,
  toolCalls: { toolCallId: string; name: string; arguments: unknown }[],
): Promise<ToolMessage[]> {
  const results: ToolMessage[] = [];
  let executedInTurn = 0;
  const context = toolContext(session, client);

  for (const call of toolCalls) {
    client.update(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: call.toolCallId,
      status: "in_progress",
    });

    let status: ToolStatus;
    let result: AgentToolResult;
    if (executedInTurn >= session.limits.maxToolCallsPerTurn) {
      status = "unavailable";
      result = {
        status,
        text: `Turn tool-call limit of ${session.limits.maxToolCallsPerTurn} reached; not executed.`,
        truncated: false,
        paths: [],
        path: null,
        sha256: null,
        editorVersion: null,
      };
    } else {
      const kind = toolKind(call.name);
      if (requiresPermission(kind)) {
        const decision = await client.requestPermission(session.id, call.toolCallId, call.name);
        if (decision === "reject_once" || decision === "reject_always") {
          result = {
            status: "denied",
            text: "The user rejected this action.",
            truncated: false,
            paths: [],
            path: null,
            sha256: null,
            editorVersion: null,
          };
          client.update(
            session.id,
            toolCallUpdate({ toolCallId: call.toolCallId, status: "failed", rawOutput: result }),
          );
          results.push({ role: "tool", toolCallId: call.toolCallId, result });
          continue;
        }
      }
      result = await executeTool(call.name, call.arguments, context);
      status = result.status;
      executedInTurn += 1;
    }

    client.update(
      session.id,
      toolCallUpdate({
        toolCallId: call.toolCallId,
        status: status === "success" ? "completed" : "failed",
        rawOutput: result,
      }),
    );
    results.push({ role: "tool", toolCallId: call.toolCallId, result });
  }

  return results;
}

function toolContext(session: Session, client: AcpClient): ToolExecutionContext {
  const fsAccess: FileSystemAccess = {
    readTextFile: (absolutePath, line, limit) =>
      client.readTextFile(session.id, absolutePath, line, limit),
    writeTextFile: (absolutePath, content) =>
      client.writeTextFile(session.id, absolutePath, content),
  };
  return {
    cwd: session.cwd,
    fs: fsAccess,
    canRunCommands: session.canRunCommands,
    limits: {
      maxReadResultBytes: session.limits.maxReadResultBytes,
      maxToolArgumentsBytes: session.limits.maxToolArgumentsBytes,
      maxContextFiles: session.limits.maxContextFiles,
    },
    runInTerminal: client.runInTerminal
      ? (command, cwd, timeoutSeconds) =>
          client.runInTerminal!(session.id, command, cwd, timeoutSeconds)
      : undefined,
  };
}

function assistantText(partialText: Map<number, string>): string {
  return [...partialText.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join("");
}

function forgeErrorMessage(code: string): string {
  switch (code) {
    case "Agent.SpendLimitReached":
      return "The spend limit for this period was reached. Top up or wait for the next period.";
    case "Agent.RateLimited":
    case "Agent.ConcurrencyLimitReached":
    case "Agent.RequestLimitReached":
    case "Agent.TokenLimitReached":
      return "Rate limited by the Forge gateway. Try again shortly.";
    case "Agent.CatalogStale":
      return "The model catalog changed. Restart the session to pick up new models.";
    case "Agent.Unavailable":
      return "The Forge gateway is temporarily unavailable.";
    default:
      return `Request failed with ${code}.`;
  }
}

function messageOf(exception: unknown): string {
  return exception instanceof Error ? exception.message : String(exception);
}

/** Gateway-side cancellation: request it, then abort the local stream. */
export async function cancelActiveTurn(session: Session, forge: ForgeClient): Promise<void> {
  const active = session.active;
  if (!active) return;
  if (active.requestId !== "") {
    try {
      await forge.cancelRequest(active.requestId);
    } catch {
      // Accounting settles through reconciliation even if the call fails.
    }
  }
  active.abort();
}

const TOOL_NAMES_FOR_SESSION = [
  "search_text",
  "list_files",
  "read_file",
  "git_status",
  "git_diff",
  "git_changed_files",
  "get_diagnostics",
  "create_file",
  "edit_file",
  "run_command",
];
