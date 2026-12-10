// forge: the login gate (spec WP3 SS5.3). While the desktop main process
// reports anything but signedIn, the app is unreachable: no threads, no
// projects, no terminal, no settings. Tokens never cross this bridge.

import { useEffect, useState, type ReactNode } from "react";

export type ForgeSignedOutReason =
  | "cancelled"
  | "denied"
  | "timeout"
  | "expired"
  | "logged_out"
  | "loopback_unavailable"
  | "error";

export interface ForgeOrgOption {
  readonly id: string;
  readonly name: string;
}

export type ForgeAuthState =
  | { readonly _tag: "signedOut"; readonly reason?: ForgeSignedOutReason }
  | { readonly _tag: "authorizing"; readonly method: "loopback" | "customScheme" }
  | { readonly _tag: "exchanging" }
  | { readonly _tag: "selectingOrg"; readonly orgs: readonly ForgeOrgOption[] }
  | { readonly _tag: "blocked"; readonly reason: "no_org" }
  | {
      readonly _tag: "signedIn";
      readonly account: { readonly id: string; readonly display: string };
      readonly orgId: string | null;
      readonly offline: boolean;
    };

interface ForgeAuthBridge {
  getState(): Promise<ForgeAuthState>;
  onState(listener: (state: unknown) => void): () => void;
  login(): Promise<boolean>;
  cancel(): Promise<boolean>;
  selectOrg(orgId: string): Promise<boolean>;
  switchOrg(): Promise<boolean>;
  logout(): Promise<boolean>;
}

declare global {
  interface Window {
    forgeAuth?: ForgeAuthBridge;
  }
}

const reasons: Record<ForgeSignedOutReason, string> = {
  cancelled: "Sign-in was cancelled.",
  denied: "Sign-in was denied.",
  timeout: "Sign-in timed out. Try again.",
  expired: "Your session expired. Sign in again.",
  logged_out: "You have been signed out.",
  loopback_unavailable: "Continuing in the browser via the Forge link…",
  error: "Something went wrong signing in. Try again.",
};

function ForgeMark() {
  return (
    <div
      aria-hidden
      className="mx-auto mb-6 flex size-14 items-center justify-center rounded-2xl bg-[#FF5A1F] text-2xl font-bold text-white"
    >
      F
    </div>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-svh place-items-center bg-neutral-950 text-neutral-100">
      <div className="w-full max-w-sm rounded-2xl border border-neutral-800 bg-neutral-900 p-8 text-center shadow-xl">
        <ForgeMark />
        {children}
      </div>
    </div>
  );
}

const actionButton =
  "mt-4 w-full rounded-lg bg-[#FF5A1F] px-4 py-2 text-sm font-medium text-white transition hover:bg-[#ff6a33] focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60";
const ghostButton =
  "mt-2 w-full rounded-lg px-4 py-2 text-sm text-neutral-400 transition hover:text-neutral-100";

export function ForgeAuthGate({ children }: { readonly children: ReactNode }) {
  const bridge = typeof window === "undefined" ? undefined : window.forgeAuth;
  const [state, setState] = useState<ForgeAuthState | null>(null);

  useEffect(() => {
    if (bridge === undefined) return;
    let alive = true;
    bridge
      .getState()
      .then((current) => {
        if (alive) setState(current);
      })
      .catch(() => undefined);
    return bridge.onState((next) => {
      if (alive) setState(next as ForgeAuthState);
    });
  }, [bridge]);

  // Browser/dev-web has no desktop bridge: the gate only exists on desktop.
  if (bridge === undefined) return children;
  if (state === null) {
    return (
      <Shell>
        <p className="text-sm text-neutral-400">Starting Forge…</p>
      </Shell>
    );
  }

  switch (state._tag) {
    case "signedIn":
      return children;
    case "signedOut":
      return (
        <Shell>
          <h1 className="text-xl font-semibold">Sign in to Forge</h1>
          <p className="mt-2 text-sm text-neutral-400">
            {state.reason !== undefined ? reasons[state.reason] : "Connect to continue."}
          </p>
          <button type="button" className={actionButton} onClick={() => void bridge.login()}>
            Login with Forge
          </button>
        </Shell>
      );
    case "authorizing":
      return (
        <Shell>
          <h1 className="text-xl font-semibold">Finish signing in</h1>
          <p className="mt-2 text-sm text-neutral-400">
            {state.method === "customScheme"
              ? "Complete the sign-in in your browser; the Forge link brings you back."
              : "Complete the sign-in in your browser. Having trouble?"}
          </p>
          {state.method === "loopback" ? (
            <button
              type="button"
              className={ghostButton}
              onClick={() => void bridge.cancel().then(() => bridge.login())}
            >
              Try another way
            </button>
          ) : null}
          <button type="button" className={ghostButton} onClick={() => void bridge.cancel()}>
            Cancel
          </button>
        </Shell>
      );
    case "exchanging":
      return (
        <Shell>
          <p className="text-sm text-neutral-400">Signing you in…</p>
        </Shell>
      );
    case "selectingOrg":
      return (
        <Shell>
          <h1 className="text-xl font-semibold">Choose your organization</h1>
          <div className="mt-4 space-y-2 text-left">
            {state.orgs.map((org) => (
              <button
                key={org.id}
                type="button"
                className="w-full rounded-lg border border-neutral-700 px-4 py-2 text-left text-sm transition hover:border-[#FF5A1F]"
                onClick={() => void bridge.selectOrg(org.id)}
              >
                {org.name}
              </button>
            ))}
          </div>
        </Shell>
      );
    case "blocked":
      return (
        <Shell>
          <h1 className="text-xl font-semibold">No organization access</h1>
          <p className="mt-2 text-sm text-neutral-400">
            This account is not a member of any active organization. Ask an admin for an
            invitation, then sign in again.
          </p>
          <button type="button" className={ghostButton} onClick={() => void bridge.logout()}>
            Sign out
          </button>
        </Shell>
      );
  }
}
