import { describe, expect, it } from "vitest";

import { encodeMessage, ErrorCodes, NdjsonDecoder, type JsonRpcMessage } from "../jsonrpc.js";

function decode(input: string): { messages: JsonRpcMessage[]; parseErrors: number } {
  const messages: JsonRpcMessage[] = [];
  let parseErrors = 0;
  const decoder = new NdjsonDecoder(
    (message) => messages.push(message),
    () => parseErrors++,
  );
  // Feed in awkward chunk sizes to exercise the incremental buffer.
  for (let index = 0; index < input.length; index += 7) {
    decoder.push(input.slice(index, index + 7));
  }
  return { messages, parseErrors };
}

describe("NdjsonDecoder", () => {
  it("decodes requests, notifications and responses across chunk boundaries", () => {
    const input = [
      encodeMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1 },
      }),
      encodeMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }),
      encodeMessage({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }),
    ].join("");
    const { messages, parseErrors } = decode(input);
    expect(parseErrors).toBe(0);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ method: "initialize", id: 1 });
    expect(messages[1]).toMatchObject({ method: "session/cancel" });
    expect(messages[2]).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  });

  it("ignores blank lines and reports invalid JSON without throwing", () => {
    const { messages, parseErrors } = decode(
      '\n\n{not json}\n{"jsonrpc":"2.0","id":2,"method":"shutdown"}\n',
    );
    expect(parseErrors).toBe(1);
    expect(messages).toHaveLength(1);
  });

  it("reports non-JSON-RPC objects as invalid requests", () => {
    const { messages, parseErrors } = decode('{"hello":"world"}\n');
    expect(parseErrors).toBe(1);
    expect(messages).toHaveLength(0);
  });
});

describe("error codes", () => {
  it("matches the ACP reserved codes", () => {
    expect(ErrorCodes.authRequired).toBe(-32000);
    expect(ErrorCodes.resourceNotFound).toBe(-32002);
    expect(ErrorCodes.cancelled).toBe(-32800);
  });
});
