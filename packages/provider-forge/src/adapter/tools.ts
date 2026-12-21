// Executes Forge tool calls on the user's machine.
// File reads/writes go through the ACP client (fs/read_text_file,
// fs/write_text_file) when it offers them, so unsaved editor state is visible
// and T3 Code can track modifications; everything else runs locally.

import { spawn } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import type { AgentToolResult, ToolStatus } from "./contracts.js";
import type { ToolArguments } from "./contracts.js";

/** Filesystem surface the adapter may use. Real paths are absolute; Forge tool paths are relative to the workspace root. */
export interface FileSystemAccess {
  readTextFile(absolutePath: string, line?: number, limit?: number): Promise<string>;
  writeTextFile(absolutePath: string, content: string): Promise<void>;
}

export interface ToolExecutionContext {
  /** Absolute workspace root from session/new; Forge paths resolve under it. */
  cwd: string;
  fs: FileSystemAccess;
  /** From agent/bootstrap; false denies run_command. */
  canRunCommands: boolean;
  limits: {
    maxReadResultBytes: number;
    maxToolArgumentsBytes: number;
    maxContextFiles: number;
  };
  /** ACP terminal/create when the client advertises it; undefined → local spawn. */
  runInTerminal?: (
    command: string,
    cwd: string,
    timeoutSeconds: number,
  ) => Promise<{ exitCode?: number; output: string } | undefined>;
}

// The adapter's own environment carries the Forge token broker and T3's internals.
// A command must not see them: any prompt-injected command could ask the broker for
// the user's access token.
const HiddenEnvironmentKey = /^(FORGE_|T3CODE_|ELECTRON_|VITE_)/i;
// T3's port scanner links a dev server to its thread through this, so the preview can find it.
const SharedEnvironmentKeys = new Set(["T3CODE_THREAD_ID"]);

export function commandEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (SharedEnvironmentKeys.has(key) || !HiddenEnvironmentKey.test(key)) result[key] = value;
  }
  return result;
}

const MaxSearchResults = 50;
const MaxListFilesResults = 10;
const MaxCommandTimeoutSeconds = 120;
const MaxCommandOutputBytes = 32_768;
const MaxSearchFileBytes = 1_048_576;
const SkipDirectories = new Set([".git", "node_modules", "dist", "bin", "obj", ".forge"]);

export function resolveWorkspacePath(cwd: string, relativePath: string): string | null {
  if (
    relativePath.length === 0 ||
    relativePath.length > 1024 ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    relativePath.includes(":") ||
    /(^|\/)\.\.?(\/|$)/.test(relativePath) ||
    /[*?[\]{}]/.test(relativePath)
  ) {
    return null;
  }
  return path.resolve(cwd, relativePath);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function truncate(text: string, limitBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limitBytes) return { text, truncated: false };
  // The gateway rejects results over the limit, so the marker must fit inside it, and a cut
  // mid-character would decode to a 3-byte replacement character.
  const marker = "\n[truncated]";
  let end = Math.max(0, limitBytes - Buffer.byteLength(marker));
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: `${bytes.subarray(0, end).toString("utf8")}${marker}`, truncated: true };
}

// --- Individual tools ---

export async function executeTool(
  name: string,
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  if (
    Buffer.byteLength(JSON.stringify(args ?? {}), "utf8") > context.limits.maxToolArgumentsBytes
  ) {
    return failure("invalid_arguments", "Tool arguments exceed the size limit");
  }
  switch (name) {
    case "read_file":
      return readFileTool(args, context);
    case "create_file":
      return createFileTool(args, context);
    case "edit_file":
      return editFileTool(args, context);
    case "list_files":
      return listFilesTool(args, context);
    case "search_text":
      return searchTextTool(args, context);
    case "git_status":
      return gitTool(["status", "--porcelain"], context);
    case "git_diff":
      return gitDiffTool(args, context);
    case "git_changed_files":
      return gitChangedFilesTool(context);
    case "get_diagnostics":
      return {
        status: "success",
        text: "No diagnostics available.",
        truncated: false,
        paths: [],
        path: null,
        sha256: null,
        editorVersion: null,
      };
    case "run_command":
      return runCommandTool(args, context);
    default:
      return failure("invalid_arguments", `Unknown tool: ${name}`);
  }
}

function failure(status: ToolStatus, text: string): AgentToolResult {
  return {
    status,
    text,
    truncated: false,
    paths: [],
    path: null,
    sha256: null,
    editorVersion: null,
  };
}

async function readFileTool(
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"read_file"> | null;
  if (!isValidPath(parsed?.path))
    return failure("invalid_arguments", "read_file requires a valid relative path");
  const absolute = resolveWorkspacePath(context.cwd, parsed.path);
  if (!absolute) return failure("invalid_arguments", `Invalid path: ${parsed.path}`);

  try {
    const line = parsed.startLine;
    const limit =
      parsed.startLine !== undefined && parsed.endLine !== undefined
        ? parsed.endLine - parsed.startLine + 1
        : undefined;
    const content = await context.fs.readTextFile(absolute, line, limit);
    const bounded = truncate(content, context.limits.maxReadResultBytes);
    return {
      status: "success",
      text: bounded.text,
      truncated: bounded.truncated,
      paths: [parsed.path],
      path: parsed.path,
      sha256: sha256Hex(content),
      editorVersion: null,
    };
  } catch (exception) {
    return failure("unavailable", `Could not read ${parsed.path}: ${messageOf(exception)}`);
  }
}

async function createFileTool(
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"create_file"> | null;
  if (!isValidPath(parsed?.path) || typeof parsed?.content !== "string") {
    return failure("invalid_arguments", "create_file requires path and content");
  }
  const absolute = resolveWorkspacePath(context.cwd, parsed.path);
  if (!absolute) return failure("invalid_arguments", `Invalid path: ${parsed.path}`);
  try {
    await context.fs.writeTextFile(absolute, parsed.content);
    const lines = parsed.content.split("\n");
    return {
      status: "success",
      text: `Created ${parsed.path} (${lines.length} lines).`,
      truncated: false,
      paths: [parsed.path],
      path: parsed.path,
      sha256: sha256Hex(parsed.content),
      editorVersion: null,
      diff: { added: lines.length, removed: 0 },
    };
  } catch (exception) {
    return failure("unavailable", `Could not write ${parsed.path}: ${messageOf(exception)}`);
  }
}

async function editFileTool(
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"edit_file"> | null;
  if (
    !isValidPath(parsed?.path) ||
    typeof parsed?.expectedSha256 !== "string" ||
    typeof parsed?.oldText !== "string" ||
    typeof parsed?.newText !== "string"
  ) {
    return failure(
      "invalid_arguments",
      "edit_file requires path, expectedSha256, oldText and newText",
    );
  }
  const absolute = resolveWorkspacePath(context.cwd, parsed.path);
  if (!absolute) return failure("invalid_arguments", `Invalid path: ${parsed.path}`);

  let current: string;
  try {
    current = await context.fs.readTextFile(absolute);
  } catch (exception) {
    return failure("unavailable", `Could not read ${parsed.path}: ${messageOf(exception)}`);
  }

  const actualSha = sha256Hex(current);
  if (actualSha !== parsed.expectedSha256) {
    return failure(
      "conflict",
      `File changed since the model read it (expected sha ${parsed.expectedSha256.slice(0, 12)}…, actual ${actualSha.slice(0, 12)}…). Re-read the file and retry.`,
    );
  }

  const occurrences = current.split(parsed.oldText).length - 1;
  if (occurrences !== 1) {
    return failure(
      "conflict",
      `oldText matches ${occurrences} times; exactly one match is required.`,
    );
  }

  const updated = current.replace(parsed.oldText, parsed.newText);
  try {
    await context.fs.writeTextFile(absolute, updated);
  } catch (exception) {
    return failure("unavailable", `Could not write ${parsed.path}: ${messageOf(exception)}`);
  }

  const removed = countLines(parsed.oldText);
  const added = countLines(parsed.newText);
  return {
    status: "success",
    text: `Edited ${parsed.path}.`,
    truncated: false,
    paths: [parsed.path],
    path: parsed.path,
    sha256: sha256Hex(updated),
    editorVersion: null,
    diff: { added, removed },
  };
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

async function listFilesTool(
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"list_files"> | null;
  if (typeof parsed?.glob !== "string" || typeof parsed?.maxResults !== "number") {
    return failure("invalid_arguments", "list_files requires glob and maxResults");
  }
  const maxResults = Math.min(Math.max(1, Math.floor(parsed.maxResults)), MaxListFilesResults);
  const matcher = globToRegExp(parsed.glob);

  // Prefer git's index (respects .gitignore); fall back to a bounded walk for
  // workspaces that are not git repositories.
  let candidates: string[];
  try {
    const listing = await gitCapture(context.cwd, ["ls-files", "-co", "--exclude-standard"]);
    candidates = listing.split("\n").filter((entry) => entry !== "");
  } catch {
    candidates = await walkFiles(context.cwd, 0);
  }
  const matches = candidates.filter((entry) => matcher.test(entry)).slice(0, maxResults);
  return {
    status: "success",
    text: matches.length === 0 ? "No files matched." : matches.join("\n"),
    truncated: false,
    paths: matches,
    path: null,
    sha256: null,
    editorVersion: null,
  };
}

const MaxWalkEntries = 5000;

async function walkFiles(directory: string, depth: number): Promise<string[]> {
  if (depth > 12) return [];
  let entries: string[];
  try {
    entries = await readdirSorted(directory);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (files.length >= MaxWalkEntries) return files;
    if (SkipDirectories.has(entry) || (entry.startsWith(".") && depth === 0)) continue;
    const absolute = path.join(directory, entry);
    try {
      const statResult = await stat(absolute);
      if (statResult.isDirectory()) {
        const nested = await walkFiles(absolute, depth + 1);
        files.push(...nested.map((file) => `${entry}/${file}`));
      } else {
        files.push(entry);
      }
    } catch {
      // unreadable entry
    }
  }
  return files;
}

async function searchTextTool(
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"search_text"> | null;
  if (typeof parsed?.query !== "string" || parsed.query === "") {
    return failure("invalid_arguments", "search_text requires a query");
  }
  const maxResults = Math.min(parsed.maxResults ?? MaxSearchResults, MaxSearchResults);
  const matcher = parsed.glob ? globToRegExp(parsed.glob) : null;
  const results: string[] = [];
  const needle = parsed.query;

  const walk = async (directory: string, depth: number): Promise<void> => {
    if (results.length >= maxResults || depth > 12) return;
    let entries;
    try {
      entries = await readdirSorted(directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxResults) return;
      const absolute = path.join(directory, entry);
      const relative = path.relative(context.cwd, absolute).split(path.sep).join("/");
      if (SkipDirectories.has(entry) || entry.startsWith(".")) continue;
      let statResult;
      try {
        statResult = await stat(absolute);
      } catch {
        continue;
      }
      if (statResult.isDirectory()) {
        await walk(absolute, depth + 1);
        continue;
      }
      if (statResult.size > MaxSearchFileBytes) continue;
      if (matcher && !matcher.test(relative)) continue;
      try {
        const content = await readFile(absolute, "utf8");
        const lines = content.split("\n");
        for (let index = 0; index < lines.length; index++) {
          if (lines[index].includes(needle)) {
            results.push(`${relative}:${index + 1}: ${lines[index].trim().slice(0, 200)}`);
            if (results.length >= maxResults) return;
          }
        }
      } catch {
        // binary or unreadable file
      }
    }
  };

  try {
    await walk(context.cwd, 0);
  } catch (exception) {
    return failure("unavailable", `Search failed: ${messageOf(exception)}`);
  }
  const boundedPaths = capPaths(
    results.map((line) => line.split(":")[0]),
    context.limits.maxContextFiles,
  );
  return {
    status: "success",
    text: results.length === 0 ? "No matches." : results.join("\n"),
    truncated: boundedPaths.truncated,
    paths: boundedPaths.paths,
    path: null,
    sha256: null,
    editorVersion: null,
  };
}

async function gitDiffTool(args: unknown, context: ToolExecutionContext): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"git_diff"> | null;
  const extra = parsed?.path ? ["--", parsed.path] : [];
  return gitTool(["diff", ...extra], context);
}

async function gitChangedFilesTool(context: ToolExecutionContext): Promise<AgentToolResult> {
  const result = await gitTool(["status", "--porcelain"], context);
  if (result.status !== "success") return result;
  const paths = result.text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => line.slice(3).trim());
  const boundedPaths = capPaths(paths, context.limits.maxContextFiles);
  return {
    ...result,
    text: paths.join("\n") || "No changes.",
    truncated: result.truncated || boundedPaths.truncated,
    paths: boundedPaths.paths,
  };
}

// The gateway rejects a tool result whose path count exceeds MaxContextFiles.
function capPaths(
  paths: readonly string[],
  maxContextFiles: number,
): { paths: string[]; truncated: boolean } {
  const unique = [...new Set(paths)];
  const limit = Math.max(0, Math.floor(maxContextFiles));
  return { paths: unique.slice(0, limit), truncated: unique.length > limit };
}

async function gitTool(gitArgs: string[], context: ToolExecutionContext): Promise<AgentToolResult> {
  try {
    const output = await gitCapture(context.cwd, gitArgs);
    const bounded = truncate(
      output === "" ? "(no output)" : output,
      context.limits.maxReadResultBytes,
    );
    return {
      status: "success",
      text: bounded.text,
      truncated: bounded.truncated,
      paths: [],
      path: null,
      sha256: null,
      editorVersion: null,
    };
  } catch (exception) {
    return failure("unavailable", `git failed: ${messageOf(exception)}`);
  }
}

async function runCommandTool(
  args: unknown,
  context: ToolExecutionContext,
): Promise<AgentToolResult> {
  const parsed = args as ToolArguments<"run_command"> | null;
  if (typeof parsed?.command !== "string" || parsed.command === "") {
    return failure("invalid_arguments", "run_command requires a command");
  }
  if (parsed.cwd !== undefined && resolveWorkspacePath(context.cwd, parsed.cwd) === null) {
    return failure("invalid_arguments", `Invalid cwd: ${parsed.cwd}`);
  }
  const timeoutSeconds = Math.min(parsed.timeoutSeconds ?? 30, MaxCommandTimeoutSeconds);
  const workdir = parsed.cwd ? resolveWorkspacePath(context.cwd, parsed.cwd)! : context.cwd;

  // Prefer the client's terminal (visible to the user, TUI-friendly); fall
  // back to a local spawn when it is not advertised or fails.
  if (context.runInTerminal) {
    try {
      const terminal = await context.runInTerminal(parsed.command, workdir, timeoutSeconds);
      if (terminal !== undefined) {
        const bounded = truncate(terminal.output, context.limits.maxReadResultBytes);
        return {
          status: "success",
          text: bounded.text || "(no output)",
          truncated: bounded.truncated,
          paths: [],
          path: null,
          sha256: null,
          editorVersion: null,
          exitCode: terminal.exitCode ?? 0,
        };
      }
    } catch {
      // fall through to local spawn
    }
  }

  const shell = process.platform === "win32" ? "cmd" : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/c", parsed.command] : ["-c", parsed.command];
  return new Promise<AgentToolResult>((resolve) => {
    // Own process group, so a timeout ends the whole tree, not just the shell.
    const child = spawn(shell, shellArgs, {
      cwd: workdir,
      env: commandEnvironment(process.env),
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let output = "";
    let truncated = false;
    const capture = (chunk: Buffer | string): void => {
      if (Buffer.byteLength(output, "utf8") >= MaxCommandOutputBytes) {
        truncated = true;
        return;
      }
      output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (Buffer.byteLength(output, "utf8") > MaxCommandOutputBytes) {
        output = output.slice(0, MaxCommandOutputBytes);
        truncated = true;
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);

    const timer = setTimeout(() => killTree(child), timeoutSeconds * 1000);
    child.on("error", (exception) => {
      clearTimeout(timer);
      resolve(failure("unavailable", `Could not start command: ${messageOf(exception)}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const bounded = truncate(output, context.limits.maxReadResultBytes);
      resolve({
        status: "success",
        text: bounded.text || "(no output)",
        truncated: truncated || bounded.truncated,
        paths: [],
        path: null,
        sha256: null,
        editorVersion: null,
        exitCode: code ?? -1,
      });
    });
  });
}

// --- Helpers ---

function killTree(child: ReturnType<typeof spawn>): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The group is already gone; fall through to the direct kill.
    }
  }
  child.kill("SIGKILL");
}

function isValidPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function messageOf(exception: unknown): string {
  return exception instanceof Error ? exception.message : String(exception);
}

async function gitCapture(cwd: string, args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: commandEnvironment(process.env),
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `git exited with ${code}`));
    });
  });
}

async function readdirSorted(directory: string): Promise<string[]> {
  const entries = await readdir(directory);
  return entries.sort();
}

/** Tiny glob matcher: supports `**`, `*`, `?` and literal path parts. */
export function globToRegExp(glob: string): RegExp {
  let pattern = "";
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index];
    if (character === "*") {
      if (glob[index + 1] === "*") {
        // `**/` matches zero or more directories; bare `**` matches everything.
        if (glob[index + 2] === "/") {
          pattern += "(?:.*/)?";
          index += 2;
        } else {
          pattern += ".*";
          index++;
        }
      } else {
        pattern += "[^/]*";
      }
    } else if (character === "?") {
      pattern += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(character)) {
      pattern += `\\${character}`;
    } else {
      pattern += character;
    }
  }
  return new RegExp(`^${pattern}$`);
}
