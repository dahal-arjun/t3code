// forge: Gateway calls for the desktop auth flow (spec WP3 §5.2). Pure
// functions over HttpClient so tests can stub the transport.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export class ForgeApiError extends Schema.TaggedError<ForgeApiError>()("ForgeApiError", {
  message: Schema.String,
  status: Schema.optional(Schema.Int),
}) {}

const TokensSchema = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
});
export type ForgeTokenPair = typeof TokensSchema.Type;

const BootstrapSchema = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String,
    email: Schema.optional(Schema.String),
    displayName: Schema.optional(Schema.String),
  }),
  sessionId: Schema.String,
  tenancyEnabled: Schema.optional(Schema.Boolean),
});
export interface ForgeBootstrap {
  readonly accountId: string;
  readonly accountDisplay: string;
  readonly sessionId: string;
  readonly tenancyEnabled: boolean;
}

const TenantSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  // The gateway serializes the status enum numerically today (1 = Active);
  // accept the documented string form too.
  status: Schema.optional(Schema.Union([Schema.Int, Schema.String])),
});
export type ForgeTenant = typeof TenantSchema.Type;

const TenantsSchema = Schema.Struct({
  items: Schema.Array(TenantSchema),
});

const executeJson = <Fields extends Schema.Struct.Fields>(
  operation: string,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Struct<Fields>,
): Effect.Effect<
  Schema.Struct<Fields>["Type"],
  ForgeApiError,
  HttpClient.HttpClient | Schema.Struct<Fields>["DecodingServices"]
> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .execute(request)
      .pipe(
        Effect.mapError(
          (cause) => new ForgeApiError({ message: `${operation}: transport (${String(cause)})` }),
        ),
      );
    const text = yield* response.text.pipe(
      Effect.mapError(
        (cause) =>
          new ForgeApiError({ message: `${operation}: unreadable (${String(cause)})`, status: response.status }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new ForgeApiError({
        message: `${operation}: HTTP ${response.status}`,
        status: response.status,
      });
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(
        (cause) =>
          new ForgeApiError({
            message: `${operation}: invalid response (${String(cause)})`,
            status: response.status,
          }),
      ),
    );
  });

export const forgeExchangeCode = (
  apiUrl: string,
  body: {
    readonly clientId: string;
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  },
): Effect.Effect<ForgeTokenPair, ForgeApiError, HttpClient.HttpClient> =>
  executeJson(
    "forge code exchange",
    HttpClientRequest.post(`${apiUrl}/desktop/token`, {
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
    TokensSchema,
  );

export const forgeBootstrap = (
  apiUrl: string,
  accessToken: string,
): Effect.Effect<ForgeBootstrap, ForgeApiError, HttpClient.HttpClient> =>
  executeJson(
    "forge bootstrap",
    HttpClientRequest.get(`${apiUrl}/desktop/bootstrap`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    }),
    BootstrapSchema,
  ).pipe(
    Effect.map((response) => ({
      accountId: response.account.id,
      accountDisplay: response.account.displayName ?? response.account.email ?? response.account.id,
      sessionId: response.sessionId,
      tenancyEnabled: response.tenancyEnabled === true,
    })),
  );

export const forgeListTenants = (
  apiUrl: string,
  accessToken: string,
): Effect.Effect<readonly ForgeTenant[], ForgeApiError, HttpClient.HttpClient> =>
  executeJson(
    "forge tenant list",
    HttpClientRequest.get(`${apiUrl}/tenants?page=1&pageSize=50`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    }),
    TenantsSchema,
  ).pipe(Effect.map((response) => response.items));

export const forgeRefreshTokens = (
  apiUrl: string,
  refreshToken: string,
): Effect.Effect<ForgeTokenPair, ForgeApiError, HttpClient.HttpClient> =>
  executeJson(
    "forge token refresh",
    HttpClientRequest.post(`${apiUrl}/users/refresh-token`, {
      headers: { Accept: "application/json", "Content-Type": "application/json" },
    }).pipe(HttpClientRequest.bodyJsonUnsafe({ refreshToken })),
    TokensSchema,
  );

export const forgeRevokeSession = (
  apiUrl: string,
  accessToken: string,
  sessionId: string,
): Effect.Effect<void, ForgeApiError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .execute(
        HttpClientRequest.make("DELETE")(
          `${apiUrl}/users/me/sessions/${encodeURIComponent(sessionId)}`,
          {
            headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
          },
        ),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ForgeApiError({ message: `forge session revoke failed (${String(cause)})` }),
        ),
      );
    if (response.status !== 204 && response.status !== 404) {
      return yield* new ForgeApiError({
        message: "forge session revoke failed",
        status: response.status,
      });
    }
  });

// Refresh-token rejection is a 400 (Users.InvalidRefreshToken), not a 401.
export const isForgeAuthFailure = (error: ForgeApiError): boolean =>
  error.status === 400 || error.status === 401 || error.status === 403;

/** exp (seconds) from a JWT payload without verifying the signature. */
export function forgeJwtExpirySeconds(jwt: string): number | undefined {
  const [, payload] = jwt.split(".");
  if (payload === undefined) return undefined;
  try {
    const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
    const decoded: unknown = JSON.parse(Buffer.from(padded, "base64url").toString("utf8"));
    const exp = (decoded as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp : undefined;
  } catch {
    return undefined;
  }
}
