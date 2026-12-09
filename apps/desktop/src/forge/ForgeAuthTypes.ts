// forge: Forge session state machine in the desktop main process (spec WP3 §5.2).
// Sent to the renderer over window.forgeAuth and answered to the token broker.

export type ForgeSignedOutReason =
  | "cancelled"
  | "denied"
  | "timeout"
  | "expired"
  | "logged_out"
  | "loopback_unavailable"
  | "error";

export interface ForgeAccount {
  readonly id: string;
  readonly display: string;
}

export interface ForgeOrg {
  readonly id: string;
  readonly name: string;
}

export type ForgeAuthState =
  | { readonly _tag: "signedOut"; readonly reason?: ForgeSignedOutReason }
  | { readonly _tag: "authorizing"; readonly method: "loopback" | "customScheme" }
  | { readonly _tag: "exchanging" }
  | { readonly _tag: "selectingOrg"; readonly orgs: readonly ForgeOrg[] }
  | { readonly _tag: "blocked"; readonly reason: "no_org" }
  | {
      readonly _tag: "signedIn";
      readonly account: ForgeAccount;
      readonly orgId: string | null;
      readonly offline: boolean;
    };

export const initialForgeAuthState: ForgeAuthState = { _tag: "signedOut" };

// Token broker wire protocol (NDJSON, one request/response per connection).
// Keep in sync with packages/provider-forge/src/adapter/auth.ts.
export type ForgeBrokerRequest =
  | { readonly version: 1; readonly op: "get" }
  | { readonly version: 1; readonly op: "invalidate"; readonly stale: string }
  | { readonly version: 1; readonly op: "login" };

export type ForgeBrokerResponse =
  | {
      readonly ok: true;
      readonly accessToken: string;
      readonly tenantId: string | null;
      readonly expiresAt: string;
    }
  | { readonly ok: false; readonly error: "signed_out" | "offline" | "blocked" };
