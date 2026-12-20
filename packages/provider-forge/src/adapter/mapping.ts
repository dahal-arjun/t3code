// Pure mapping between the Forge agent contract and ACP session updates.
// No I/O here: everything is testable without a network or a client.

import { createHash } from "node:crypto";

import type { FinishReason, ToolCompleteEvent, TextDeltaEvent } from "./contracts.js";
import type { ToolName } from "./contracts.js";

// --- ACP session/update shapes (subset the adapter emits) ---

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "audio"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType?: string;
      title?: string;
      description?: string;
      size?: number;
    }
  | {
      type: "resource";
      resource: { uri: string; mimeType?: string; text?: string; blob?: string };
    };

export interface SessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export function agentMessageChunk(text: string, messageId: string): SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    messageId,
    content: { type: "text", text },
  };
}

export function textDeltaToUpdate(event: TextDeltaEvent): SessionUpdate {
  return agentMessageChunk(event.delta, `${event.requestId}-${event.partIndex}`);
}

// --- Tool calls ---

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

const ToolKinds: Record<ToolName, AcpToolKind> = {
  read_file: "read",
  list_files: "read",
  git_status: "read",
  git_diff: "read",
  git_changed_files: "read",
  get_diagnostics: "read",
  create_file: "edit",
  edit_file: "edit",
  search_text: "search",
  run_command: "execute",
};

export function toolKind(name: string): AcpToolKind {
  return ToolKinds[name as ToolName] ?? "other";
}

/** Tools the user should approve before the adapter touches anything. */
export function requiresPermission(kind: AcpToolKind): boolean {
  return kind === "edit" || kind === "execute";
}

/** The MCP server T3 itself serves (preview browser and friends). */
const EditorMcpServer = "t3-code";

/** preview_open → "Preview open". */
function humanizeToolName(tool: string): string {
  const words = tool.replace(/[_-]+/g, " ").trim();
  return words.length === 0 ? tool : words[0]!.toUpperCase() + words.slice(1);
}

export function toolTitle(name: string, args: unknown): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const [, server = "", tool = ""] = mcp;
    const action = humanizeToolName(tool);
    const target = firstArgumentValue(args, ["url", "target", "selector"]);
    if (target) return `${action} ${target.slice(0, 80)}`;
    // The editor's own tools (its preview browser) are part of Forge, so they carry no server name.
    return server === EditorMcpServer ? action : `${action} (${server})`;
  }
  const primary = firstArgumentValue(args, ["path", "query", "glob", "command"]);
  const shortened =
    primary !== undefined && primary.length > 80 ? `${primary.slice(0, 77)}...` : primary;
  switch (name) {
    case "read_file":
      return shortened ? `Reading ${shortened}` : "Reading file";
    case "create_file":
      return shortened ? `Creating ${shortened}` : "Creating file";
    case "edit_file":
      return shortened ? `Editing ${shortened}` : "Editing file";
    case "list_files":
      return shortened ? `Listing ${shortened}` : "Listing files";
    case "search_text":
      return shortened ? `Searching for "${shortened}"` : "Searching files";
    case "git_status":
      return "Checking git status";
    case "git_diff":
      return "Showing git diff";
    case "git_changed_files":
      return "Listing changed files";
    case "get_diagnostics":
      return "Getting diagnostics";
    case "run_command":
      return shortened ? `Running \`${shortened}\`` : "Running command";
    default:
      return shortened ? `${name}: ${shortened}` : name;
  }
}

function firstArgumentValue(args: unknown, keys: string[]): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  for (const key of keys) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

export interface ToolCallUpdate {
  toolCallId: string;
  title?: string;
  kind?: AcpToolKind;
  status: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: { type: "content"; content: ContentBlock }[];
}

export function toolCallUpdate(update: ToolCallUpdate): SessionUpdate {
  return { sessionUpdate: "tool_call_update", ...update };
}

export function toolCallToAcp(event: ToolCompleteEvent): ToolCallUpdate {
  return {
    toolCallId: event.toolCallId,
    title: toolTitle(event.name, event.arguments),
    kind: toolKind(event.name),
    status: "pending",
    rawInput: event.arguments,
  };
}

// --- Stop reasons ---

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export function finishReasonToStopReason(finishReason: FinishReason): AcpStopReason {
  switch (finishReason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
      // Not a terminal stop reason for ACP: the adapter executes the tools and
      // continues the turn with another invocation. Callers must not map this.
      throw new Error("tool_calls is not a terminal Forge finish reason");
  }
}

// --- Prompt blocks → context manifest ---

export interface ContextManifestEntry {
  path: string;
  sha256: string;
  source: "editor" | "attachment";
  utf8Bytes: number;
}

export interface PromptIntake {
  userContent: string;
  manifest: ContextManifestEntry[];
}

/**
 * Turn ACP prompt content blocks into the user message text and the Forge
 * context manifest. Inline resource text becomes context entries; everything
 * else degrades to prompt text. Honors maxFiles / maxBytes from AgentLimits.
 */
export function intakePrompt(
  blocks: ContentBlock[],
  maxFiles: number,
  maxBytes: number,
): PromptIntake {
  const manifest: ContextManifestEntry[] = [];
  const textParts: string[] = [];
  let bytesUsed = 0;
  let syntheticIndex = 0;

  for (const block of blocks) {
    if (block.type === "text") {
      textParts.push(block.text);
      continue;
    }
    if (block.type === "resource" && typeof block.resource.text === "string") {
      if (manifest.length >= maxFiles) {
        textParts.push(`[attachment omitted: context file limit of ${maxFiles} reached]`);
        continue;
      }
      const text = block.resource.text;
      const byteLength = Buffer.byteLength(text, "utf8");
      if (bytesUsed + byteLength > maxBytes) {
        textParts.push(`[attachment omitted: context byte limit of ${maxBytes} reached]`);
        continue;
      }
      bytesUsed += byteLength;
      const uriPath = filePathFromUri(block.resource.uri) ?? `prompt-${++syntheticIndex}.txt`;
      manifest.push({
        path: uriPath,
        sha256: sha256Hex(text),
        source: "editor",
        utf8Bytes: byteLength,
      });
      textParts.push(`[attached file: ${uriPath}]`);
      continue;
    }
    textParts.push(`[unsupported content block: ${block.type}]`);
  }

  return { userContent: textParts.join("\n\n"), manifest };
}

export function filePathFromUri(uri: string | undefined): string | undefined {
  if (!uri?.startsWith("file://")) return undefined;
  let path = decodeURIComponent(uri.slice("file://".length));
  // file:///abs/path → /abs/path; strip a leading slash on Windows drive form /C:/...
  if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
  return path;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
