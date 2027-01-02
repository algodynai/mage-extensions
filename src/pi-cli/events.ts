import { z } from "zod";
import type { ModelUsage, RuntimeRunParams, StreamEvent } from "../local-cli/runtime.js";
import type { UntimedHistoryEvent } from "../local-cli/turn.js";

const content = z.object({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
});
const num = z.number().finite().nonnegative();
// Same shape as Pi's own usage. A bad shape must not drop the whole message_end.
const usage = z.object({
  input: num, output: num, cacheRead: num, cacheWrite: num, totalTokens: num,
  cost: z.object({ input: num, output: num, total: num }).optional().catch(undefined),
}).optional().catch(undefined);
const toolIdentity = { toolCallId: z.string(), toolName: z.string() };
const output = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_start"), message: z.object({ role: z.literal("assistant") }) }),
  z.object({
    type: z.literal("message_update"),
    assistantMessageEvent: z.object({
      type: z.enum(["text_delta", "thinking_delta"]),
      contentIndex: z.number(),
      delta: z.string(),
    }),
  }),
  z.object({
    type: z.literal("message_end"),
    message: z.object({
      role: z.literal("assistant"),
      content: z.array(content),
      provider: z.string(),
      model: z.string(),
      stopReason: z.string(),
      errorMessage: z.string().optional(),
      usage,
    }),
  }),
  z.object({ type: z.literal("tool_execution_start"), ...toolIdentity, args: z.unknown() }),
  z.object({
    type: z.literal("tool_execution_end"),
    ...toolIdentity,
    result: z.object({ content: z.array(content) }),
    isError: z.boolean(),
  }),
  z.object({ type: z.literal("agent_settled") }),
]);


export class PiTurn {
  failure?: { message?: string };
  private lastText = "";
  private partialText?: string;
  private readonly streamed = new Set<number>();
  private settled = false;

  /** Stream ends that can be the start of the token. Line redaction cannot see a split token. */
  private readonly held = { text: "", thinking: "" };

  constructor(private readonly params: RuntimeRunParams, private readonly token?: string) {}

  get text() {
    const text = this.partialText === undefined ? this.lastText : this.partialText + this.held.text;
    // Text blocks join here, so a token split between them is whole again.
    return this.token ? text.replaceAll(this.token, "[REDACTED]") : text;
  }

  /** The gateway sends the events of its own MCP calls, so only the history gets them here. */
  private stream(event: StreamEvent & ({ toolName: string } | { name: string })) {
    const name = "toolName" in event ? event.toolName : event.name;
    if (!this.token || !name.startsWith("mcp__mage__")) this.params.onEvent(event);
  }

  private history(event: UntimedHistoryEvent) {
    this.params.onHistoryEvent({ ...event, timestamp: Date.now() });
  }

  private emit(type: "text" | "thinking", data: string) {
    this.params.onEvent({ type, data });
    this.history({ type: type === "text" ? "assistant_text" : "assistant_thinking", text: data });
  }

  private delta(type: "text" | "thinking", delta: string) {
    let data = this.held[type] + delta;
    let keep = 0;
    if (this.token) {
      data = data.replaceAll(this.token, "[REDACTED]");
      keep = Math.min(data.length, this.token.length - 1);
      while (keep && !this.token.startsWith(data.slice(-keep))) keep--;
    }
    this.held[type] = data.slice(data.length - keep);
    this.output(type, data.slice(0, data.length - keep));
  }

  private release() {
    for (const type of ["thinking", "text"] as const) {
      const data = this.held[type];
      this.held[type] = "";
      this.output(type, data);
    }
  }

  private output(type: "text" | "thinking", data: string) {
    if (!data) return;
    if (type === "text") this.partialText = (this.partialText ?? "") + data;
    this.emit(type, data);
  }

  accept(value: unknown) {
    if (this.params.abortSignal.aborted) return;
    const parsed = output.safeParse(value);
    if (!parsed.success) return;
    const event = parsed.data;
    switch (event.type) {
      case "message_start":
        this.partialText = "";
        this.streamed.clear();
        break;
      case "message_update": {
        const { type, contentIndex, delta } = event.assistantMessageEvent;
        if (!delta) break;
        this.streamed.add(contentIndex);
        this.delta(type === "text_delta" ? "text" : "thinking", delta);
        break;
      }
      case "message_end": {
        this.release();
        const { content, provider, model, stopReason, errorMessage, usage } = event.message;
        this.failure = stopReason === "error" ? { message: errorMessage } : undefined;
        this.lastText = content.flatMap((block) => block.type === "text" ? block.text ?? [] : []).join("");
        this.partialText = undefined;
        for (const [index, block] of content.entries()) {
          if (this.streamed.has(index)) continue;
          if (block.type === "text" && block.text) this.emit("text", block.text);
          if (block.type === "thinking" && block.thinking) this.emit("thinking", block.thinking);
        }
        this.streamed.clear();
        // One meta per model call: the gateway keeps the last usage, as for native Pi.
        const callUsage: ModelUsage | undefined = stopReason === "error" ? undefined : usage;
        this.history({ type: "meta", provider, model, stopReason, usage: callUsage });
        break;
      }
      case "tool_execution_start": {
        const { toolCallId: id, toolName: name, args } = event;
        this.stream({ type: "tool_start", toolName: name });
        this.stream({ type: "tool_call", id, name, arguments: args });
        this.history({ type: "tool_call", id, name, args });
        break;
      }
      case "tool_execution_end": {
        const { toolCallId: id, toolName: name, result, isError } = event;
        const content = result.content.flatMap((block) => block.text ?? []).join("\n");
        this.stream({ type: "tool_end", toolName: name, isError });
        this.stream({ type: "tool_result", id, name, content, isError });
        this.history({ type: "tool_result", id, name, content, isError });
        break;
      }
      case "agent_settled":
        if (!this.settled) this.history({ type: "turn_end" });
        this.settled = true;
        break;
    }
  }
}
