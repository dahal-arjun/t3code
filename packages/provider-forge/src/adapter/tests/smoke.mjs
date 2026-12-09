// Stdio smoke test: spawns the compiled adapter exactly like an ACP client
// would, against a mock Forge gateway, and drives initialize → session/new →
// session/prompt (with a tool-call chain). Usage: npm run build && node scripts/smoke.mjs

import { spawn } from "node:child_process";
import {
  mkdtemp,
  readFile as readFileSync,
  rm,
  writeFile,
  writeFile as writeFileSync,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";

const workspace = await mkdtemp(path.join(tmpdir(), "forge-smoke-"));
await writeFile(path.join(workspace, "hello.txt"), "hello from forge\n", "utf8");

const invocations = [];
const server = createServer((request, response) => {
  if (request.url === "/agent/bootstrap") {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        contractVersion: 1,
        billingMode: "simulation",
        accountId: "a",
        organizationId: "o",
        sessionId: "s",
        permissions: [],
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
      }),
    );
    return;
  }
  if (request.url === "/agent/inference" && request.method === "POST") {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body);
      invocations.push(parsed);
      const requestId = parsed.invocationId;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (parsed.invocationIndex === 1) {
        response.end(
          `event: request.accepted\ndata: ${JSON.stringify({ type: "request.accepted", contractVersion: 1, requestId, sequence: 1 })}\n\n` +
            `event: text.delta\ndata: ${JSON.stringify({ type: "text.delta", contractVersion: 1, requestId, sequence: 2, partIndex: 0, delta: "Reading the file." })}\n\n` +
            `event: tool.call.complete\ndata: ${JSON.stringify({ type: "tool.call.complete", contractVersion: 1, requestId, sequence: 3, callIndex: 0, toolCallId: "c1", name: "read_file", arguments: { path: "hello.txt" } })}\n\n` +
            `event: request.completed\ndata: ${JSON.stringify({ type: "request.completed", contractVersion: 1, requestId, sequence: 4, finishReason: "tool_calls", accountingStatus: "reserved", usageEntryId: "u1", billingMode: "simulation" })}\n\n`,
        );
      } else {
        response.end(
          `event: text.delta\ndata: ${JSON.stringify({ type: "text.delta", contractVersion: 1, requestId, sequence: 1, partIndex: 0, delta: "Done." })}\n\n` +
            `event: request.completed\ndata: ${JSON.stringify({ type: "request.completed", contractVersion: 1, requestId, sequence: 2, finishReason: "stop", accountingStatus: "finalized", usageEntryId: "u2", billingMode: "simulation" })}\n\n`,
        );
      }
    });
    return;
  }
  response.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const adapter = spawn(process.execPath, ["dist/index.js"], {
  env: { ...process.env, FORGE_BASE_URL: baseUrl, FORGE_TOKEN: "smoke-token" },
  stdio: ["pipe", "pipe", "inherit"],
});

let nextId = 1;
const pending = new Map();
const notifications = [];
const chunks = [];

adapter.stdout.setEncoding("utf8");
let buffer = "";
adapter.stdout.on("data", (data) => {
  buffer += data;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === "") continue;
    const message = JSON.parse(line);
    if (message.method !== undefined && message.id !== undefined) {
      // The adapter is calling a client-side ACP method (fs/*, permissions).
      answerClientRequest(message);
      continue;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
    } else {
      notifications.push(message);
      const update = message.params?.update;
      if (update?.sessionUpdate === "agent_message_chunk") chunks.push(update.content.text);
    }
  }
});

/** Minimal ACP client-side surface: read/write files on disk. */
async function answerClientRequest(message) {
  let result = {};
  try {
    if (message.method === "fs/read_text_file") {
      result = { content: await readFileSync(message.params.path, "utf8") };
    } else if (message.method === "fs/write_text_file") {
      await writeFileSync(message.params.path, message.params.content, "utf8");
    } else if (message.method === "session/request_permission") {
      result = { optionId: "allow_once" };
    } else {
      adapter.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not implemented" } })}\n`,
      );
      return;
    }
  } catch (error) {
    adapter.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32002, message: String(error) } })}\n`,
    );
    return;
  }
  adapter.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
}

function send(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method}: timed out after 10s`));
    }, 10000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(`${method}: ${JSON.stringify(message.error)}`));
      else resolve(message.result);
    });
    adapter.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

try {
  const init = await send("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
  });
  console.log("initialize →", JSON.stringify(init));

  const created = await send("session/new", { cwd: workspace, mcpServers: [] });
  console.log("session/new →", JSON.stringify(created));

  const turn = await send("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "text", text: "Read hello.txt and summarize it." }],
  });
  console.log("session/prompt →", JSON.stringify(turn));

  const ok =
    init.protocolVersion === 1 &&
    typeof created.sessionId === "string" &&
    turn.stopReason === "end_turn" &&
    invocations.length === 2 &&
    invocations[1].previousRequestId === invocations[0].invocationId &&
    chunks.join("").includes("Reading the file.");

  console.log("tool result seen by gateway:", JSON.stringify(invocations[1].messages.at(-1)));
  console.log(ok ? "SMOKE OK" : "SMOKE FAILED");
  process.exitCode = ok ? 0 : 1;
} catch (error) {
  console.error("SMOKE FAILED:", error.message);
  process.exitCode = 1;
} finally {
  adapter.kill();
  server.close();
  await rm(workspace, { recursive: true, force: true });
}
