import { z } from "zod";
import { probe, runCli } from "../local-cli/process.js";
import type { RuntimeModel } from "../local-cli/runtime.js";
import { startAppServer } from "./app-server.js";
import { runCodex, steerCodex } from "./run.js";
import { defineCliRuntime, type CliRuntime } from "../local-cli/runtime-extension.js";

const id = "codex";
const displayName = "Codex";
const loginCommand = "codex login";
const modelPageSchema = z.object({
  data: z.array(z.object({ model: z.string(), displayName: z.string(), hidden: z.boolean().optional() })),
  nextCursor: z.string().nullish(),
});

export function createCodexExtension() {
  return defineCliRuntime({
    id,
    displayName,
    command: id,
    description: "Run an agent on the Codex CLI installed on this device",
  }, (cli) => ({
    capabilities: { queueWhileStreaming: false, steering: true, interrupt: false, toolEvents: true, fullHistory: true, fixedInstructions: true },
    steer: steerCodex,
    resolveDisplayModel: (agent) => ({ provider: id, model: agent.model?.model ?? "default" }),
    async status() {
      const signal = AbortSignal.timeout(4000);
      const binary = await cli.findCli();
      if (!binary) return { installed: false, loginCommand };
      const [versionResult, auth] = await Promise.all([
        runCli(binary, ["--version"], { signal }),
        runCli(binary, ["login", "status"], { signal }),
      ]);
      const version = versionResult.code === 0 ? versionResult.stdout.match(/^\s*codex-cli\s+(\S+)/)?.[1] : undefined;
      const signedIn = auth.code === 0 ? true
        : auth.code !== null && /not logged in/i.test(auth.stderr) ? false : undefined;
      return {
        installed: true, binaryPath: binary.path, loginCommand,
        ...(version ? { version } : {}),
        ...(signedIn === undefined ? {} : { signedIn }),
      };
    },
    async listModels() {
      const defaults: RuntimeModel[] = [{ id: "default", label: "CLI default" }];
      return await probe(5000, async (signal) => {
        const binary = await cli.findCli();
        if (!binary || signal.aborted) return defaults;
        const server = startAppServer(binary, {});
        signal.addEventListener("abort", server.terminate, { once: true });
        try {
          await server.initialize();
          const models = new Map(defaults.map((model) => [model.id, model]));
          let cursor: string | null | undefined;
          do {
            const page = modelPageSchema.parse(await server.request("model/list", { cursor }));
            for (const model of page.data) {
              if (!model.hidden && !models.has(model.model)) {
                models.set(model.model, { id: model.model, label: model.displayName });
              }
            }
            cursor = page.nextCursor;
          } while (cursor);
          return [...models.values()];
        } finally {
          signal.removeEventListener("abort", server.terminate);
          await server.close();
        }
      }).catch(() => defaults) ?? defaults;
    },
    async run(params) {
      const binary = await cli.requireBinary(params);
      if (!binary) return { text: "", aborted: true };
      return runCodex(binary, params);
    },
  } satisfies CliRuntime));
}

export default createCodexExtension();
