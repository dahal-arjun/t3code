import { T } from "gt-react";

import { Button } from "../components/ui/button";
import { useForgeAuthState } from "./forgeAuthStore";

/** forge: the desktop's single account card; org changes reopen the login gate's picker. */
export function ForgeAccountCard() {
  const state = useForgeAuthState();
  const bridge = typeof window === "undefined" ? undefined : window.forgeAuth;
  if (state?._tag !== "signedIn" || bridge === undefined) return null;

  return (
    <div className="mb-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">
            <T>Forge account</T>
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {state.account?.display ?? "Forge"}
          </div>
        </div>
        {typeof bridge.switchOrg === "function" ? (
          <Button size="xs" variant="outline" onClick={() => void bridge.switchOrg()}>
            <T>Switch organization</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
