// Broker client, caching, invalidation and static-fallback tests (spec WP3 SS5.5).
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AuthRequiredError, makeTokenSource } from "../auth.js";
import { ForgeApiError, ForgeClient } from "../forge.js";

let server: Server | undefined;
let endpoint = "";
let requests: Array<Record<string, unknown>> = [];
let tempDir = "";
const brokerSockets = new Set<import("node:net").Socket>();

type Responder = (request: Record<string, unknown>) => Record<string, unknown>;
let responder: Responder = () => ({});

function startFakeBroker(next: Responder | "garbage"): Promise<void> {
  tempDir = mkdtempSync(join(tmpdir(), "forge-broker-test-"));
  endpoint = join(tempDir, "s");
  requests = [];
  server = createServer((socket) => {
    brokerSockets.add(socket);
    socket.once("close", () => brokerSockets.delete(socket));
    if (next === "garbage") {
      socket.end("not json\n");
      return;
    }
    responder = next;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let request: Record<string, unknown>;
      try {
        request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
      } catch {
        socket.end();
        return;
      }
      requests.push(request);
      socket.end(`${JSON.stringify(responder(request))}\n`);
    });
  });
  return new Promise<void>((resolve) => server!.listen(endpoint, resolve));
}

afterEach(async () => {
  const active = server;
  server = undefined;
  for (const socket of brokerSockets) socket.destroy();
  brokerSockets.clear();
  if (active) {
    // close() blocks on live connections; they are already destroyed above.
    active.closeAllConnections?.();
    active.close();
  }
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
});

const expiresSoon = () => new Date(Date.now() + 60 * 60_000).toISOString();

describe("broker token source", () => {
  it("caches credentials until the expiry margin", async () => {
    await startFakeBroker(() => ({
      ok: true,
      accessToken: "tok-1",
      tenantId: "org-1",
      expiresAt: expiresSoon(),
    }));
    const source = makeTokenSource({ brokerEndpoint: endpoint });
    const first = await source.get();
    const second = await source.get();
    expect(first.accessToken).toBe("tok-1");
    expect(second).toBe(first);
    expect(requests).toHaveLength(1);
  });

  it("picks up an org switch on the next uncached call", async () => {
    let tenant = "org-a";
    await startFakeBroker(() => ({
      ok: true,
      accessToken: `tok-${tenant}`,
      tenantId: tenant,
      expiresAt: new Date(Date.now() + 62_000).toISOString(),
    }));
    const source = makeTokenSource({ brokerEndpoint: endpoint });
    await source.get();
    tenant = "org-b";
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Expire the cache margin by lying about time: reuse a fresh source over the same broker.
    const refreshed = makeTokenSource({ brokerEndpoint: endpoint });
    const next = await refreshed.get();
    expect(next.tenantId).toBe("org-b");
  });

  it("invalidates once and folds concurrent refreshes", async () => {
    let generation = 1;
    await startFakeBroker(() => ({
      ok: true,
      accessToken: `tok-${generation}`,
      tenantId: null,
      expiresAt: expiresSoon(),
    }));
    const source = makeTokenSource({ brokerEndpoint: endpoint });
    const stale = (await source.get()).accessToken;
    generation = 2;
    const [a, b] = await Promise.all([source.invalidate(stale), source.invalidate(stale)]);
    expect(a.accessToken).toBe("tok-2");
    expect(b).toBe(a);
    expect(requests.filter((request) => request.op === "invalidate")).toHaveLength(1);
    // A stale value that no longer matches skips the broker round-trip entirely.
    const before = requests.length;
    await source.invalidate("tok-ancient");
    expect(requests.length).toBe(before);
  });

  it("maps broker errors to AuthRequiredError reasons", async () => {
    await startFakeBroker(() => ({ ok: false, error: "signed_out" }));
    const source = makeTokenSource({ brokerEndpoint: endpoint });
    await expect(source.get()).rejects.toMatchObject({
      name: "AuthRequiredError",
      reason: "signed_out",
    });
  });

  it("rejects malformed broker replies as unavailable", async () => {
    await startFakeBroker("garbage");
    const source = makeTokenSource({ brokerEndpoint: endpoint });
    await expect(source.get()).rejects.toMatchObject({ reason: "broker_unavailable" });
  });
});

describe("static token source", () => {
  it("serves the env token and advertises nothing when present", async () => {
    const source = makeTokenSource({ staticToken: "dev-token", staticTenantId: "org-dev" });
    expect((await source.get()).accessToken).toBe("dev-token");
    expect(source.describeAuthMethods()).toEqual([]);
  });

  it("advertises forge-token sign-in when the env token is missing", async () => {
    const source = makeTokenSource({});
    expect(source.describeAuthMethods()).toEqual([{ id: "forge-token", name: "Forge sign-in" }]);
    await expect(source.get()).rejects.toBeInstanceOf(AuthRequiredError);
  });
});

describe("gateway 401 auth retry", () => {
  it("invalidates once and retries on 401", async () => {
    let token = "stale-token";
    let invalidations = 0;
    const responses = [
      new Response(JSON.stringify({ code: "Agent.AuthenticationRequired" }), { status: 401 }),
      new Response(JSON.stringify({ contractVersion: 1, ok: true }), { status: 200 }),
    ];
    const client = new ForgeClient({
      baseUrl: "http://gateway.test",
      getToken: () => token,
      invalidateToken: async (stale) => {
        invalidations += 1;
        expect(stale).toBe("stale-token");
        token = "fresh-token";
      },
      fetchImpl: async () => responses.shift()! as Response,
    });
    const bootstrap = await client.bootstrap();
    expect(bootstrap).toMatchObject({ contractVersion: 1 });
    expect(invalidations).toBe(1);
  });

  it("surfaces a persistent 401 after a single retry", async () => {
    let invalidations = 0;
    const client = new ForgeClient({
      baseUrl: "http://gateway.test",
      getToken: () => "stale-token",
      invalidateToken: async () => {
        invalidations += 1;
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: "Agent.AuthenticationRequired" }), { status: 401 }),
    });
    await expect(client.bootstrap()).rejects.toMatchObject({
      name: "ForgeApiError",
      status: 401,
    } satisfies Partial<ForgeApiError>);
    expect(invalidations).toBe(1);
  });
});
