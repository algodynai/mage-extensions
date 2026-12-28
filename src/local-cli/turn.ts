import type { HistoryEvent, RuntimeRunParams } from "./runtime.js";

export type UntimedHistoryEvent<T = HistoryEvent> = T extends HistoryEvent ? Omit<T, "timestamp"> : never;

export function formatTurnInput(params: RuntimeRunParams, attachments: { path: string }[]) {
  let input = params.message;
  if (attachments.length) input += "\n\nAttached files:\n" + attachments.map(({ path }) => `- ${path}`).join("\n");
  if (params.nudge) input += `\n\n${params.nudge}`;
  return input;
}

/** Records the history events that open every turn. */
export function recordTurnStart(params: RuntimeRunParams, systemPrompt: { text: string; renderedContext?: string }) {
  const record = (event: UntimedHistoryEvent) => params.onHistoryEvent({ ...event, timestamp: Date.now() });
  const { text, renderedContext } = systemPrompt;
  record({ type: "user", text: params.message, attachments: params.attachments });
  record({ type: "system_prompt", text });
  if (renderedContext !== undefined) record({ type: "system_context", context: params.context, rendered: renderedContext });
}

export function stderrTail(stderr: string) {
  return stderr.trim().split(/\r?\n/).slice(-5).join("\n");
}

/** Describes how a CLI process ended, for when it reported nothing else. */
export function exitReason(diagnostics: { code?: number | null; errorCode?: string } | undefined) {
  return diagnostics?.errorCode
    || (diagnostics?.code == null ? "process terminated" : `exit code ${diagnostics.code}`);
}
