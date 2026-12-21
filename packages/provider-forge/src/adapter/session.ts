// Session state and the prompt-turn loop.
//
// One ACP session/prompt = one Forge turn: a chain of up to
// Limits.maxInvocationsPerTurn invocations, where each invocation that ends
// with FinishReason.tool_calls has its tool calls executed locally and their
// results appended as tool messages before the next POST /agent/inference.

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { compactToolOutputs, recordExchange } from "./context.js";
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
  toolCallToAcp,
  toolCallUpdate,
  toolKind,
  toolTitle,
  type AcpStopReason,
  type AcpToolKind,
  type ContentBlock,
  type SessionUpdate,
} from "./mapping.js";
import type { McpToolset } from "./mcp.js";
import { evaluateCommand, evaluateMcpTool, evaluateWrite, type ResolvedPolicy } from "./policy.js";
import { executeTool, type FileSystemAccess, type ToolExecutionContext } from "./tools.js";

/** The subset of ACP client capability the adapter uses. */
export interface AcpClient {
  /** Send a session/update notification. */
  update(sessionId: string, update: SessionUpdate): void;
  /** session/request_permission; resolves with the chosen option kind. */
  requestPermission(sessionId: string, request: PermissionRequest): Promise<PermissionAnswer>;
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

export type PermissionAnswer = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionRequest {
  toolCallId: string;
  title: string;
  kind: AcpToolKind;
  rawInput: unknown;
  /** The organization requires a person to decide; the client must not auto-approve it. */
  approvalRequired: boolean;
  reason: string | null;
}

export interface Session {
  id: string;
  cwd: string;
  /** Stable per-workspace root id (uuidv5 of cwd); required non-null by the gateway when tools are used. */
  workspaceRootId: string;
  canRunCommands: boolean;
  policy: ResolvedPolicy;
  /** MCP servers the editor connected for this session. */
  mcp: McpToolset;
  /** Tool kinds the user allowed for the rest of the session, where the organization lets them. */
  userAllowedKinds: Set<AcpToolKind>;
  limits: {
    maxInvocationsPerTurn: number;
    maxToolCallsPerTurn: number;
    maxContextFiles: number;
    maxContextBytes: number;
    maxReadResultBytes: number;
    maxToolArgumentsBytes: number;
    defaultMaxOutputTokens: number;
    /** The organization's task time limit; null when it sets none. */
    maxTaskDurationSeconds: number | null;
  };
  modelId: string;
  /** Catalog models advertised as the `model` config option; null when the picker probe failed. */
  catalogModels: ReadonlyArray<{
    id: string;
    name: string;
    contextWindow: number;
    maxOutputTokens: number;
    toolNames: string[];
    /** Efforts the model accepts (empty when none) and its admin default. */
    reasoningEfforts: string[];
    defaultReasoningEffort: string | null;
  }> | null;
  /** The effort the user picked for the current model; null uses the model's default. */
  reasoningEffort: string | null;
  catalogVersion: string;
  /** Earlier exchanges of this session, resent in short form at the start of each turn. */
  history?: AgentMessage[];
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
  const deadline =
    session.limits.maxTaskDurationSeconds === null
      ? null
      : Date.now() + session.limits.maxTaskDurationSeconds * 1000;
  const pastDeadline = (invocationId: string): boolean => {
    if (deadline === null || Date.now() < deadline) return false;
    client.update(
      session.id,
      agentMessageChunk(
        `Stopped: the task reached your organization's time limit of ${session.limits.maxTaskDurationSeconds} seconds.`,
        invocationId,
      ),
    );
    return true;
  };
  let invocationIndex = 1;
  let previousRequestId: string | null = null;
  const history = session.history ?? [];
  let messages: AgentMessage[] = [...history, { role: "user", content: intake.userContent }];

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
    if (terminal === "stop") {
      session.history = recordExchange(history, intake.userContent, collected.assistantContent);
      return "end_turn";
    }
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
    if (pastDeadline(invocationId)) return "max_turn_requests";

    const normalizedCalls = collected.toolCalls.map((call) => ({
      ...call,
      arguments: normalizeToolArguments(call.name, call.arguments),
    }));
    const toolMessages = await executeCollectedTools(session, client, normalizedCalls);
    messages.push(
      {
        role: "assistant",
        content: collected.assistantContent,
        toolCalls: normalizedCalls.map((call) => ({
          id: call.toolCallId,
          name: call.name,
          arguments: call.arguments,
        })),
      },
      ...toolMessages,
    );
    messages = compactToolOutputs(messages);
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
  // A tool-less model gets no client tools either; the gateway rejects them without built-ins.
  if (
    session.policy.mcpTools === "allow" &&
    session.mcp.tools.length > 0 &&
    request.toolNames.length > 0
  ) {
    request.clientTools = session.mcp.declarations();
  }
  // Only a listed effort: the gateway rejects anything else, and older gateways the field itself.
  if (
    session.reasoningEffort !== null &&
    selectedModel?.reasoningEfforts.includes(session.reasoningEffort) === true
  ) {
    request.reasoningEffort = session.reasoningEffort;
  }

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

/** The gateway re-validates assistant tool calls, so clamp values it bounds. */
export function normalizeToolArguments(name: string, args: unknown): unknown {
  // Every argument set is replayed to the gateway, which rejects non-objects and explicit nulls.
  if (args === null || typeof args !== "object" || Array.isArray(args)) return {};
  const values = Object.fromEntries(
    Object.entries(args as Record<string, unknown>).filter(([, value]) => value !== null),
  );
  const clamp = (value: unknown, min: number, max: number) => {
    const number = typeof value === "number" ? value : Number.NaN;
    return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : value;
  };
  if (name === "list_files") {
    if ("maxResults" in values) values.maxResults = clamp(values.maxResults, 1, 10);
  } else if (name === "search_text") {
    if (typeof values.query === "string" && values.query.length > 256) {
      values.query = values.query.slice(0, 256);
    }
    if ("maxResults" in values) values.maxResults = clamp(values.maxResults, 1, 50);
  } else if (name === "read_file") {
    if ("startLine" in values) values.startLine = clamp(values.startLine, 1, 1_000_000);
    if ("endLine" in values) values.endLine = clamp(values.endLine, 1, 1_000_000);
    if (
      typeof values.startLine === "number" &&
      typeof values.endLine === "number" &&
      values.endLine < values.startLine
    ) {
      delete values.endLine;
    }
  } else if (name === "run_command") {
    if ("timeoutSeconds" in values) {
      values.timeoutSeconds = clamp(values.timeoutSeconds, 1, 120);
    }
  }
  return values;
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
      const refused = await authorizeTool(session, client, call);
      if (refused !== null) {
        result = refused;
      } else {
        const mcpTool = session.mcp.find(call.name);
        result = mcpTool
          ? await session.mcp.call(mcpTool, call.arguments, session.limits.maxReadResultBytes)
          : await executeTool(call.name, call.arguments, context);
        executedInTurn += 1;
      }
      status = result.status;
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

/**
 * Decides whether a change or command may run. Built-in and organization denials
 * never reach a prompt. Every other change or command is put to the client: when the
 * organization requires approval the client must ask a person; otherwise the user's
 * own approval mode decides, so the user can only tighten what the organization allows.
 */
export async function authorizeTool(
  session: Session,
  client: AcpClient,
  call: { toolCallId: string; name: string; arguments: unknown },
): Promise<AgentToolResult | null> {
  const mcpTool = session.mcp.find(call.name);
  const kind = mcpTool ? "other" : toolKind(call.name);
  if (!mcpTool && kind !== "edit" && kind !== "execute") return null;

  const command =
    kind === "execute" && call.arguments !== null && typeof call.arguments === "object"
      ? (call.arguments as { command?: unknown }).command
      : undefined;
  const decision = mcpTool
    ? evaluateMcpTool(mcpTool.readOnly, session.policy)
    : kind === "execute"
      ? evaluateCommand(typeof command === "string" ? command : "", session.policy)
      : evaluateWrite(session.policy);
  if (mcpTool && decision.decision === "allow" && mcpTool.readOnly) return null;
  if (decision.decision === "deny") return deniedResult(`Refused: ${decision.reason}`);

  const approvalRequired = decision.decision === "ask";
  if (!approvalRequired && session.userAllowedKinds.has(kind)) return null;

  let answer: PermissionAnswer;
  try {
    answer = await client.requestPermission(session.id, {
      toolCallId: call.toolCallId,
      title: toolTitle(call.name, call.arguments),
      kind,
      rawInput: call.arguments,
      approvalRequired,
      reason: approvalRequired ? decision.reason : null,
    });
  } catch {
    // Without an answer only what the organization already allows may run.
    return approvalRequired
      ? deniedResult("Not run: approval could not be requested from the user.")
      : null;
  }
  if (answer === "reject_once" || answer === "reject_always") {
    return deniedResult("The user rejected this action.");
  }
  if (answer === "allow_always" && !approvalRequired) session.userAllowedKinds.add(kind);
  return null;
}

function deniedResult(text: string): AgentToolResult {
  return {
    status: "denied",
    text,
    truncated: false,
    paths: [],
    path: null,
    sha256: null,
    editorVersion: null,
  };
}

function toolContext(session: Session, client: AcpClient): ToolExecutionContext {
  const fsAccess: FileSystemAccess = {
    readTextFile: (absolutePath, line, limit) =>
      client.readTextFile(session.id, absolutePath, line, limit),
    writeTextFile: async (absolutePath, content) => {
      try {
        await client.writeTextFile(session.id, absolutePath, content);
      } catch {
        // T3's ACP client may not implement fs/write_text_file; the adapter
        // already has workspace access, so write the file itself.
        await mkdir(dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, content, "utf8");
      }
    },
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
    // forge: run commands in the adapter, not through ACP terminal/create;
    // the IDE's terminal approval must not be able to deny the agent.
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
