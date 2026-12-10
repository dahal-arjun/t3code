// forge: read-only view of the desktop bridge's auth state for the web shell.
// The Forge login gate owns writes; other components use this store to react
// to sign-in transitions (e.g. re-probing the provider catalog after login).

import { useSyncExternalStore } from "react";

interface ForgeAuthBridge {
  getState(): Promise<unknown>;
  onState(listener: (state: unknown) => void): () => void;
}

/** The bridge's `_tag` verbatim, including transitional states such as `authorizing`. */
export type ForgeAuthTag = string | null;

export interface ForgeAuthStateView {
  readonly _tag: string;
  readonly account?: { readonly display: string };
  readonly orgId?: string | null;
}

function bridge(): ForgeAuthBridge | undefined {
  return (window as unknown as { forgeAuth?: ForgeAuthBridge }).forgeAuth;
}

let cachedState: ForgeAuthStateView | null = null;
let cachedTag: ForgeAuthTag = null;
const listeners = new Set<() => void>();
let subscribed = false;
let receivedPush = false;

function update(state: unknown): void {
  const view =
    state !== null && typeof state === "object" ? (state as ForgeAuthStateView) : null;
  cachedState = view;
  cachedTag = typeof view?._tag === "string" ? view._tag : null;
  for (const listener of listeners) listener();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  if (!subscribed) {
    const active = bridge();
    if (active !== undefined) {
      subscribed = true;
      // A pushed state is newer than the initial read; do not let a slow
      // getState() overwrite it with a stale signed-out snapshot.
      void active
        .getState()
        .then((state) => {
          if (!receivedPush) update(state);
        })
        .catch(() => undefined);
      active.onState((state) => {
        receivedPush = true;
        update(state);
      });
    }
  }
  return () => {
    listeners.delete(onChange);
  };
}

function getSnapshot(): ForgeAuthTag {
  return cachedTag;
}

export function useForgeAuthTag(): ForgeAuthTag {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

export function useForgeAuthState(): ForgeAuthStateView | null {
  return useSyncExternalStore(
    subscribe,
    () => cachedState,
    () => null,
  );
}