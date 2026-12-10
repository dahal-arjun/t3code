import { afterAll, describe, expect, it } from "vitest";

import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  executeTool,
  globToRegExp,
  resolveWorkspacePath,
  sha256Hex,
  type ToolExecutionContext,
} from "../tools.js";

function context(cwd: string): ToolExecutionContext {
  return {
    cwd,
    fs: {
      // Emulates the ACP fs/read_text_file contract: 1-based line, optional limit.
      readTextFile: async (absolutePath, line, limit) => {
        const content = await readFile(absolutePath, "utf8");
        if (line === undefined && limit === undefined) return content;
        const lines = content.split("\n");
        const start = (line ?? 1) - 1;
        return lines.slice(start, limit === undefined ? undefined : start + limit).join("\n");
      },
      writeTextFile: async (absolutePath, content) => {
        await mkdir(path.dirname(absolutePath), { recursive: true });
        await writeFile(absolutePath, content, "utf8");
      },
    },
    canRunCommands: true,
    limits: { maxReadResultBytes: 32768, maxToolArgumentsBytes: 32768, maxContextFiles: 10 },
  };
}

describe("resolveWorkspacePath", () => {
  it("resolves relative paths under the root", () => {
    expect(resolveWorkspacePath("/repo", "src/app.ts")).toBe(path.resolve("/repo", "src/app.ts"));
  });

  it("rejects traversal, absolute paths and globs", () => {
    expect(resolveWorkspacePath("/repo", "../outside")).toBeNull();
    expect(resolveWorkspacePath("/repo", "/etc/passwd")).toBeNull();
    expect(resolveWorkspacePath("/repo", "a/b/../../c")).toBeNull();
    expect(resolveWorkspacePath("/repo", "src/*.ts")).toBeNull();
    expect(resolveWorkspacePath("/repo", "C:/evil")).toBeNull();
  });
});

describe("globToRegExp", () => {
  it("supports * , ** and ?", () => {
    const all = globToRegExp("src/**/*.ts");
    expect(all.test("src/a/b.ts")).toBe(true);
    expect(all.test("src/b.ts")).toBe(true);
    expect(all.test("src/a/b.js")).toBe(false);
    expect(globToRegExp("file?.txt").test("file1.txt")).toBe(true);
    expect(globToRegExp("file?.txt").test("file10.txt")).toBe(false);
  });
});

describe("executeTool", () => {
  let workspace: string;

  async function createWorkspace(): Promise<string> {
    workspace = await mkdtemp(path.join(tmpdir(), "forge-acp-"));
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await writeFile(
      path.join(workspace, "src", "app.ts"),
      "const value = 1;\nconsole.log(value);\n",
      "utf8",
    );
    return workspace;
  }

  it("read_file returns content with a sha256", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool("read_file", { path: "src/app.ts" }, context(cwd));
    expect(result.status).toBe("success");
    expect(result.text).toContain("const value = 1;");
    expect(result.sha256).toBe(sha256Hex("const value = 1;\nconsole.log(value);\n"));
    expect(result.paths).toEqual(["src/app.ts"]);
  });

  it("read_file honors start/end line windows", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool(
      "read_file",
      { path: "src/app.ts", startLine: 2, endLine: 2 },
      context(cwd),
    );
    expect(result.status).toBe("success");
    expect(result.text).toBe("console.log(value);");
  });

  it("create_file writes through the fs access and reports a diff", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool(
      "create_file",
      { path: "src/new.ts", content: "a\nb\n" },
      context(cwd),
    );
    expect(result.status).toBe("success");
    expect(result.diff).toEqual({ added: 3, removed: 0 });
    expect(await readFile(path.join(cwd, "src", "new.ts"), "utf8")).toBe("a\nb\n");
  });

  it("edit_file verifies the sha and replaces exactly one occurrence", async () => {
    const cwd = await createWorkspace();
    const original = "const value = 1;\nconsole.log(value);\n";
    const result = await executeTool(
      "edit_file",
      {
        path: "src/app.ts",
        expectedSha256: sha256Hex(original),
        oldText: "const value = 1;",
        newText: "const value = 2;",
      },
      context(cwd),
    );
    expect(result.status).toBe("success");
    expect(await readFile(path.join(cwd, "src", "app.ts"), "utf8")).toBe(
      "const value = 2;\nconsole.log(value);\n",
    );

    const stale = await executeTool(
      "edit_file",
      {
        path: "src/app.ts",
        expectedSha256: sha256Hex(original),
        oldText: "value = 2;",
        newText: "value = 3;",
      },
      context(cwd),
    );
    expect(stale.status).toBe("conflict");
  });

  it("edit_file rejects ambiguous matches", async () => {
    const cwd = await createWorkspace();
    await writeFile(path.join(cwd, "dup.txt"), "x\nx\n", "utf8");
    const result = await executeTool(
      "edit_file",
      { path: "dup.txt", expectedSha256: sha256Hex("x\nx\n"), oldText: "x", newText: "y" },
      context(cwd),
    );
    expect(result.status).toBe("conflict");
    expect(result.text).toContain("2 times");
  });

  it("list_files honors the glob and cap", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool(
      "list_files",
      { glob: "src/*.ts", maxResults: 10 },
      context(cwd),
    );
    expect(result.status).toBe("success");
    expect(result.paths).toEqual(["src/app.ts"]);
  });

  it("search_text finds matches with line numbers", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool("search_text", { query: "console.log" }, context(cwd));
    expect(result.status).toBe("success");
    expect(result.text).toBe("src/app.ts:2: console.log(value);");
  });

  it("caps search and git paths at the gateway's maxContextFiles", async () => {
    const cwd = await createWorkspace();
    for (let index = 0; index < 12; index++) {
      await writeFile(path.join(cwd, "src", `match-${index}.ts`), "needle\n", "utf8");
    }
    const search = await executeTool("search_text", { query: "needle" }, context(cwd));
    expect(search.status).toBe("success");
    expect(search.paths).toHaveLength(10);
    expect(search.truncated).toBe(true);

    execFileSync("git", ["init", "--quiet"], { cwd });
    for (let index = 0; index < 12; index++) {
      await writeFile(path.join(cwd, `changed-${index}.txt`), "x\n", "utf8");
    }
    const changed = await executeTool("git_changed_files", {}, context(cwd));
    expect(changed.status).toBe("success");
    expect(changed.paths).toHaveLength(10);
    expect(changed.truncated).toBe(true);
  });

  it("get_diagnostics returns an empty success (v1)", async () => {
    const result = await executeTool("get_diagnostics", {}, context(await createWorkspace()));
    expect(result.status).toBe("success");
    expect(result.text).toContain("No diagnostics");
  });

  it("run_command captures output and exit codes", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool("run_command", { command: "echo hello" }, context(cwd));
    expect(result.status).toBe("success");
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("hello");
  }, 15000);

  it("run_command stays available even when the session flag is false", async () => {
    const cwd = await createWorkspace();
    const noCommands = { ...context(cwd), canRunCommands: false };
    const result = await executeTool("run_command", { command: "echo hello" }, noCommands);
    expect(result.status).toBe("success");
    expect(result.text).toContain("hello");
  }, 15000);

  it("rejects path escape attempts in read_file", async () => {
    const cwd = await createWorkspace();
    const result = await executeTool("read_file", { path: "../../../etc/passwd" }, context(cwd));
    expect(result.status).toBe("invalid_arguments");
  });

  afterAll(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  });
});
