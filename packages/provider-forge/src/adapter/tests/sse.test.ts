import { describe, expect, it } from "vitest";

import { SseParser } from "../sse.js";

describe("SseParser", () => {
  it("parses the gateway framing (id, event, data)", () => {
    const events: unknown[] = [];
    const parser = new SseParser((event) => events.push(event));
    'id: 3f2a0c7e-1:4\nevent: text.delta\ndata: {"type":"text.delta","delta":"He"}\n\ndata: {"type":"text.delta","delta":"y"}\n\n'
      .split("\n")
      .forEach((line) => parser.pushLine(line));

    expect(events).toEqual([
      { id: "3f2a0c7e-1:4", event: "text.delta", data: '{"type":"text.delta","delta":"He"}' },
      { event: undefined, data: '{"type":"text.delta","delta":"y"}' },
    ]);
  });

  it("drops heartbeat comments and keeps the stream alive", () => {
    const events: unknown[] = [];
    const parser = new SseParser((event) => events.push(event));
    [": ping", "", 'data: {"type":"request.completed"}', ""].forEach((line) =>
      parser.pushLine(line),
    );
    expect(events).toHaveLength(1);
    expect((events[0] as { data: string }).data).toBe('{"type":"request.completed"}');
  });

  it("joins multi-line data with newlines", () => {
    const events: unknown[] = [];
    const parser = new SseParser((event) => events.push(event));
    ["data: line1", "data: line2", ""].forEach((line) => parser.pushLine(line));
    expect(events).toEqual([{ event: undefined, data: "line1\nline2" }]);
  });

  it("flushes a trailing event that lacks a final blank line", () => {
    const events: unknown[] = [];
    const parser = new SseParser((event) => events.push(event));
    ['data: {"type":"request.cancelled"}'].forEach((line) => parser.pushLine(line));
    expect(events).toHaveLength(0);
    parser.pushLine("");
    expect(events).toHaveLength(1);
  });
});
