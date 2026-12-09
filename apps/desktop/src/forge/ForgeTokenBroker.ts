// @effect-diagnostics nodeBuiltinImport:off - Desktop-owned private socket; never a public listener (spec WP3 §5.4).
// forge: the desktop main process brokers short-lived Forge access tokens to
// local adapter processes over a Unix socket (named pipe on Windows) in a
// fresh 0700 directory under the app's user data dir. The refresh token never
// leaves this process; the renderer never sees either token.

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopAppIdentity from "../app/DesktopAppIdentity.ts";
import { ForgeAuth } from "./ForgeAuth.ts";
import type { ForgeBrokerRequest, ForgeBrokerResponse } from "./ForgeAuthTypes.ts";

const MAX_CONNECTIONS = 16;
const REQUEST_BYTES = 1024;
const RESPONSE_BYTES = 64 * 1024;
const SOCKET_IDLE_MS = 5_000;

export class ForgeTokenBroker extends Context.Service<
  ForgeTokenBroker,
  {
    readonly endpoint: string;
  }
>()("@t3tools/desktop/forge/ForgeTokenBroker") {}

export class ForgeTokenBrokerError extends Schema.TaggedError<ForgeTokenBrokerError>()(
  "ForgeTokenBrokerError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return "Could not start the Forge token broker socket.";
  }
}

// Reads one NDJSON request within the byte/idle bounds, answers one response.
function serveConnection(socket: NodeNet.Socket, auth: ForgeAuth["Service"]): void {
  socket.setTimeout(SOCKET_IDLE_MS);
  let buffer = "";
  let done = false;
  const finish = (response: ForgeBrokerResponse) => {
    if (done) return;
    done = true;
    const payload = Buffer.byteLength(JSON.stringify(response)) <= RESPONSE_BYTES
      ? JSON.stringify(response)
      : JSON.stringify({ ok: false, error: "signed_out" });
    socket.end(`${payload}\n`);
  };
  socket.on("timeout", () => finish({ ok: false, error: "signed_out" }));
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: Buffer) => {
    if (done) return;
    buffer += chunk.toString("utf8");
    if (buffer.length > REQUEST_BYTES) {
      finish({ ok: false, error: "signed_out" });
      return;
    }
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    let request: ForgeBrokerRequest;
    try {
      request = JSON.parse(buffer.slice(0, newline)) as ForgeBrokerRequest;
    } catch {
      finish({ ok: false, error: "signed_out" });
      return;
    }
    buffer = buffer.slice(newline + 1);
    if (!socket.writable) return;
    void Effect.runPromise(
      Effect.gen(function* () {
        if (request.version !== 1) return finish({ ok: false, error: "signed_out" });
        if (request.op === "get") {
          finish(yield* auth.brokerGet);
          return;
        }
        if (request.op === "invalidate") {
          if (typeof request.stale === "string") {
            yield* auth.brokerInvalidate(request.stale);
          }
          finish(yield* auth.brokerGet);
          return;
        }
        if (request.op === "login") {
          yield* auth.brokerLoginRequest;
          finish(yield* auth.brokerGet);
          return;
        }
        finish({ ok: false, error: "signed_out" });
      }).pipe(Effect.ignoreCause),
    );
  });
}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const userDataPath = yield* (yield* DesktopAppIdentity.DesktopAppIdentity).resolveUserDataPath;
  const auth = yield* ForgeAuth;

  let endpoint: string;
  let directoryPath: string | undefined;
  if (platform === "win32") {
    endpoint = `\\\\.\\pipe\\forge-token-${NodeCrypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  } else {
    const directory = yield* Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(`${userDataPath}/forge-token-`),
      catch: (cause) => new ForgeTokenBrokerError({ cause }),
    });
    directoryPath = directory;
    yield* Effect.tryPromise({
      try: () => NodeFSP.chmod(directory, 0o700),
      catch: (cause) => new ForgeTokenBrokerError({ cause }),
    });
    endpoint = `${directory}/s`;
    if (Buffer.byteLength(endpoint) > 100) {
      return yield* new ForgeTokenBrokerError({
        cause: new Error("Forge token broker socket path is too long."),
      });
    }
  }

  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serveConnection(socket, auth);
  });
  server.on("error", () => {});

  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
          const directory = directoryPath;
          if (directory !== undefined) {
            void NodeFSP.rm(directory, { recursive: true, force: true }).catch(() => undefined);
          }
        }),
    ),
  );
  yield* Effect.callback<void>((resume) => {
    server.listen(endpoint, () => resume(Effect.void));
  });
  if (platform !== "win32") {
    yield* Effect.tryPromise({
      try: () => NodeFSP.chmod(endpoint, 0o600),
      catch: (cause) => new ForgeTokenBrokerError({ cause }),
    });
  }

  return ForgeTokenBroker.of({ endpoint });
});

export const layer = Layer.effect(ForgeTokenBroker, make);
