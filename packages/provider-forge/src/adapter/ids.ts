import { createHash } from "node:crypto";

// RFC 4122 v5 (SHA-1, name-based) with a fixed adapter namespace. Used to derive a
// stable workspaceRootId per cwd, so the gateway sees one root id per workspace.
const Namespace = "6f1a2c34-8f5e-4a7b-9c2d-3e4f5a6b7c8d";

export function uuidV5(name: string): string {
  const namespaceBytes = Buffer.from(Namespace.replace(/-/g, ""), "hex");
  const hash = createHash("sha1").update(namespaceBytes).update(name, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
