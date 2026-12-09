// @effect-diagnostics globalTimers:off - Plain promise-based broker client shared with the adapter; runs outside Effect runtimes by design.
// @effect-diagnostics globalDate:off - Plain promise-based broker client shared with the adapter; runs outside Effect runtimes by design.
// forge: token source shared by the adapter and the driver (spec WP3 SS5.5).
// With FORGE_TOKEN_BROKER the caller asks the desktop's private broker for
// short-lived access tokens; without it the static FORGE_TOKEN /
// FORGE_TENANT_ID env pair (dev/tests only) is used. Tokens are never
// persisted to disk anywhere.

import { connect } from "node:net";

import * as Schema from "effect/Schema";

export class AuthRequiredError extends Schema.TaggedError<AuthRequiredError>()(
  "AuthRequiredError",
  {
    reason: Schema.String,
    message: Schema.optional(Schema.String),
  },
) {}

export type AuthRequiredReason =
  | "signed_out"
  | "offline"
  | "blocked"
  | "broker_unavailable";

const authRequired = (reason: AuthRequiredReason, message?: string): AuthRequiredError =>
  new AuthRequiredError({ reason, ...(message === undefined ? {} : { message }) });

export interface TokenAndTenant {
  readonly accessToken: string;
  readonly tenantId: string | undefined;
  /** epoch ms the broker's expiresAt minus the 60-second cache margin */
  readonly refreshAfterMs: number;
}

export interface AuthMethodDescriptor {
  readonly id: string;
  readonly name: string;
}

export interface TokenSource {
  /** Current credentials; throws AuthRequiredError when none exist. */
  readonly get: () => Promise<TokenAndTenant>;
  /** After a 401: force a broker-side refresh unless the token already rotated. */
  readonly invalidate: (staleAccessToken: string) => Promise<TokenAndTenant>;
  /** ACP initialize.authMethods for the current mode. */
  readonly describeAuthMethods: () => readonly AuthMethodDescriptor[];
  /** ACP authenticate for `forge-login`: asks the desktop to sign in, then resolves. */
  readonly authenticate: (signal?: AbortSignal) => Promise<void>;
}

const BROKER_REQUEST_BYTES = 1024;
const BROKER_RESPONSE_BYTES = 64 * 1024;
const BROKER_IDLE_MS = 5_000;
const CACHE_MARGIN_MS = 60_000;
const AUTHENTICATE_TIMEOUT_MS = 5 * 60_000;

type BrokerResponse =
  | { ok: true; accessToken: string; tenantId: string | null; expiresAt: string }
  | { ok: false; error: "signed_out" | "offline" | "blocked" };

function brokerCall(endpoint: string, request: Record<string, unknown>): Promise<BrokerResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(authRequired("broker_unavailable", "Forge token broker timed out"));
    }, BROKER_IDLE_MS);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", (cause) => {
      clearTimeout(timer);
      reject(
        authRequired("broker_unavailable", `Forge token broker is unreachable (${String(cause)})`),
      );
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > BROKER_RESPONSE_BYTES) {
        clearTimeout(timer);
        socket.destroy();
        reject(authRequired("broker_unavailable"));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      socket.destroy();
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as BrokerResponse);
      } catch {
        reject(authRequired("broker_unavailable", "Forge token broker answered garbage"));
      }
    });
    socket.on("connect", () => {
      const payload = `${JSON.stringify(request)}\n`;
      if (Buffer.byteLength(payload) > BROKER_REQUEST_BYTES) {
        clearTimeout(timer);
        socket.destroy();
        reject(authRequired("broker_unavailable"));
        return;
      }
      socket.write(payload);
    });
  });
}

const toCredentials = (response: BrokerResponse): TokenAndTenant => {
  if (!response.ok) {
    throw authRequired(response.error as AuthRequiredReason);
  }
  const expiresAt = Date.parse(response.expiresAt);
  return {
    accessToken: response.accessToken,
    tenantId: response.tenantId ?? undefined,
    refreshAfterMs: (Number.isNaN(expiresAt) ? Date.now() : expiresAt) - CACHE_MARGIN_MS,
  };
};

function makeBrokerTokenSource(endpoint: string): TokenSource {
  let cached: TokenAndTenant | undefined;
  let pending: Promise<TokenAndTenant> | undefined;

  const get: TokenSource["get"] = () => {
    if (cached !== undefined && Date.now() < cached.refreshAfterMs) {
      return Promise.resolve(cached);
    }
    pending ??= brokerCall(endpoint, { version: 1, op: "get" }).then((response) => {
      pending = undefined;
      cached = toCredentials(response);
      return cached;
    });
    return pending;
  };

  const invalidate: TokenSource["invalidate"] = (staleAccessToken) => {
    if (cached !== undefined && cached.accessToken !== staleAccessToken) {
      // Already rotated by a concurrent refresh: no broker round-trip needed.
      return Promise.resolve(cached);
    }
    pending ??= brokerCall(endpoint, { version: 1, op: "invalidate", stale: staleAccessToken }).then(
      (response) => {
        pending = undefined;
        cached = toCredentials(response);
        return cached;
      },
    );
    return pending;
  };

  return {
    get,
    invalidate,
    describeAuthMethods: () => [{ id: "forge-login", name: "Login with Forge" }],
    authenticate: async (signal) => {
      await brokerCall(endpoint, { version: 1, op: "login" }).catch(() => undefined);
      const deadline = Date.now() + AUTHENTICATE_TIMEOUT_MS;
      for (;;) {
        let ok = false;
        try {
          await get();
          ok = true;
        } catch {
          ok = false;
        }
        if (ok) return;
        if (Date.now() > deadline || signal?.aborted) {
          throw authRequired("signed_out", "Forge sign-in did not complete in time");
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    },
  };
}

function makeStaticTokenSource(token: string | undefined, tenantId: string | undefined): TokenSource {
  const missing = () => authRequired("signed_out", "FORGE_TOKEN is not set");
  return {
    get: () =>
      token === undefined
        ? Promise.reject(missing())
        : Promise.resolve({
            accessToken: token,
            tenantId,
            refreshAfterMs: Number.POSITIVE_INFINITY,
          }),
    invalidate: () =>
      token === undefined
        ? Promise.reject(missing())
        : Promise.resolve({
            accessToken: token,
            tenantId,
            refreshAfterMs: Number.POSITIVE_INFINITY,
          }),
    describeAuthMethods: () =>
      token === undefined
        ? [
            {
              id: "forge-token",
              name: "Forge sign-in",
            } as AuthMethodDescriptor,
          ]
        : [],
    authenticate: () => Promise.reject(missing()),
  };
}

export function makeTokenSource(options: {
  readonly brokerEndpoint?: string | undefined;
  readonly staticToken?: string | undefined;
  readonly staticTenantId?: string | undefined;
}): TokenSource {
  return options.brokerEndpoint !== undefined && options.brokerEndpoint !== ""
    ? makeBrokerTokenSource(options.brokerEndpoint)
    : makeStaticTokenSource(options.staticToken, options.staticTenantId);
}
