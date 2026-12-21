import { describe, expect, it } from "vitest";

import type { AgentMessage, ToolMessage } from "../contracts.js";
import {
  compactToolOutputs,
  HistoryExchanges,
  recordExchange,
  RecentToolMessages,
  ToolTextBudgetBytes,
} from "../context.js";

const tool = (id: string, text: string): ToolMessage => ({
  role: "tool",
  toolCallId: id,
  result: { status: "success", text, truncated: false, paths: [], path: null, sha256: null, editorVersion: null },
});

describe("compactToolOutputs", () => {
  it("leaves a conversation under the budget untouched", () => {
    const messages: AgentMessage[] = [{ role: "user", content: "hi" }, tool("a", "x".repeat(1000))];
    expect(compactToolOutputs(messages)).toBe(messages);
  });

  it("compacts the oldest outputs first and keeps the recent ones whole", () => {
    const big = "y".repeat(40 * 1024);
    const messages: AgentMessage[] = [
      { role: "user", content: "hi" },
      ...Array.from({ length: RecentToolMessages + 3 }, (_, i) => tool(`t${i}`, big)),
    ];
    const result = compactToolOutputs(messages);
    const texts = result.flatMap((m) => (m.role === "tool" ? [m.result.text] : []));
    expect((result[1] as ToolMessage).result.truncated).toBe(true);
    expect(texts.slice(-RecentToolMessages).every((t) => t === big)).toBe(true);
    expect(texts[0]).toContain("omitted");
    expect(texts.join("").length).toBeLessThan(ToolTextBudgetBytes + RecentToolMessages * big.length);
  });
});

describe("recordExchange", () => {
  it("keeps only the last exchanges", () => {
    let history: AgentMessage[] = [];
    for (let i = 0; i < HistoryExchanges + 2; i += 1) history = recordExchange(history, `q${i}`, `a${i}`);
    expect(history).toHaveLength(HistoryExchanges * 2);
    expect(history[0]).toEqual({ role: "user", content: "q2" });
  });

  it("skips an exchange without an answer", () => {
    expect(recordExchange([], "q", " ")).toEqual([]);
  });
});

describe("truncate", () => {
  it("keeps the marker and multi-byte text inside the byte limit", async () => {
    const { truncate } = await import("../tools.js");
    for (const text of ["a".repeat(100), "é".repeat(100), "😀".repeat(100)]) {
      const result = truncate(text, 64);
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(64);
      expect(result.text).not.toContain("\uFFFD");
    }
  });
});
