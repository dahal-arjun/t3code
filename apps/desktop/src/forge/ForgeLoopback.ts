// @effect-diagnostics nodeBuiltinImport:off - One-shot PKCE loopback listener (spec WP3 §5.2).
// forge: loopback-first redirect for the Forge login: binds 127.0.0.1 on an
// OS-assigned port (≥1024 by construction), serves exactly one GET /callback,
// then closes. If binding takes longer than BIND_TIMEOUT the caller falls
// back to the custom-scheme redirect.

import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";

import * as Deferred from "effect/Deferred";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

export const FORGE_LOOPBACK_BIND_TIMEOUT_MS = 2_000;
export const FORGE_LOGIN_TOTAL_TIMEOUT_MS = 5 * 60_000;

const LANDING_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Forge</title></head><body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0"><p>You are signed in to Forge. You can return to the app.</p></body></html>`;

export interface ForgeLoopbackCallback {
  readonly searchParams: URLSearchParams;
}

export interface ForgeLoopback {
  readonly redirectUri: string;
  readonly awaitCallback: Effect.Effect<ForgeLoopbackCallback>;
  readonly close: Effect.Effect<void>;
}

export class ForgeLoopbackUnavailable extends Schema.TaggedError<ForgeLoopbackUnavailable>()(
  "ForgeLoopbackUnavailable",
  { message: Schema.String },
) {}

export function constantTimeEqualString(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
}

export function buildForgeAuthorizeUrl(input: {
  readonly webUrl: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
}): string {
  const url = new URL(`${input.webUrl.replace(/\/$/, "")}/desktop/authorize`);
  url.searchParams.set("clientId", "forge-desktop");
  url.searchParams.set("redirectUri", input.redirectUri);
  url.searchParams.set("codeChallenge", input.codeChallenge);
  url.searchParams.set("codeChallengeMethod", "S256");
  url.searchParams.set("state", input.state);
  return url.toString();
}

// Binds the loopback listener; fails with ForgeLoopbackUnavailable when it
// cannot bind within BIND_TIMEOUT (drives the forge:// fallback). Exactly one
// callback is accepted; the listener then closes.
export const startForgeLoopback = Effect.fn("ForgeLoopback.start")(function* (): Effect.fn.Return<
  ForgeLoopback,
  ForgeLoopbackUnavailable
> {
  const callbackReceived = yield* Deferred.make<ForgeLoopbackCallback>();
  let accepted = false;
  let server: NodeHttp.Server | undefined;

  const listen = Effect.callback<ForgeLoopback, ForgeLoopbackUnavailable>((resume) => {
    server = NodeHttp.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "GET" || url.pathname !== "/callback" || accepted) {
        response.writeHead(404, { Connection: "close" }).end();
        return;
      }
      accepted = true;
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "close",
      });
      response.end(LANDING_PAGE);
      Deferred.doneUnsafe(callbackReceived, Effect.succeed({ searchParams: url.searchParams }));
      server?.closeAllConnections?.();
      server?.close();
    });
    server.on("error", (cause) =>
      resume(Effect.fail(new ForgeLoopbackUnavailable({ message: String(cause) }))),
    );
    server.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      if (address === null || address === undefined || typeof address !== "object") {
        resume(
          Effect.fail(new ForgeLoopbackUnavailable({ message: "no loopback address" })),
        );
        return;
      }
      resume(
        Effect.succeed({
          redirectUri: `http://127.0.0.1:${address.port}/callback`,
          awaitCallback: Deferred.await(callbackReceived),
          close: Effect.callback<void>((closeResume) => {
            server?.closeAllConnections?.();
            server?.close(() => closeResume(Effect.void));
          }),
        }),
      );
    });
    return Effect.sync(() => server?.close());
  });

  return yield* Effect.race(
    listen,
    Effect.delay(
      Effect.fail(new ForgeLoopbackUnavailable({ message: "loopback bind timed out" })),
      FORGE_LOOPBACK_BIND_TIMEOUT_MS,
    ),
  );
});
