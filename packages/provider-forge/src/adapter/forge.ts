// HTTP client for the Forge agent gateway (backend/src/Web.Api/Endpoints/Agent).
// Auth: Authorization: Bearer <jwt>; multi-tenant deployments add X-Tenant-Id.

import type {
  AgentBootstrapResponse,
  AgentCatalogResponse,
  AgentInferenceRequest,
  ForgeProblem,
  StreamEvent,
} from "./contracts.js";
import { SseParser, type SseEvent } from "./sse.js";

export class ForgeApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: ForgeProblem | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ForgeApiError";
  }

  get code(): string | undefined {
    return this.problem?.code;
  }
}

export interface ForgeClientOptions {
  baseUrl: string;
  getToken: () => string | undefined | Promise<string | undefined>;
  getTenantId?: () => string | undefined | Promise<string | undefined>;
  /** After a 401, force a refresh of the stale token (broker path), then retry once. */
  invalidateToken?: (staleAccessToken: string) => Promise<unknown>;
  fetchImpl?: typeof fetch;
}

export interface InferenceStream {
  /** Resolves with the full event list once the stream terminates. */
  events: Promise<StreamEvent[]>;
  /** Aborts the HTTP request (network-level cancel). */
  abort(): void;
}

export class ForgeClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ForgeClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const token = await this.options.getToken();
    if (!token) throw new ForgeApiError(401, undefined, "No Forge token configured");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
    const tenantId = await this.options.getTenantId?.();
    if (tenantId) headers["X-Tenant-Id"] = tenantId;
    return headers;
  }

  // spec WP3 SS5.5: a 401 means the cached token is stale — hand it to the
  // token source for a refresh, then retry the request exactly once.
  private async withAuthRetry<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      const invalidate = this.options.invalidateToken;
      if (!(error instanceof ForgeApiError) || error.status !== 401 || invalidate === undefined) {
        throw error;
      }
      const stale = await this.options.getToken();
      if (typeof stale === "string" && stale.length > 0) {
        await invalidate(stale);
      }
      return await call();
    }
  }

  private async readProblem(response: Response): Promise<ForgeApiError> {
    let problem: ForgeProblem | undefined;
    try {
      problem = (await response.json()) as ForgeProblem;
    } catch {
      // non-JSON error body
    }
    const code = problem?.code ?? `HTTP ${response.status}`;
    return new ForgeApiError(
      response.status,
      problem,
      `Forge gateway rejected the request: ${code}`,
    );
  }

  bootstrap(signal?: AbortSignal): Promise<AgentBootstrapResponse> {
    return this.withAuthRetry(async () => {
      const response = await this.fetchImpl(`${this.options.baseUrl}/agent/bootstrap`, {
        headers: await this.headers(),
        signal,
      });
      if (!response.ok) throw await this.readProblem(response);
      return (await response.json()) as AgentBootstrapResponse;
    });
  }

  models(signal?: AbortSignal): Promise<AgentCatalogResponse> {
    return this.withAuthRetry(async () => {
      const response = await this.fetchImpl(`${this.options.baseUrl}/agent/models`, {
        headers: await this.headers(),
        signal,
      });
      if (!response.ok) throw await this.readProblem(response);
      return (await response.json()) as AgentCatalogResponse;
    });
  }

  cancelRequest(requestId: string): Promise<void> {
    return this.withAuthRetry(async () => {
      const response = await this.fetchImpl(
        `${this.options.baseUrl}/agent/requests/${requestId}/cancel`,
        { method: "POST", headers: await this.headers() },
      );
      if (!response.ok && response.status !== 404) {
        throw await this.readProblem(response);
      }
    });
  }

  /**
   * POST /agent/inference and consume the SSE response.
   * `onEvent` fires as events arrive; the returned promise collects every
   * event until the stream ends, and rejects on transport/HTTP errors.
   */
  inference(
    request: AgentInferenceRequest,
    onEvent: (event: StreamEvent) => void,
  ): InferenceStream {
    const controller = new AbortController();
    const idempotencyKey = crypto.randomUUID();
    const eventsPromise = this.withAuthRetry(async (): Promise<StreamEvent[]> => {
      const response = await this.fetchImpl(`${this.options.baseUrl}/agent/inference`, {
        method: "POST",
        headers: await this.headers({
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "Idempotency-Key": idempotencyKey,
        }),
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!response.ok) throw await this.readProblem(response);
      if (!response.body)
        throw new ForgeApiError(response.status, undefined, "Empty inference stream");

      const collected: StreamEvent[] = [];
      const parser = new SseParser((event: SseEvent) => {
        const parsed = parseStreamEvent(event);
        if (parsed) {
          collected.push(parsed);
          onEvent(parsed);
        }
      });

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const line of decoder.decode(value, { stream: true }).split("\n")) {
          parser.pushLine(line);
        }
      }
      parser.pushLine(""); // flush a trailing event without a final blank line
      return collected;
    });

    return { events: eventsPromise, abort: () => controller.abort() };
  }
}

export function parseStreamEvent(event: SseEvent): StreamEvent | undefined {
  if (!event.data) return undefined;
  try {
    const parsed = JSON.parse(event.data) as StreamEvent;
    // The SSE "event" field mirrors the JSON "type" discriminator; trust the body.
    return parsed;
  } catch {
    return undefined;
  }
}
