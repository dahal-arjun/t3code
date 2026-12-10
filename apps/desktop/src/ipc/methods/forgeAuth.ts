// forge: renderer-facing bridge for the Forge session (spec WP3 SS5.3).
// window.forgeAuth never sees a token — only the state machine.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../DesktopIpc.ts";
import {
  FORGE_AUTH_GET_STATE_CHANNEL,
  FORGE_AUTH_LOGIN_CHANNEL,
  FORGE_AUTH_CANCEL_LOGIN_CHANNEL,
  FORGE_AUTH_SELECT_ORG_CHANNEL,
  FORGE_AUTH_SWITCH_ORG_CHANNEL,
  FORGE_AUTH_LOGOUT_CHANNEL,
} from "../channels.ts";
import { ForgeAuth } from "../../forge/ForgeAuth.ts";

export const forgeAuthGetState = DesktopIpc.makeIpcMethod({
  channel: FORGE_AUTH_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Unknown,
  handler: Effect.fn("desktop.ipc.forgeAuth.getState")(function* () {
    const auth = yield* ForgeAuth;
    return yield* auth.getState;
  }),
});

export const forgeAuthLogin = DesktopIpc.makeIpcMethod({
  channel: FORGE_AUTH_LOGIN_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.forgeAuth.login")(function* () {
    const auth = yield* ForgeAuth;
    yield* auth.login;
    return true;
  }),
});

export const forgeAuthCancelLogin = DesktopIpc.makeIpcMethod({
  channel: FORGE_AUTH_CANCEL_LOGIN_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.forgeAuth.cancelLogin")(function* () {
    const auth = yield* ForgeAuth;
    yield* auth.cancelLogin;
    return true;
  }),
});

export const forgeAuthSelectOrg = DesktopIpc.makeIpcMethod({
  channel: FORGE_AUTH_SELECT_ORG_CHANNEL,
  payload: Schema.Struct({ orgId: Schema.String }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.forgeAuth.selectOrg")(function* (input: { readonly orgId: string }) {
    const auth = yield* ForgeAuth;
    yield* auth.selectOrg(input.orgId);
    return true;
  }),
});

export const forgeAuthSwitchOrg = DesktopIpc.makeIpcMethod({
  channel: FORGE_AUTH_SWITCH_ORG_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.forgeAuth.switchOrg")(function* () {
    const auth = yield* ForgeAuth;
    yield* auth.switchOrg;
    return true;
  }),
});

export const forgeAuthLogout = DesktopIpc.makeIpcMethod({
  channel: FORGE_AUTH_LOGOUT_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.forgeAuth.logout")(function* () {
    const auth = yield* ForgeAuth;
    yield* auth.logout;
    return true;
  }),
});
