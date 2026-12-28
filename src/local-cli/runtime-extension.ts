import { z } from "zod";
import { defineToolExtension } from "../tool-extension.js";
import { configuredBinary, findBinary } from "./binary.js";
import { redact, UserFacingError } from "./errors.js";
import type { AgentRuntime, RuntimeAgent, RuntimeRunParams } from "./runtime.js";

const configSchema = z.object({ path: z.string().optional() });
type ExtensionConfig = { extensions?: Record<string, unknown> };

/** A blank agent path falls back to the global one, and a blank global path means "search PATH". */
function pickPath(local: unknown, readGlobal: () => unknown) {
  if (local !== undefined && (typeof local !== "string" || local.trim())) return local;
  const global = readGlobal();
  return typeof global === "string" && !global.trim() ? undefined : global;
}

/** The parts every CLI runtime implements itself. */
export type CliRuntime = Omit<AgentRuntime, "id" | "displayName" | "singleUserOnly" | "validateAgentConfig">;

export function defineCliRuntime<Runtime extends CliRuntime>(
  { id, displayName, command, description, readPath: choosePath = pickPath }: {
    id: string;
    displayName: string;
    command: string;
    description: string;
    readPath?(local: unknown, readGlobal: () => unknown): unknown;
  },
  build: (cli: {
    /** The CLI of the global config; `undefined` when it is not installed. */
    findCli(): ReturnType<typeof findBinary> | undefined;
    /** The CLI for this turn; `undefined` when the turn was aborted; throws when it is not installed. */
    requireBinary(params: RuntimeRunParams): ReturnType<typeof findBinary>;
  }) => Runtime,
) {
  let host: { getConfig(): ExtensionConfig } | undefined;
  const pathOf = (extensions: Record<string, unknown> | undefined) =>
    (extensions?.[id] as { path?: unknown } | undefined)?.path;
  const readPath = (agent?: RuntimeAgent) => choosePath(pathOf(agent?.extensions), () => pathOf(host?.getConfig().extensions));
  // Not async: another promise layer would delay the abort check after the lookup.
  const resolveBinary = (path: unknown) =>
    path === undefined || typeof path === "string" ? findBinary(command, path) : undefined;
  const runtime = {
    id,
    displayName,
    singleUserOnly: true,
    validateAgentConfig(agent: RuntimeAgent) {
      const path = readPath(agent);
      if (path === undefined || (typeof path === "string" && configuredBinary(path))) {
        return { valid: true, errors: [] };
      }
      return { valid: false, errors: [`extensions.${id}.path must point to an executable file`] };
    },
    ...build({
      findCli: () => resolveBinary(readPath()),
      async requireBinary(params) {
        if (params.abortSignal.aborted) return undefined;
        const configured = readPath(params.agent);
        const binary = await resolveBinary(configured);
        if (params.abortSignal.aborted) return undefined;
        if (binary) return binary;
        const lookedIn = configured === undefined ? "PATH | login-shell PATH"
          : typeof configured === "string" ? `extensions.${id}.path ${redact(configured, params.env)}`
          : `extensions.${id}.path`;
        throw new UserFacingError(`${displayName} is not installed (looked in: ${lookedIn})`);
      },
    }),
  };
  const extension = defineToolExtension({
    id, displayName, description, configSchema, requiredSecrets: [], createTools: () => [],
  });
  return {
    ...extension,
    async start(ctx: { getConfig(): ExtensionConfig }) { host = ctx; },
    getRuntimes: () => [runtime],
  };
}
