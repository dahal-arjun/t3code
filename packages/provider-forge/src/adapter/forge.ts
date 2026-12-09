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
  getToken: () => string | undefined;
  getTenantId?: () => string | undefined;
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

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const token = this.options.getToken();
    if (!token) throw new ForgeApiError(401, undefined, "No Forge token configured");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
    const tenantId = this.options.getTenantId?.();
    if (tenantId) headers["X-Tenant-Id"] = tenantId;
    return headers;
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

  async bootstrap(signal?: AbortSignal): Promise<AgentBootstrapResponse> {
    const response = await this.fetchImpl(`${this.options.baseUrl}/agent/bootstrap`, {
      headers: this.headers(),
      signal,
    });
    if (!response.ok) throw await this.readProblem(response);
    return (await response.json()) as AgentBootstrapResponse;
  }

  async models(signal?: AbortSignal): Promise<AgentCatalogResponse> {
    const response = await this.fetchImpl(`${this.options.baseUrl}/agent/models`, {
      headers: this.headers(),
      signal,
    });
    if (!response.ok) throw await this.readProblem(response);
    return (await response.json()) as AgentCatalogResponse;
  }

  async cancelRequest(requestId: string): Promise<void> {
    const response = await this.fetchImpl(
      `${this.options.baseUrl}/agent/requests/${requestId}/cancel`,
      { method: "POST", headers: this.headers() },
    );
    if (!response.ok && response.status !== 404) {
      throw await this.readProblem(response);
    }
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
    const eventsPromise = (async (): Promise<StreamEvent[]> => {
      const response = await this.fetchImpl(`${this.options.baseUrl}/agent/inference`, {
        method: "POST",
        headers: this.headers({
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
    })();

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
