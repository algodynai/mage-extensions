import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createAntigravityExtension } from "../../antigravity/index.js";
import { createClaudeCodeExtension } from "../../claude-code/index.js";
import { createCodexExtension } from "../../codex/index.js";
import { createGrokExtension } from "../../grok/index.js";
import { createOpenCodeExtension } from "../../opencode/index.js";
import type { RuntimeRunParams } from "../runtime.js";

describe.each([
  createAntigravityExtension, createClaudeCodeExtension, createCodexExtension,
  createGrokExtension, createOpenCodeExtension,
])("%o with an agent path", (create) => {
  test("does not read the global config", async () => {
    const extension = create();
    const getConfig = vi.fn(() => { throw new Error("global config read"); });
    await extension.start({ getConfig });
    const [runtime] = extension.getRuntimes();
    const agentWith = (path: string) => ({ model: { model: "default" }, extensions: { [runtime.id]: { path } } });

    expect(runtime.validateAgentConfig(agentWith(process.execPath))).toEqual({ valid: true, errors: [] });
    const missing = join(import.meta.dirname, "missing-cli");
    const params: RuntimeRunParams = {
      agent: agentWith(missing),
      workspaceDir: import.meta.dirname,
      message: "Say hello.",
      abortSignal: new AbortController().signal,
      host: {
        sessionMeta: { read: async () => undefined, write: async () => {} },
        systemPrompt: async () => ({ text: "System instructions" }),
        normalizeAttachments: async (files) => files,
      },
      onEvent: () => {},
      onHistoryEvent: () => {},
    };
    await expect(runtime.run(params)).rejects.toThrow(`is not installed (looked in: extensions.${runtime.id}.path ${missing})`);
    expect(getConfig).not.toHaveBeenCalled();
  });
});
