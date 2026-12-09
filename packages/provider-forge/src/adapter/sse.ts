// Server-sent events parser for the Forge gateway's inference stream
// (framing produced by Web.Api/Endpoints/Agent/AgentSseWriter.cs).
// Comments (": ping") are heartbeats and are dropped.

export interface SseEvent {
  id?: string;
  event?: string;
  data: string;
}

export class SseParser {
  private eventName: string | undefined;
  private eventId: string | undefined;
  private dataLines: string[] = [];

  constructor(private readonly onEvent: (event: SseEvent) => void) {}

  /** Feed one line of the stream (without the trailing newline). */
  pushLine(line: string): void {
    if (line === "") {
      this.flush();
      return;
    }
    if (line.startsWith(":")) return; // comment / heartbeat
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        this.eventName = value;
        break;
      case "id":
        this.eventId = value;
        break;
      case "data":
        this.dataLines.push(value);
        break;
      // "retry" and unknown fields are ignored per the SSE spec
    }
  }

  private flush(): void {
    if (this.dataLines.length === 0 && this.eventName === undefined && this.eventId === undefined)
      return;
    const event: SseEvent = {
      data: this.dataLines.join("\n"),
    };
    if (this.eventName !== undefined) event.event = this.eventName;
    if (this.eventId !== undefined) event.id = this.eventId;
    this.eventName = undefined;
    this.eventId = undefined;
    this.dataLines = [];
    this.onEvent(event);
  }
}
