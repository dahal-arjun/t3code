// What gets resent to the model on every invocation, kept small without losing what matters.
//
// Every invocation resends the whole conversation, so its size is paid again on each call.
// Two rules keep it down while keeping the provider's prompt cache useful (the cache only
// helps while the start of the request stays byte-identical):
//  - Earlier turns come back as a short history: each exchange's user text and final answer,
//    never their tool chains. It only grows at the end, so its prefix stays cached.
//  - Old tool outputs are compacted only once the conversation passes a size budget, oldest
//    first, so small turns are never rewritten.

import type { AgentMessage, ToolMessage } from "./contracts.js";

/** Exchanges (user text + final answer) kept from earlier turns. */
export const HistoryExchanges = 4;
/** Each history message is cut to this many bytes. */
export const HistoryMessageBytes = 4096;
/** Tool outputs are compacted once the conversation's tool text passes this many bytes. */
export const ToolTextBudgetBytes = 96 * 1024;
/** The newest tool outputs are always sent in full. */
export const RecentToolMessages = 4;
/** A compacted tool output keeps this many bytes from its start and its end. */
export const CompactedEdgeBytes = 1024;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/** Cuts text to at most `limit` UTF-8 bytes (never splitting a character), marking the cut. */
export function clip(text: string, limit: number): string {
  if (byteLength(text) <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && byteLength(text.slice(0, end)) > limit - 16) end -= 1;
  return `${text.slice(0, end)}\n[…cut]`;
}

/** Keeps the start and end of text, dropping the middle. */
export function headAndTail(text: string, edgeBytes: number): string {
  if (byteLength(text) <= edgeBytes * 2 + 64) return text;
  let head = edgeBytes;
  while (head > 0 && byteLength(text.slice(0, head)) > edgeBytes) head -= 1;
  let tail = text.length - edgeBytes;
  while (tail < text.length && byteLength(text.slice(tail)) > edgeBytes) tail += 1;
  const dropped = byteLength(text.slice(head, tail));
  return `${text.slice(0, head)}\n[… ${dropped} bytes of older output omitted …]\n${text.slice(tail)}`;
}

/** Appends one finished exchange to the history and keeps the last HistoryExchanges. */
export function recordExchange(
  history: AgentMessage[],
  userText: string,
  answer: string,
): AgentMessage[] {
  if (userText.trim() === "" || answer.trim() === "") return history;
  const next: AgentMessage[] = [
    ...history,
    { role: "user", content: clip(userText, HistoryMessageBytes) },
    { role: "assistant", content: clip(answer, HistoryMessageBytes), toolCalls: [] },
  ];
  return next.slice(-HistoryExchanges * 2);
}

/**
 * Compacts older tool outputs, oldest first, until the tool text fits the budget.
 * Returns the same array when nothing needs compacting, so the request stays identical.
 */
export function compactToolOutputs(messages: AgentMessage[]): AgentMessage[] {
  const toolIndexes = messages.flatMap((message, index) => (message.role === "tool" ? [index] : []));
  let total = toolIndexes.reduce(
    (sum, index) => sum + byteLength((messages[index] as ToolMessage).result.text),
    0,
  );
  if (total <= ToolTextBudgetBytes) return messages;

  const compacted = [...messages];
  for (const index of toolIndexes.slice(0, -RecentToolMessages)) {
    if (total <= ToolTextBudgetBytes) break;
    const message = compacted[index] as ToolMessage;
    const shorter = headAndTail(message.result.text, CompactedEdgeBytes);
    if (shorter === message.result.text) continue;
    total -= byteLength(message.result.text) - byteLength(shorter);
    compacted[index] = { ...message, result: { ...message.result, text: shorter, truncated: true } };
  }
  return compacted;
}
