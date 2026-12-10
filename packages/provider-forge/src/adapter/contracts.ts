// Mirror of backend/src/Application/Agent/Contracts (AgentContracts.cs, AgentTools.cs).
// Wire format: System.Text.Json Web defaults → camelCase, enums as strings,
// polymorphic messages discriminated by "role", stream events by "type".

export const ContractVersion = 1;

export const ToolNames = [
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
] as const;

export type ToolName = (typeof ToolNames)[number];

export interface AgentLimits {
  maxRequestBytes: number;
  maxMessages: number;
  defaultMaxOutputTokens: number;
  maxToolCallsPerInvocation: number;
  maxToolCallsPerTurn: number;
  maxInvocationsPerTurn: number;
  maxActiveMemberInvocations: number;
  maxActiveOrganizationInvocations: number;
  invocationDeadlineSeconds: number;
  heartbeatSeconds: number;
  maxEventBytes: number;
  maxToolArgumentsBytes: number;
  maxContextFiles: number;
  maxContextBytes: number;
  maxReadResultBytes: number;
  // Budget/lease fields exist but are not consumed by the adapter.
  [key: string]: number | string;
}

export interface AgentCapabilities {
  text: boolean;
  vision: boolean;
  toolNames: string[];
}

export interface AgentModelResponse {
  id: string;
  name: string;
  capabilities: AgentCapabilities;
  contextWindow: number;
  maxOutputTokens: number;
  priceVersion: string;
  currency: string;
  inputRateMicrocents: string;
  outputRateMicrocents: string;
  /** reasoning_effort values the model accepts; absent when it has no effort control. */
  reasoningEfforts?: string[];
  /** The effort used when a request names none; absent leaves it to the upstream model. */
  defaultReasoningEffort?: string;
}

export interface AgentCatalogResponse {
  contractVersion: number;
  catalogVersion: string;
  billingMode: string;
  defaultModelId: string;
  models: AgentModelResponse[];
}

export interface AgentBudgetResponse {
  period: string;
  billingMode: string;
  currency: string;
  usedRequests: number;
  usedTokens: number;
  costMicrocents: string;
  remainingRequests: number;
  remainingTokens: number;
  remainingCostMicrocents: string;
  [key: string]: unknown;
}

/** The organization's agent policy, every value resolved by the gateway. */
export interface AgentPolicy {
  writeApproval?: "ask" | "allow" | "deny";
  executeApproval?: "ask" | "allow" | "deny";
  allowedModelIds?: string[];
  maxInvocationsPerTask?: number;
  maxToolCallsPerTask?: number;
  maxTaskDurationSeconds?: number;
  approvalTtlSeconds?: number;
  commandDenyPatterns?: string[];
  networkCommands?: "ask" | "deny";
  allowedNetworkHosts?: string[];
  mcpTools?: "allow" | "deny";
}

export interface AgentBootstrapResponse {
  contractVersion: number;
  billingMode: string;
  accountId: string;
  organizationId: string;
  sessionId: string;
  permissions: string[];
  canUseAgent: boolean;
  canRunCommands: boolean;
  catalogVersion: string;
  toolSchemaVersion: string;
  limits: AgentLimits;
  memberBudget: AgentBudgetResponse;
  organizationBudget: AgentBudgetResponse;
  /** Absent on gateways older than the policy endpoint; the adapter then uses the safe default. */
  policy?: AgentPolicy | null;
}

// --- Inference request ---

export type ContextSource = "editor" | "attachment" | "tool";

export interface AgentContextEntry {
  path: string;
  sha256: string;
  source: ContextSource;
  utf8Bytes: number;
  editorVersion?: number | null;
}

export type AgentMessage = UserMessage | AssistantMessage | ToolMessage;

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: string;
  toolCalls: AgentToolCall[];
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  result: AgentToolResult;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export type ToolStatus =
  | "success"
  | "denied"
  | "conflict"
  | "unavailable"
  | "invalid_arguments"
  | "cancelled";

export interface AgentToolDiff {
  added: number;
  removed: number;
}

export interface AgentToolResult {
  status: ToolStatus;
  text: string;
  truncated: boolean;
  paths: string[];
  // The gateway's JSON binding requires these to be present (null when not applicable).
  path: string | null;
  sha256: string | null;
  editorVersion: number | null;
  /** run_command only. */
  exitCode?: number | null;
  /** create_file / edit_file only. */
  diff?: AgentToolDiff | null;
}

export interface AgentInferenceRequest {
  contractVersion: number;
  localSessionId: string;
  turnId: string;
  invocationId: string;
  invocationIndex: number;
  previousRequestId: string | null;
  modelId: string;
  catalogVersion: string;
  workspaceRootId: string | null;
  contextManifest: AgentContextEntry[];
  messages: AgentMessage[];
  toolNames: string[];
  maxOutputTokens: number;
  /** MCP tools the editor connected; sent only when there are some, for older gateways. */
  clientTools?: AgentClientTool[];
  /** One of the model's reasoningEfforts; sent only when the user picked one, for older gateways. */
  reasoningEffort?: string;
}

/** An MCP tool offered to the model; the adapter runs it, the gateway only relays it. */
export interface AgentClientTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// --- Stream events (discriminated by "type") ---

export type StreamEvent =
  | RequestAcceptedEvent
  | TextDeltaEvent
  | ToolDeltaEvent
  | ToolCompleteEvent
  | UsageFinalEvent
  | RequestCompletedEvent
  | RequestFailedEvent
  | RequestCancelledEvent;

interface StreamEventBase {
  contractVersion: number;
  requestId: string;
  sequence: number;
}

export interface RequestAcceptedEvent extends StreamEventBase {
  type: "request.accepted";
  modelId: string;
  catalogVersion: string;
  priceVersion: string;
  toolSchemaVersion: string;
  billingMode: string;
}

export interface TextDeltaEvent extends StreamEventBase {
  type: "text.delta";
  partIndex: number;
  delta: string;
}

export interface ToolDeltaEvent extends StreamEventBase {
  type: "tool.call.delta";
  callIndex: number;
  toolCallId: string;
  name: string | null;
  argumentsText: string;
}

export interface ToolCompleteEvent extends StreamEventBase {
  type: "tool.call.complete";
  callIndex: number;
  toolCallId: string;
  name: string;
  arguments: unknown;
}

export interface UsageFinalEvent extends StreamEventBase {
  type: "usage.final";
  accountingStatus: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    modelId: string;
    costMicrocents: string;
    [key: string]: unknown;
  };
}

export type FinishReason = "stop" | "tool_calls" | "length";

export interface RequestCompletedEvent extends StreamEventBase {
  type: "request.completed";
  finishReason: FinishReason;
  accountingStatus: string;
  usageEntryId: string;
  billingMode: string;
}

export interface RequestFailedEvent extends StreamEventBase {
  type: "request.failed";
  code: string;
  accountingStatus: string;
  usageEntryId: string | null;
  billingMode: string;
}

export interface RequestCancelledEvent extends StreamEventBase {
  type: "request.cancelled";
  accountingStatus: string;
  usageEntryId: string | null;
  billingMode: string;
}

// --- Errors (ProblemDetails-shaped, AgentContract.ErrorStatuses) ---

export const ErrorStatusToHttpStatus: Record<string, number> = {
  "Agent.InvalidRequest": 400,
  "Agent.AuthenticationRequired": 401,
  "Agent.AccessDenied": 403,
  "Agent.RequestNotFound": 404,
  "Agent.ModelUnavailable": 404,
  "Agent.IdempotencyConflict": 409,
  "Agent.RequestAlreadyAccepted": 409,
  "Agent.CatalogStale": 409,
  "Agent.SpendLimitReached": 402,
  "Agent.PayloadTooLarge": 413,
  "Agent.RateLimited": 429,
  "Agent.ConcurrencyLimitReached": 429,
  "Agent.RequestLimitReached": 429,
  "Agent.TokenLimitReached": 429,
  "Agent.Unavailable": 503,
};

export interface ForgeProblem {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  correlationId?: string;
  requestId?: string;
}

/** Parse tool arguments against the schemas in AgentTools.cs (client-side re-check). */
export interface ToolArgumentChecks {
  search_text: { query: string; glob?: string; maxResults?: number };
  list_files: { glob: string; maxResults: number };
  read_file: { path: string; startLine?: number; endLine?: number };
  create_file: { path: string; content: string };
  edit_file: { path: string; expectedSha256: string; oldText: string; newText: string };
  run_command: { command: string; cwd?: string; timeoutSeconds?: number };
  get_diagnostics: Record<string, never>;
  git_status: Record<string, never>;
  git_diff: { path?: string };
  git_changed_files: Record<string, never>;
}

export type ToolArguments<T extends ToolName> = ToolArgumentChecks[T];
