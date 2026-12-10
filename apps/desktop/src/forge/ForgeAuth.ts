// @effect-diagnostics nodeBuiltinImport:off - Private session files + PKCE entropy in the desktop main process (spec WP3 §5.2).
// forge: the desktop main process owns the Forge session: PKCE login, refresh
// token in OS secure storage (never the renderer), org selection, proactive
// refresh, logout, and the state pushed to the renderer.

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as Electron from "electron";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppIdentity from "../app/DesktopAppIdentity.ts";
import {
  forgeBootstrap,
  forgeExchangeCode,
  forgeJwtExpirySeconds,
  forgeListTenants,
  forgeRefreshTokens,
  forgeRevokeSession,
  isForgeAuthFailure,
  ForgeApiError,
  type ForgeBootstrap,
  type ForgeTokenPair,
} from "./ForgeApi.ts";
import {
  buildForgeAuthorizeUrl,
  constantTimeEqualString,
  FORGE_LOGIN_TOTAL_TIMEOUT_MS,
  startForgeLoopback,
  type ForgeLoopback,
} from "./ForgeLoopback.ts";
import {
  initialForgeAuthState,
  type ForgeBrokerResponse,
  type ForgeAuthState,
} from "./ForgeAuthTypes.ts";
import {
  AUTH_CALLBACK_URL,
  DEFAULT_FORGE_API_URL,
  DEFAULT_FORGE_WEB_URL,
} from "@t3tools/shared/branding";
import { FORGE_AUTH_STATE_CHANNEL } from "../ipc/channels.ts";

const REFRESH_MARGIN_MS = 5 * 60_000;
const BROKER_CACHE_MARGIN_MS = 60_000;
const REFRESH_TICK_MS = 60_000;
const REFRESH_FILE = "forge-refresh.enc";
const SESSION_FILE = "forge-session.json";
export const FORGE_PROTOCOL_CALLBACK_PREFIX = AUTH_CALLBACK_URL;

const PersistedSessionSchema = Schema.Struct({
  accountId: Schema.String,
  accountDisplay: Schema.String,
  sessionId: Schema.String,
  tenantId: Schema.NullOr(Schema.String),
  tenancyEnabled: Schema.Boolean,
});
type PersistedSession = typeof PersistedSessionSchema.Type;
const decodePersistedSession = Schema.decodeEffect(Schema.fromJsonString(PersistedSessionSchema));
const encodePersistedSession = Schema.encodeSync(Schema.fromJsonString(PersistedSessionSchema));

class ForgeStorageError extends Schema.TaggedError<ForgeStorageError>()("ForgeStorageError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "A Forge session storage operation failed.";
  }
}

interface ActiveLogin {
  readonly redirectUri: string;
  readonly state: string;
  readonly verifier: string;
  readonly loopback: ForgeLoopback | null;
  readonly callback: Deferred.Deferred<URLSearchParams>;
}

interface ActiveSession {
  accessToken: string;
  accessTokenExpiresAtMs: number;
  refreshToken: string;
  bootstrap: ForgeBootstrap;
  tenantId: string | null;
  offline: boolean;
}

export class ForgeAuth extends Context.Service<
  ForgeAuth,
  {
    readonly getState: Effect.Effect<ForgeAuthState>;
    readonly stateChanges: Stream.Stream<ForgeAuthState>;
    readonly login: Effect.Effect<void>;
    readonly cancelLogin: Effect.Effect<void>;
    readonly logout: Effect.Effect<void>;
    readonly selectOrg: (orgId: string) => Effect.Effect<void>;
    /** Reopen the org picker from settings, keeping the current session. */
    readonly switchOrg: Effect.Effect<void>;
    /** True when the URL was consumed as a Forge auth callback. */
    readonly handleProtocolUrl: (url: string) => Effect.Effect<boolean>;
    /** Internal: the token broker's credential answer (never the renderer's). */
    readonly brokerGet: Effect.Effect<ForgeBrokerResponse>;
    readonly brokerInvalidate: (staleAccessToken: string) => Effect.Effect<void>;
    readonly brokerLoginRequest: Effect.Effect<void>;
  }
>()("@t3tools/desktop/forge/ForgeAuth") {}

const base64url = (bytes: Buffer) => bytes.toString("base64url");
const newPkce = () => {
  const verifier = base64url(NodeCrypto.randomBytes(32));
  const challenge = base64url(NodeCrypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge, state: base64url(NodeCrypto.randomBytes(32)) };
};

const make = Effect.gen(function* () {
  const stateRef = yield* SubscriptionRef.make(initialForgeAuthState);
  const sessionRef = yield* Ref.make<ActiveSession | null>(null);
  const loginRef = yield* Ref.make<ActiveLogin | null>(null);
  const refreshMutex = yield* Semaphore.make(1);

  const electronShell = yield* ElectronShell.ElectronShell;
  const electronApp = yield* ElectronApp.ElectronApp;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const userDataPath = yield* (yield* DesktopAppIdentity.DesktopAppIdentity).resolveUserDataPath;
  const environment = yield* HostProcess.Environment;
  const apiUrl = environment.FORGE_API_URL ?? DEFAULT_FORGE_API_URL;
  const webUrl = environment.FORGE_WEB_URL ?? DEFAULT_FORGE_WEB_URL;
  // Electron main + undici wedge silently on POSTs; use the whatwg-fetch client.
  const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
  const withClient = <A, R>(
    self: Effect.Effect<A, ForgeApiError, R>,
  ): Effect.Effect<A, ForgeApiError, Exclude<R, HttpClient.HttpClient>> =>
    self.pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.timeoutOrElse({
        duration: Duration.seconds(15),
        orElse: () => new ForgeApiError({ message: "forge request timed out" }),
      }),
    );
  const api = {
    exchangeCode: (body: Parameters<typeof forgeExchangeCode>[1]) =>
      withClient(forgeExchangeCode(apiUrl, body)),
    bootstrap: (accessToken: string) => withClient(forgeBootstrap(apiUrl, accessToken)),
    tenants: (accessToken: string) => withClient(forgeListTenants(apiUrl, accessToken)),
    refresh: (refreshToken: string) => withClient(forgeRefreshTokens(apiUrl, refreshToken)),
    revoke: (accessToken: string, sessionId: string) =>
      withClient(forgeRevokeSession(apiUrl, accessToken, sessionId)),
  };

  const setState = (next: ForgeAuthState) => SubscriptionRef.set(stateRef, next);

  // --- persistence (refresh token encrypted; session json non-secret) -------

  const refreshFilePath = `${userDataPath}/${REFRESH_FILE}`;
  const sessionFilePath = `${userDataPath}/${SESSION_FILE}`;

  const saveRefreshToken = Effect.fn("forge/auth.saveRefreshToken")(function* (
    refreshToken: string,
  ) {
    const encrypted = yield* safeStorage.encryptString(refreshToken).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64")),
      Effect.result,
    );
    if (encrypted._tag === "Failure") {
      // Never fall back to plaintext: without secure storage the session is memory-only.
      return false;
    }
    yield* Effect.tryPromise({
      try: () => NodeFSP.writeFile(refreshFilePath, encrypted.success, { mode: 0o600 }),
      catch: (cause) => new ForgeStorageError({ cause }),
    }).pipe(Effect.ignore);
    return true;
  });

  const readRefreshToken = Effect.gen(function* () {
    const content = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(refreshFilePath),
      catch: (cause) => new ForgeStorageError({ cause }),
    }).pipe(Effect.result);
    if (content._tag === "Failure") return null;
    const decrypted = yield* safeStorage.decryptString(content.success).pipe(Effect.result);
    if (decrypted._tag === "Failure") return null;
    return decrypted.success;
  });

  const savePersistedSession = (persisted: PersistedSession) =>
    Effect.tryPromise({
      try: () =>
        NodeFSP.writeFile(sessionFilePath, encodePersistedSession(persisted), { mode: 0o600 }),
      catch: (cause) => new ForgeStorageError({ cause }),
    }).pipe(Effect.ignore);

  const readPersistedSession: Effect.Effect<PersistedSession | null> = Effect.gen(function* () {
    const content = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(sessionFilePath, "utf8"),
      catch: (cause) => new ForgeStorageError({ cause }),
    }).pipe(Effect.result);
    if (content._tag === "Failure") return null;
    const parsed = yield* decodePersistedSession(content.success).pipe(Effect.result);
    if (parsed._tag === "Failure") return null;
    return parsed.success;
  });

  const clearPersistedFiles = Effect.all(
    [
      Effect.tryPromise({
        try: () => NodeFSP.rm(refreshFilePath, { force: true }),
        catch: (cause) => new ForgeStorageError({ cause }),
      }),
      Effect.tryPromise({
        try: () => NodeFSP.rm(sessionFilePath, { force: true }),
        catch: (cause) => new ForgeStorageError({ cause }),
      }),
    ],
    { discard: true },
  ).pipe(Effect.ignore);

  // --- session machinery -----------------------------------------------------

  const installSession = Effect.fn("forge/auth.installSession")(function* (
    tokens: ForgeTokenPair,
    bootstrap: ForgeBootstrap,
    tenantId: string | null,
    offline: boolean,
  ) {
    const jwtExpMs = (forgeJwtExpirySeconds(tokens.accessToken) ?? 0) * 1000;
    const session: ActiveSession = {
      accessToken: tokens.accessToken,
      accessTokenExpiresAtMs:
        jwtExpMs > 0 ? jwtExpMs : (yield* Clock.currentTimeMillis) + 55 * 60_000,
      refreshToken: tokens.refreshToken,
      bootstrap,
      tenantId,
      offline,
    };
    yield* Ref.set(sessionRef, session);
    yield* saveRefreshToken(tokens.refreshToken);
    yield* savePersistedSession({
      accountId: bootstrap.accountId,
      accountDisplay: bootstrap.accountDisplay,
      sessionId: bootstrap.sessionId,
      tenantId,
      tenancyEnabled: bootstrap.tenancyEnabled,
    });
    yield* setState({
      _tag: "signedIn",
      account: { id: bootstrap.accountId, display: bootstrap.accountDisplay },
      orgId: tenantId,
      offline,
    });
  });

  const clearSession = Effect.fn("forge/auth.clearSession")(function* (
    reason: "expired" | "logged_out",
  ) {
    yield* Ref.set(sessionRef, null);
    yield* clearPersistedFiles;
    yield* setState({ _tag: "signedOut", reason });
  });

  const finishOrgResolution = Effect.fn("forge/auth.finishOrgResolution")(function* (
    tokens: ForgeTokenPair,
    bootstrap: ForgeBootstrap,
  ) {
    const previous = (yield* readPersistedSession)?.tenantId ?? null;
    if (!bootstrap.tenancyEnabled) {
      return yield* installSession(tokens, bootstrap, null, false);
    }
    const activeOrgsResult = yield* api.tenants(tokens.accessToken).pipe(Effect.result);
    if (activeOrgsResult._tag === "Failure") {
      yield* setState({ _tag: "signedOut", reason: "error" });
      return;
    }
    const activeOrgs = activeOrgsResult.success.filter(
      (tenant) => tenant.status === "Active" || tenant.status === 1,
    );
    if (activeOrgs.length === 0) {
      yield* setState({ _tag: "blocked", reason: "no_org" });
      return;
    }
    const onlyOrg = activeOrgs.at(0);
    if (activeOrgs.length === 1 && onlyOrg !== undefined) {
      return yield* installSession(tokens, bootstrap, onlyOrg.id, false);
    }
    if (previous !== null && activeOrgs.some((org) => org.id === previous)) {
      return yield* installSession(tokens, bootstrap, previous, false);
    }
    yield* setState({ _tag: "selectingOrg", orgs: activeOrgs });
  });

  // Auth failure signs out; transport failure keeps the session and marks offline.
  const refreshNow: Effect.Effect<ActiveSession | null> = refreshMutex.withPermits(1)(
    Effect.gen(function* () {
      const session = yield* Ref.get(sessionRef);
      if (session === null) return null;
      const refreshed = yield* api.refresh(session.refreshToken).pipe(
        Effect.mapError((error) => isForgeAuthFailure(error)),
        Effect.result,
      );
      if (refreshed._tag === "Success") {
        const jwtExpMs = (forgeJwtExpirySeconds(refreshed.success.accessToken) ?? 0) * 1000;
        const next: ActiveSession = {
          ...session,
          accessToken: refreshed.success.accessToken,
          accessTokenExpiresAtMs: jwtExpMs > 0 ? jwtExpMs : session.accessTokenExpiresAtMs,
          refreshToken: refreshed.success.refreshToken,
          offline: false,
        };
        yield* Ref.set(sessionRef, next);
        yield* saveRefreshToken(refreshed.success.refreshToken);
        yield* setState({
          _tag: "signedIn",
          account: { id: next.bootstrap.accountId, display: next.bootstrap.accountDisplay },
          orgId: next.tenantId,
          offline: false,
        });
        return next;
      }
      if (refreshed.failure) {
        yield* clearSession("expired");
        return null;
      }
      const offlineSession = { ...session, offline: true };
      yield* Ref.set(sessionRef, offlineSession);
      yield* setState({
        _tag: "signedIn",
        account: {
          id: session.bootstrap.accountId,
          display: session.bootstrap.accountDisplay,
        },
        orgId: session.tenantId,
        offline: true,
      });
      return offlineSession;
    }),
  );

  const currentAccess = Effect.fn("forge/auth.currentAccess")(function* (force: boolean) {
    const session = yield* Ref.get(sessionRef);
    if (session === null) return null;
    const stale =
      force ||
      (yield* Clock.currentTimeMillis) > session.accessTokenExpiresAtMs - BROKER_CACHE_MARGIN_MS;
    return (stale ? yield* refreshNow : session) as ActiveSession | null;
  });

  const switchOrg: Effect.Effect<void> = Effect.gen(function* () {
    const state = yield* SubscriptionRef.get(stateRef);
    if (state._tag !== "signedIn") return;
    const session = yield* currentAccess(false);
    if (session === null || !session.bootstrap.tenancyEnabled) return;
    const activeOrgsResult = yield* api.tenants(session.accessToken).pipe(Effect.result);
    if (activeOrgsResult._tag === "Failure") {
      if (isForgeAuthFailure(activeOrgsResult.failure)) {
        yield* clearSession("expired");
      }
      return;
    }
    const activeOrgs = activeOrgsResult.success.filter(
      (tenant) => tenant.status === "Active" || tenant.status === 1,
    );
    if (activeOrgs.length === 0) {
      yield* setState({ _tag: "blocked", reason: "no_org" });
      return;
    }
    const onlyOrg = activeOrgs.at(0);
    if (activeOrgs.length === 1 && onlyOrg !== undefined) {
      yield* installSession(
        { accessToken: session.accessToken, refreshToken: session.refreshToken },
        session.bootstrap,
        onlyOrg.id,
        session.offline,
      );
      return;
    }
    yield* setState({ _tag: "selectingOrg", orgs: activeOrgs });
  });

  // --- login flow --------------------------------------------------------------

  const closeActiveLogin = Effect.fn("forge/auth.closeActiveLogin")(function* (
    loginActive: ActiveLogin,
  ) {
    if (loginActive.loopback !== null) yield* loginActive.loopback.close;
    yield* Ref.set(loginRef, null);
  });

  const completeCallback = Effect.fn("forge/auth.completeCallback")(function* (
    params: URLSearchParams,
    loginActive: ActiveLogin,
  ) {
    const callbackState = params.get("state");
    if (callbackState === null || !constantTimeEqualString(callbackState, loginActive.state)) {
      return; // not our callback; keep waiting
    }
    yield* closeActiveLogin(loginActive);
    const code = params.get("code");
    if (params.get("error") === "access_denied" || code === null) {
      yield* setState({ _tag: "signedOut", reason: "denied" });
      return;
    }
    yield* setState({ _tag: "exchanging" });
    const exchanged = yield* api
      .exchangeCode({
        clientId: "forge-desktop",
        code,
        codeVerifier: loginActive.verifier,
        redirectUri: loginActive.redirectUri,
      })
      .pipe(Effect.result);
    if (exchanged._tag === "Failure") {
      yield* setState({ _tag: "signedOut", reason: "error" });
      return;
    }
    const bootstrap = yield* api.bootstrap(exchanged.success.accessToken).pipe(Effect.result);
    if (bootstrap._tag === "Failure") {
      yield* setState({ _tag: "signedOut", reason: "error" });
      return;
    }
    yield* finishOrgResolution(exchanged.success, bootstrap.success);
  });

  const login: Effect.Effect<void> = Effect.gen(function* () {
    const active = yield* Ref.get(loginRef);
    if (active !== null) {
      yield* closeActiveLogin(active);
    }
    const pkce = newPkce();
    const loopback = yield* startForgeLoopback().pipe(Effect.result);
    const activeLoopback = loopback._tag === "Success" ? loopback.success : null;
    const method: "loopback" | "customScheme" =
      activeLoopback === null ? "customScheme" : "loopback";
    const redirectUri = activeLoopback?.redirectUri ?? FORGE_PROTOCOL_CALLBACK_PREFIX;
    const callback = yield* Deferred.make<URLSearchParams>();
    const activeLogin: ActiveLogin = {
      redirectUri,
      state: pkce.state,
      verifier: pkce.verifier,
      loopback: activeLoopback,
      callback,
    };
    yield* Ref.set(loginRef, activeLogin);
    yield* setState({ _tag: "authorizing", method });
    yield* electronShell
      .openExternal(
        buildForgeAuthorizeUrl({
          webUrl,
          redirectUri,
          codeChallenge: pkce.challenge,
          state: pkce.state,
        }),
      )
      .pipe(Effect.ignore);
    const loopbackWait =
      activeLogin.loopback === null
        ? Effect.never
        : Effect.flatMap(activeLogin.loopback.awaitCallback, (received) =>
            completeCallback(received.searchParams, activeLogin),
          );
    const protocolWait = Effect.flatMap(Deferred.await(callback), (params) =>
      completeCallback(params, activeLogin),
    );
    const timeout = Effect.delay(
      Effect.gen(function* () {
        const stillPending = yield* Ref.get(loginRef);
        if (stillPending?.state === activeLogin.state) {
          yield* closeActiveLogin(activeLogin);
          yield* setState({ _tag: "signedOut", reason: "timeout" });
        }
      }),
      FORGE_LOGIN_TOTAL_TIMEOUT_MS,
    );
    yield* Effect.race(Effect.race(loopbackWait, protocolWait), timeout);
  }).pipe(Effect.ignoreCause);

  const cancelLogin: Effect.Effect<void> = Effect.gen(function* () {
    const activeLogin = yield* Ref.getAndSet(loginRef, null);
    if (activeLogin === null) return;
    if (activeLogin.loopback !== null) yield* activeLogin.loopback.close;
    yield* setState({ _tag: "signedOut", reason: "cancelled" });
  });

  const logout: Effect.Effect<void> = Effect.gen(function* () {
    yield* cancelLogin;
    const session = yield* Ref.get(sessionRef);
    if (session !== null) {
      yield* api.revoke(session.accessToken, session.bootstrap.sessionId).pipe(Effect.ignore);
    }
    yield* clearSession("logged_out");
  });

  const selectOrg = Effect.fn("forge/auth.selectOrg")(function* (orgId: string) {
    const state = yield* SubscriptionRef.get(stateRef);
    if (state._tag !== "selectingOrg" || !state.orgs.some((org) => org.id === orgId)) {
      return;
    }
    const session = yield* Ref.get(sessionRef);
    if (session === null) return;
    yield* installSession(
      { accessToken: session.accessToken, refreshToken: session.refreshToken },
      session.bootstrap,
      orgId,
      false,
    );
  });

  const handleProtocolUrl = Effect.fn("forge/auth.handleProtocolUrl")(function* (url: string) {
    if (!url.startsWith(FORGE_PROTOCOL_CALLBACK_PREFIX)) return false;
    const activeLogin = yield* Ref.get(loginRef);
    if (activeLogin === null) return false;
    const parsed = new URL(url);
    yield* Deferred.succeed(activeLogin.callback, parsed.searchParams);
    return true;
  });

  // --- broker surface -----------------------------------------------------------

  const brokerGet: Effect.Effect<ForgeBrokerResponse> = Effect.gen(function* () {
    const state = yield* SubscriptionRef.get(stateRef);
    if (state._tag === "blocked") return { ok: false, error: "blocked" };
    if (state._tag !== "signedIn") return { ok: false, error: "signed_out" };
    const session = yield* currentAccess(false);
    if (session === null) return { ok: false, error: "signed_out" };
    if (
      session.offline &&
      (yield* Clock.currentTimeMillis) > session.accessTokenExpiresAtMs - BROKER_CACHE_MARGIN_MS
    ) {
      return { ok: false, error: "offline" };
    }
    return {
      ok: true,
      accessToken: session.accessToken,
      tenantId: session.tenantId,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(session.accessTokenExpiresAtMs)),
    };
  });

  const brokerInvalidate = Effect.fn("forge/auth.brokerInvalidate")(function* (
    staleAccessToken: string,
  ) {
    const session = yield* Ref.get(sessionRef);
    if (session === null || session.accessToken !== staleAccessToken) return;
    yield* currentAccess(true);
  });

  const brokerLoginRequest: Effect.Effect<void> = Effect.gen(function* () {
    const state = yield* SubscriptionRef.get(stateRef);
    if (state._tag === "signedOut") yield* login;
  });

  // --- startup restore + refresh scheduler ------------------------------------

  const restore = Effect.gen(function* () {
    const refreshToken = yield* readRefreshToken;
    if (refreshToken === null) return;
    const refreshed = yield* api.refresh(refreshToken).pipe(
      Effect.mapError((error) => isForgeAuthFailure(error)),
      Effect.result,
    );
    if (refreshed._tag === "Failure") {
      if (refreshed.failure) {
        yield* clearPersistedFiles;
        return;
      }
      // Network down at startup: restore the persisted identity offline.
      const persisted = yield* readPersistedSession;
      if (persisted === null) return;
      yield* Ref.set(sessionRef, {
        accessToken: "",
        accessTokenExpiresAtMs: 0,
        refreshToken,
        bootstrap: {
          accountId: persisted.accountId,
          accountDisplay: persisted.accountDisplay,
          sessionId: persisted.sessionId,
          tenancyEnabled: persisted.tenancyEnabled,
        },
        tenantId: persisted.tenantId,
        offline: true,
      });
      yield* setState({
        _tag: "signedIn",
        account: { id: persisted.accountId, display: persisted.accountDisplay },
        orgId: persisted.tenantId,
        offline: true,
      });
      return;
    }
    const bootstrap = yield* api.bootstrap(refreshed.success.accessToken).pipe(Effect.result);
    if (bootstrap._tag === "Failure") {
      yield* clearPersistedFiles;
      return;
    }
    yield* finishOrgResolution(refreshed.success, bootstrap.success);
  }).pipe(Effect.ignoreCause);

  const scheduler = Effect.forever(
    Effect.delay(
      Effect.gen(function* () {
        const session = yield* Ref.get(sessionRef);
        if (session === null) return;
        if ((yield* Clock.currentTimeMillis) > session.accessTokenExpiresAtMs - REFRESH_MARGIN_MS) {
          yield* refreshNow;
        }
      }),
      REFRESH_TICK_MS,
    ),
  ).pipe(Effect.ignoreCause);

  yield* Effect.forkScoped(restore);
  yield* Effect.forkScoped(scheduler);

  // Pushed state for the renderer (spec WP3 SS5.3).
  const stateStream = SubscriptionRef.changes(stateRef);
  yield* Effect.forkScoped(
    Stream.runForEach(stateStream, (state) =>
      Effect.sync(() => {
        for (const window of Electron.BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) {
            window.webContents.send(FORGE_AUTH_STATE_CHANNEL, state);
          }
        }
      }),
    ),
  );

  // forge://auth/callback deep links (spec WP3 SS5.2 fallback). The handler
  // only touches this service's closures, so an empty context is enough.
  const emptyContext = yield* Effect.context<never>();
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    void Effect.runPromiseWith(emptyContext)(handleProtocolUrl(url))
      .then((consumed) => {
        if (consumed) event.preventDefault();
      })
      .catch(() => undefined);
  });

  return ForgeAuth.of({
    getState: SubscriptionRef.get(stateRef),
    stateChanges: stateStream,
    login: Effect.forkDetach(login).pipe(Effect.asVoid),
    cancelLogin,
    logout,
    selectOrg,
    switchOrg,
    handleProtocolUrl,
    brokerGet,
    brokerInvalidate,
    brokerLoginRequest,
  });
});

export const layer = Layer.effect(ForgeAuth, make);
