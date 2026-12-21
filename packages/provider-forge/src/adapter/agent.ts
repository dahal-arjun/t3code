// ACP agent-side dispatch: initialize, session lifecycle, prompt turns.
// Also owns the client-side half (fs/*, session/request_permission, terminal/*)
// that session.ts and tools.ts call into.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  ErrorCodes,
  encodeMessage,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from "./jsonrpc.js";
import { makeTokenSource, type TokenSource } from "./auth.js";
import type { AgentBootstrapResponse, AgentCatalogResponse } from "./contracts.js";
import { ForgeApiError, ForgeClient } from "./forge.js";
import { uuidV5 } from "./ids.js";
import { httpMcpServers, McpToolset } from "./mcp.js";
import { resolvePolicy } from "./policy.js";
import type { ContentBlock } from "./mapping.js";
import { cancelActiveTurn, runTurn, type AcpClient, type Session } from "./session.js";
import {
  PROVIDER_DEFAULT_EFFORT,
  REASONING_EFFORT_OPTION_ID,
  reasoningEffortChoices,
  reasoningEffortLabel,
} from "../shared/reasoningEffort.js";

export interface AgentConfig {
  baseUrl: string;
  /** Broker-first credential source (spec WP3 SS5.5); statics below are the dev fallback. */
  tokenSource?: TokenSource;
  getToken?: () => string | undefined;
  getTenantId?: () => string | undefined;
}

interface PendingClientRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

type Json = Record<string, unknown>;

export class ForgeAcpAgent {
  private nextClientRequestId = 1;
  private readonly pendingClientRequests = new Map<JsonRpcId, PendingClientRequest>();
  private readonly sessions = new Map<string, Session>();
  private readonly tokenSource: TokenSource;
  private initialized = false;
  private clientCapabilities: Json = {};

  constructor(
    private readonly config: AgentConfig,
    private readonly write: (line: string) => void,
  ) {
    this.tokenSource =
      config.tokenSource ??
      makeTokenSource({
        staticToken: config.getToken?.(),
        staticTenantId: config.getTenantId?.(),
      });
  }

  private get forge(): ForgeClient {
    return new ForgeClient({
      baseUrl: this.config.baseUrl,
      getToken: () =>
        this.tokenSource.get().then(
          (credentials) => credentials.accessToken,
          () => undefined,
        ),
      getTenantId: () =>
        this.tokenSource.get().then(
          (credentials) => credentials.tenantId,
          () => undefined,
        ),
      invalidateToken: async (staleAccessToken) => {
        try {
          await this.tokenSource.invalidate(staleAccessToken);
        } catch {
          // The refresh failure surfaces on the next get(); keep the original 401.
        }
      },
    });
  }

  /** Entry point for every incoming JSON-RPC message from the client. */
  handleMessage(message: JsonRpcMessage): void {
    if ("result" in message || "error" in message) {
      this.resolveClientRequest(message);
      return;
    }
    const request = message as JsonRpcRequest;
    const hasId = "id" in message && message.id !== undefined;
    if (!this.initialized && request.method !== "initialize") {
      this.replyError(request.id, ErrorCodes.invalidRequest, "The agent is not initialized");
      return;
    }
    const method = (request.method as string | undefined) ?? "";
    if (!hasId && method === "session/cancel") {
      void this.handleCancel((request.params ?? {}) as Json);
      return;
    }
    if (!hasId) {
      // Unknown notification: ignored per JSON-RPC.
      return;
    }
    void this.dispatch(method, (request.params ?? {}) as Json, request.id);
  }

  private async dispatch(method: string, params: Json, id: JsonRpcId): Promise<void> {
    try {
      switch (method) {
        case "initialize":
          this.handleInitialize(params, id);
          return;
        case "authenticate":
          await this.handleAuthenticate(params, id);
          return;
        case "session/new":
          await this.handleSessionNew(params, id);
          return;
        case "session/load":
          if (typeof params.sessionId !== "string" || params.sessionId === "") {
            this.replyError(id, ErrorCodes.invalidParams, "session/load requires a sessionId");
            return;
          }
          // History is not kept across adapter restarts; reopen the id so the thread can continue.
          await this.handleSessionNew(params, id, params.sessionId);
          return;
        case "session/prompt":
          await this.handlePrompt(params, id);
          return;
        case "session/set_config_option":
          this.handleSetConfigOption(params, id);
          return;
        case "shutdown":
          await Promise.all([...this.sessions.values()].map((session) => session.mcp.close()));
          this.reply(id, {});
          return;
        default:
          this.replyError(id, ErrorCodes.methodNotFound, `Method not supported: ${method}`);
      }
    } catch (exception) {
      if (exception instanceof AcpError) {
        this.replyError(id, exception.code, exception.message, exception.data);
      } else {
        this.replyError(id, ErrorCodes.internal, messageOf(exception));
      }
    }
  }

  // --- ACP agent methods ---

  private handleInitialize(_params: Json, id: JsonRpcId): void {
    this.initialized = true;
    this.clientCapabilities = {};
    this.reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: this.tokenSource.describeAuthMethods().map((method) => ({
        ...method,
        ...(method.id === "forge-token"
          ? {
              description:
                "Set FORGE_TOKEN (and optionally FORGE_TENANT_ID / FORGE_BASE_URL) in the adapter environment, then reconnect.",
            }
          : {}),
      })),
    });
  }

  private async handleAuthenticate(params: Json, id: JsonRpcId): Promise<void> {
    const methodId = typeof params.methodId === "string" ? params.methodId : undefined;
    if (methodId !== "forge-login") {
      this.replyError(
        id,
        ErrorCodes.authRequired,
        `Unsupported Forge auth method: ${methodId ?? "(none)"}`,
      );
      return;
    }
    try {
      await this.tokenSource.authenticate();
      this.reply(id, {});
    } catch (exception) {
      this.replyError(
        id,
        ErrorCodes.authRequired,
        exception instanceof Error ? exception.message : "Forge sign-in did not complete",
      );
    }
  }

  private async handleSessionNew(params: Json, id: JsonRpcId, loadedId?: string): Promise<void> {
    const cwd = params.cwd;
    if (typeof cwd !== "string" || cwd === "") {
      this.replyError(id, ErrorCodes.invalidParams, "session/new requires cwd");
      return;
    }
    if (typeof params.mcpServers !== "undefined" && !Array.isArray(params.mcpServers)) {
      this.replyError(id, ErrorCodes.invalidParams, "mcpServers must be an array");
      return;
    }

    let bootstrap: AgentBootstrapResponse;
    try {
      bootstrap = await this.forge.bootstrap();
    } catch (exception) {
      if (exception instanceof ForgeApiError && exception.status === 401) {
        this.replyError(id, ErrorCodes.authRequired, "Forge authentication required", {
          baseUrl: this.config.baseUrl,
        });
        return;
      }
      throw exception;
    }
    if (!bootstrap.canUseAgent) {
      this.replyError(
        id,
        ErrorCodes.invalidRequest,
        "This account is not allowed to use the Forge agent",
      );
      return;
    }

    let catalog: AgentCatalogResponse | null = null;
    try {
      catalog = await this.forge.models();
    } catch {
      // Model picker is best-effort; the bootstrap catalog version still gates requests.
    }

    const policy = resolvePolicy(bootstrap.policy);
    const mcp =
      policy.mcpTools === "allow"
        ? await McpToolset.connect(httpMcpServers(params.mcpServers), (message) =>
            process.stderr.write(`[forge-acp-adapter] ${message}\n`),
          )
        : McpToolset.empty();
    const session: Session = {
      id: loadedId ?? randomUUID(),
      cwd,
      // Commands are gated per call by the organization policy (see authorizeTool).
      canRunCommands: true,
      policy,
      mcp,
      userAllowedKinds: new Set(),
      limits: {
        // A turn is one task; the organization's per-task caps only tighten the gateway's.
        maxInvocationsPerTurn: tighter(
          bootstrap.limits.maxInvocationsPerTurn,
          policy.maxInvocationsPerTask,
        ),
        maxToolCallsPerTurn: tighter(
          bootstrap.limits.maxToolCallsPerTurn,
          policy.maxToolCallsPerTask,
        ),
        maxTaskDurationSeconds: policy.maxTaskDurationSeconds,
        maxContextFiles: bootstrap.limits.maxContextFiles,
        maxContextBytes: bootstrap.limits.maxContextBytes,
        maxReadResultBytes: bootstrap.limits.maxReadResultBytes,
        maxToolArgumentsBytes: bootstrap.limits.maxToolArgumentsBytes,
        defaultMaxOutputTokens: bootstrap.limits.defaultMaxOutputTokens,
      },
      modelId: catalog?.defaultModelId ?? "economy",
      catalogModels:
        catalog?.models.map((model) => ({
          id: model.id,
          name: model.name,
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          toolNames: model.capabilities.toolNames,
          reasoningEfforts: model.reasoningEfforts ?? [],
          defaultReasoningEffort: model.defaultReasoningEffort ?? null,
        })) ?? null,
      reasoningEffort: null,
      catalogVersion: bootstrap.catalogVersion,
      workspaceRootId: uuidV5(cwd),
      active: null,
    };
    this.sessions.set(session.id, session);

    this.reply(
      id,
      loadedId === undefined
        ? { sessionId: session.id, configOptions: this.configOptionsFor(session) }
        : { configOptions: this.configOptionsFor(session) },
    );
  }

  /** The advertised config option set with the session's current values. */
  private configOptionsFor(session: Session): ReadonlyArray<Json> {
    if (session.catalogModels === null || session.catalogModels.length === 0) {
      return [];
    }
    const options: Json[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: session.modelId,
        options: session.catalogModels.map((model) => ({
          value: model.id,
          name: model.name,
          description: `${model.contextWindow} token context`,
        })),
      },
    ];
    // Per model: offered only while a model that lists efforts is selected.
    const effort = effortChoicesFor(session);
    if (effort.values.length > 0) {
      options.push({
        id: REASONING_EFFORT_OPTION_ID,
        name: "Reasoning",
        category: "thought_level",
        type: "select",
        currentValue: session.reasoningEffort ?? effort.defaultValue,
        options: effort.values.map((value) => ({ value, name: reasoningEffortLabel(value) })),
      });
    }
    return options;
  }

  /** Client-side model/config selection; the request must succeed or T3 aborts the turn. */
  private handleSetConfigOption(params: Json, id: JsonRpcId): void {
    const session = this.sessions.get(params.sessionId as string);
    if (!session) {
      this.replyError(id, ErrorCodes.resourceNotFound, "Unknown session", {
        sessionId: params.sessionId,
      });
      return;
    }
    const configId = params.configId;
    const value = params.value;
    if (typeof configId !== "string" || (typeof value !== "string" && typeof value !== "boolean")) {
      this.replyError(
        id,
        ErrorCodes.invalidParams,
        "session/set_config_option requires a configId and a string or boolean value",
      );
      return;
    }
    if (configId === "model") {
      if (typeof value !== "string") {
        this.replyError(id, ErrorCodes.invalidParams, "The model option takes a string value");
        return;
      }
      if (
        session.catalogModels !== null &&
        !session.catalogModels.some((model) => model.id === value)
      ) {
        // -32602 is how an agent refuses a value; T3 surfaces it as a model-selection error.
        this.replyError(id, ErrorCodes.invalidParams, `Unknown Forge model: ${value}`);
        return;
      }
      session.modelId = value;
      // A pick the new model does not list falls back to that model's default.
      if (
        session.reasoningEffort !== null &&
        !effortChoicesFor(session).values.includes(session.reasoningEffort)
      ) {
        session.reasoningEffort = null;
      }
    } else if (configId === REASONING_EFFORT_OPTION_ID) {
      if (typeof value !== "string" || !effortChoicesFor(session).values.includes(value)) {
        this.replyError(
          id,
          ErrorCodes.invalidParams,
          `The selected Forge model does not offer reasoning effort: ${String(value)}`,
        );
        return;
      }
      session.reasoningEffort = value === PROVIDER_DEFAULT_EFFORT ? null : value;
    }
    this.reply(id, { configOptions: this.configOptionsFor(session) });
  }

  private async handlePrompt(params: Json, id: JsonRpcId): Promise<void> {
    const session = this.sessions.get(params.sessionId as string);
    if (!session) {
      this.replyError(id, ErrorCodes.resourceNotFound, "Unknown session", {
        sessionId: params.sessionId,
      });
      return;
    }
    const prompt = params.prompt;
    if (!Array.isArray(prompt)) {
      this.replyError(id, ErrorCodes.invalidParams, "session/prompt requires a prompt array");
      return;
    }

    try {
      const stopReason = await runTurn(session, prompt as ContentBlock[], {
        forge: this.forge,
        client: this.acpClient(),
      });
      this.reply(id, { stopReason });
    } catch (exception) {
      if (exception instanceof ForgeApiError && exception.status === 401) {
        this.replyError(id, ErrorCodes.authRequired, "Forge authentication required");
        return;
      }
      throw exception;
    }
  }

  private async handleCancel(params: Json): Promise<void> {
    const session = this.sessions.get(params.sessionId as string);
    if (session?.active) {
      await cancelActiveTurn(session, this.forge);
    }
  }

  // --- ACP client-side methods (requests the adapter sends to the client) ---

  private acpClient(): AcpClient {
    return {
      update: (sessionId, update) => {
        this.notify("session/update", { sessionId, update });
      },
      requestPermission: (sessionId, request) =>
        this.requestToClient<{ outcome?: { outcome?: string; optionId?: string } }>(
          "session/request_permission",
          {
            sessionId,
            toolCall: {
              toolCallId: request.toolCallId,
              title: request.title,
              kind: request.kind,
              status: "pending",
              rawInput: request.rawInput as Json,
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              ...(request.approvalRequired
                ? []
                : [{ optionId: "allow_always", name: "Always allow", kind: "allow_always" }]),
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
            _meta: {
              forge: { approvalRequired: request.approvalRequired, reason: request.reason },
            },
          },
        )
          .then((response) => {
            // ACP answers { outcome: { outcome: "selected", optionId } }; "cancelled" rejects.
            const optionId =
              response?.outcome?.outcome === "selected" ? response.outcome.optionId : undefined;
            if (
              optionId === "allow_once" ||
              optionId === "allow_always" ||
              optionId === "reject_always"
            ) {
              return optionId;
            }
            return "reject_once";
          })
          .catch(() => {
            // A client that cannot answer must not stall the turn silently.
            throw new AcpError(
              ErrorCodes.internal,
              "The client did not answer the permission request",
            );
          }),
      readTextFile: (sessionId, absolutePath, line, limit) =>
        this.requestToClient<{ content: string }>("fs/read_text_file", {
          sessionId,
          path: absolutePath,
          ...(line !== undefined ? { line } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
          .then((response) => response.content)
          .catch(async (error: unknown) => {
            if (!isMethodNotFound(error)) throw error;
            const text = await readFile(absolutePath, "utf8");
            if (line === undefined) return text;
            const lines = text.split("\n").slice(line - 1);
            return (limit === undefined ? lines : lines.slice(0, limit)).join("\n");
          }),
      writeTextFile: (sessionId, absolutePath, content) =>
        this.requestToClient<Record<string, never>>("fs/write_text_file", {
          sessionId,
          path: absolutePath,
          content,
        })
          .then(() => undefined)
          .catch(async (error: unknown) => {
            if (!isMethodNotFound(error)) throw error;
            await mkdir(path.dirname(absolutePath), { recursive: true });
            await writeFile(absolutePath, content, "utf8");
          }),
      runInTerminal: async (sessionId, command, cwd, _timeoutSeconds) => {
        if (!this.terminalSupported()) return undefined;
        try {
          const created = await this.requestToClient<{ terminalId: string }>("terminal/create", {
            sessionId,
            command,
            args: [],
            cwd,
            env: [],
          });
          const exited = await this.requestToClient<{ exitCode?: number; output?: string }>(
            "terminal/wait_for_exit",
            { sessionId, terminalId: created.terminalId },
          );
          let output = exited.output ?? "";
          if (output === "") {
            const current = await this.requestToClient<{ output: string; truncated?: boolean }>(
              "terminal/output",
              {
                sessionId,
                terminalId: created.terminalId,
              },
            );
            output = current.output;
          }
          await this.requestToClient<Record<string, never>>("terminal/release", {
            sessionId,
            terminalId: created.terminalId,
          });
          return { exitCode: exited.exitCode, output };
        } catch {
          return undefined; // fall back to a local spawn
        }
      },
    };
  }

  private terminalSupported(): boolean {
    return (this.clientCapabilities as { terminal?: unknown }).terminal !== undefined;
  }

  private requestToClient<T>(method: string, params: Json): Promise<T> {
    const id = this.nextClientRequestId++;
    return new Promise<T>((resolve, reject) => {
      this.pendingClientRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private resolveClientRequest(message: JsonRpcMessage): void {
    const id = (message as { id: JsonRpcId }).id;
    const pending = this.pendingClientRequests.get(id);
    if (!pending) return;
    this.pendingClientRequests.delete(id);
    if ("result" in message) {
      pending.resolve(message.result);
    } else {
      const rpcError = (message as { error: { code: number; message: string } }).error;
      pending.reject(new AcpError(rpcError.code, rpcError.message));
    }
  }

  // --- Reply plumbing ---

  private notify(method: string, params: Json): void {
    this.write(encodeMessage({ jsonrpc: "2.0", method, params }));
  }

  private reply(id: JsonRpcId, result: unknown): void {
    this.write(encodeMessage({ jsonrpc: "2.0", id, result }));
  }

  private replyError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    this.write(
      encodeMessage({
        jsonrpc: "2.0",
        id,
        error: data === undefined ? { code, message } : { code, message, data },
      }),
    );
  }
}

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpError";
  }
}

function messageOf(exception: unknown): string {
  return exception instanceof Error ? exception.message : String(exception);
}

/** The smaller of the gateway's cap and the organization's, when it sets one. */
function tighter(gatewayLimit: number, policyLimit: number | null): number {
  return policyLimit === null ? gatewayLimit : Math.min(gatewayLimit, policyLimit);
}

/** The effort choices of the session's selected model. */
function effortChoicesFor(session: Session) {
  const model = session.catalogModels?.find((candidate) => candidate.id === session.modelId);
  return reasoningEffortChoices(model?.reasoningEfforts, model?.defaultReasoningEffort);
}

// T3's ACP client implements no fs/* methods; the adapter shares the host, so it uses the disk directly.
function isMethodNotFound(error: unknown): boolean {
  return error instanceof AcpError && error.code === ErrorCodes.methodNotFound;
}
