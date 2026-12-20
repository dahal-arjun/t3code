import { describe, expect, it } from "vitest";

import {
  finishReasonToStopReason,
  intakePrompt,
  filePathFromUri,
  toolKind,
  toolTitle,
  type ContentBlock,
} from "../mapping.js";

describe("toolKind", () => {
  it("maps Forge tools to ACP kinds", () => {
    expect(toolKind("read_file")).toBe("read");
    expect(toolKind("create_file")).toBe("edit");
    expect(toolKind("edit_file")).toBe("edit");
    expect(toolKind("run_command")).toBe("execute");
    expect(toolKind("search_text")).toBe("search");
    expect(toolKind("git_status")).toBe("read");
    expect(toolKind("mystery")).toBe("other");
  });
});

describe("toolTitle", () => {
  it("names editor MCP tools readably, without the editor's server name", () => {
    expect(toolTitle("mcp__t3-code__preview_open", {})).toBe("Preview open");
    expect(toolTitle("mcp__t3-code__preview_open", { url: "http://localhost:5173" })).toBe(
      "Preview open http://localhost:5173",
    );
    expect(toolTitle("mcp__docs__search_pages", {})).toBe("Search pages (docs)");
  });

  it("builds human titles from the primary argument", () => {
    expect(toolTitle("edit_file", { path: "src/app.ts", oldText: "a", newText: "b" })).toBe(
      "Editing src/app.ts",
    );
    expect(toolTitle("run_command", { command: "npm test" })).toBe("Running `npm test`");
    expect(toolTitle("search_text", { query: "handler" })).toBe('Searching for "handler"');
    expect(toolTitle("git_status", {})).toBe("Checking git status");
    expect(toolTitle("unknown_tool", {})).toBe("unknown_tool");
  });

  it("truncates long arguments", () => {
    const title = toolTitle("read_file", { path: "a".repeat(120) });
    expect(title).toHaveLength(88); // "Reading " + 77 chars + "..."
    expect(title.endsWith("...")).toBe(true);
  });
});

describe("finishReasonToStopReason", () => {
  it("maps terminal reasons", () => {
    expect(finishReasonToStopReason("stop")).toBe("end_turn");
    expect(finishReasonToStopReason("length")).toBe("max_tokens");
    expect(() => finishReasonToStopReason("tool_calls")).toThrow();
  });
});

describe("intakePrompt", () => {
  const maxFiles = 10;
  const maxBytes = 65536;

  it("joins text blocks and passes through resources as manifest entries", () => {
    const blocks: ContentBlock[] = [
      { type: "text", text: "Fix the bug in:" },
      {
        type: "resource",
        resource: { uri: "file:///repo/src/app.ts", text: "export const x = 1;\n" },
      },
    ];
    const intake = intakePrompt(blocks, maxFiles, maxBytes);
    expect(intake.userContent).toBe("Fix the bug in:\n\n[attached file: /repo/src/app.ts]");
    expect(intake.manifest).toEqual([
      {
        path: "/repo/src/app.ts",
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        source: "editor",
        utf8Bytes: 20,
      },
    ]);
  });

  it("enforces the file and byte limits with honest notices", () => {
    const block = (): ContentBlock => ({
      type: "resource",
      resource: { uri: "file:///repo/a.txt", text: "x".repeat(100) },
    });
    const intake = intakePrompt([block(), block(), block()], 2, maxBytes);
    expect(intake.manifest).toHaveLength(2);
    expect(intake.userContent).toContain("[attachment omitted: context file limit of 2 reached]");
  });

  it("degrades non-text, non-resource blocks to placeholders", () => {
    const intake = intakePrompt(
      [{ type: "image", data: "aGk=", mimeType: "image/png" }],
      maxFiles,
      maxBytes,
    );
    expect(intake.manifest).toHaveLength(0);
    expect(intake.userContent).toBe("[unsupported content block: image]");
  });
});

describe("filePathFromUri", () => {
  it("parses file URIs", () => {
    expect(filePathFromUri("file:///repo/src/main.ts")).toBe("/repo/src/main.ts");
    expect(filePathFromUri("file:///C:/repo/main.ts")).toBe("C:/repo/main.ts");
    expect(filePathFromUri("https://example.com/x")).toBeUndefined();
    expect(filePathFromUri(undefined)).toBeUndefined();
  });
});
