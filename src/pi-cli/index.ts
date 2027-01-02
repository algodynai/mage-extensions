import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { redact, UserFacingError } from "../local-cli/errors.js";
import { runCli } from "../local-cli/process.js";
import type { RuntimeModel, RuntimeSteerImage } from "../local-cli/runtime.js";
import { PiTurn } from "./events.js";
import { PiRpcTurn } from "./rpc.js";
import { formatTurnInput, recordTurnStart, exitReason } from "../local-cli/turn.js";
import { defineCliRuntime, type CliRuntime } from "../local-cli/runtime-extension.js";

const id = "pi-cli";
const displayName = "Pi CLI";
const loginCommand = "pi auth login <provider>";
const signedOut = /no api key found|\/login|invalid (api key|bearer)|authentication_error|oauth.*(expired|revoked)/i;
const sessionSchema = z.object({ runtime: z.literal(id), id: z.string().min(1) });
const thinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const probeTimeout = 5000;
const unconnectedError = z.object({
  type: z.literal("extension_error"),
  event: z.literal("register_mcp_server"),
  // Other extensions of the user can fail the same way for their own servers.
  error: z.string().startsWith('MCP server "mage" '),
});
const newSessionWarning = /Warning: No project session found with id '[^'\r\n]*'; creating a new session with that id\./g;

/** A Pi extension that registers the MCP endpoint of the turn. Pi expands the token from its environment. */
function mageExtension(url: string) {
  const server = {
    url,
    headers: { Authorization: "Bearer ${MAGE_MCP_TOKEN}" },
    exposure: "direct",
    // Seconds. Pi's default of 60 stops sync Mage workers. The gateway ends calls when the turn stops.
    timeout: 86400,
  };
  return `export default function (pi) {\n  pi.registerMcpServer?.("mage", ${JSON.stringify(server)});\n}\n`;
}

export function createPiCliExtension() {
  const activeTurns = new WeakMap<object, PiRpcTurn>();
  return defineCliRuntime({
    id,
    displayName,
    command: "pi",
    description: "Run an agent on the Pi CLI installed on this device",
  }, (cli) => ({
    capabilities: { queueWhileStreaming: false, steering: true, interrupt: false, toolEvents: true, fullHistory: true },
    async steer(handle, message, images?: RuntimeSteerImage[]) {
      return activeTurns.get(handle as object)?.steer(message, images) ?? "rejected";
    },
    resolveDisplayModel: (agent) => agent.model,
    async status() {
      const binary = await cli.findCli();
      if (!binary) return { installed: false, loginCommand };
      const result = await runCli(binary, ["--version"], { signal: AbortSignal.timeout(probeTimeout) });
      const version = result.stdout.trim();
      if (result.code === 0 && !result.aborted && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) {
        return { installed: true, version, loginCommand };
      }
      return { installed: true, loginCommand };
    },
    async listModels() {
      const binary = await cli.findCli();
      if (!binary) return [];
      const models: RuntimeModel[] = [];
      let sawHeader = false;
      const result = await runCli(binary, ["--list-models"], {
        signal: AbortSignal.timeout(probeTimeout),
        onLine(line) {
          const [provider, model, context] = line.trim().split(/\s+/);
          if (provider === "provider" && model === "model" && context === "context") {
            sawHeader = true;
          } else if (sawHeader && provider && model && context && /^(?:\d+(?:\.\d+)?[kmbt]?|-)$/i.test(context)) {
            // Several providers can serve the same model ID, so the label names the provider.
            models.push({ id: `${provider}/${model}`, label: `${provider} / ${model}` });
          }
        },
      });
      return result.code === 0 && !result.aborted && !result.errorCode ? models : [];
    },
    async run(params) {
      const binary = await cli.requireBinary(params);
      if (!binary) return { text: "", aborted: true };
      const savedSession = sessionSchema.safeParse(await params.host.sessionMeta.read("cliSession")).data;
      const sessionId = savedSession?.id ?? randomUUID();
      const { text, renderedContext } = await params.host.systemPrompt();
      const attachments = params.attachments?.length
        ? await params.host.normalizeAttachments(params.attachments)
        : [];
      const input = formatTurnInput(params, attachments);
      const mcp = await params.host.mcp?.();
      if (params.abortSignal.aborted) return { text: "", aborted: true };
      recordTurnStart(params, { text, renderedContext });
      const args = ["--mode", "rpc", "--session-id", sessionId];
      const { provider, model } = params.model ?? params.agent.model;
      // The model picker saves this runtime's id as the provider and Pi's `<provider>/<model>` as the model.
      // A bare model ID keeps the earlier meaning: a Pi provider that happens to be named `pi-cli`.
      const piProvider = provider === id && model?.includes("/") ? undefined : provider;
      if (model && model !== "default") args.push("--model", piProvider ? `${piProvider}/${model}` : model);
      if (params.thinkLevel && thinkingLevels.has(params.thinkLevel)) args.push("--thinking", params.thinkLevel);

      const turn = new PiTurn(params, mcp?.token);
      const handle = {};
      const rpc = new PiRpcTurn(() => {
        activeTurns.set(handle, rpc);
        params.onSessionHandle?.(handle);
      }, params.abortSignal);
      const dir = await mkdtemp(join(tmpdir(), "mage-pi-"));
      const hideToken = (value: string) => mcp?.token ? value.replaceAll(mcp.token, "[REDACTED]") : value;
      let mcpUnconnected = false;
      let result: Awaited<ReturnType<typeof runCli>>;
      try {
        const file = join(dir, "prompt.txt");
        await writeFile(file, text, { mode: 0o600 });
        if (!savedSession) await params.host.sessionMeta.write("cliSession", { runtime: id, id: sessionId });
        if (mcp) {
          const extension = join(dir, "mage-mcp.js");
          await writeFile(extension, mageExtension(mcp.url), { mode: 0o600 });
          // Pi matches full names: the Mage tool `mcp__mage__subagent` stays on.
          args.push("-e", extension, "--exclude-tools", "subagent,subagent_*");
        }
        result = await runCli(binary, [...args, "--append-system-prompt", file], {
          cwd: params.workspaceDir,
          env: mcp ? { ...params.env, MAGE_MCP_TOKEN: mcp.token } : params.env,
          signal: params.abortSignal,
          onInput: (stdin) => rpc.start(stdin, input, params.images),
          onLine(line) {
            let event: unknown;
            try { event = JSON.parse(hideToken(line)); } catch { return; }
            if (mcp && !mcpUnconnected && unconnectedError.safeParse(event).success) {
              mcpUnconnected = true;
              console.warn("Pi CLI did not connect the Mage tools: its built-in MCP support is off or replaced");
            }
            rpc.accept(event);
            turn.accept(event);
          },
        });
      } finally {
        rpc.exited();
        activeTurns.delete(handle);
        await rm(dir, { recursive: true, force: true });
      }
      if (result.aborted) return { text: turn.text, aborted: true };
      if (result.code !== 0 || result.errorCode || turn.failure || rpc.promptError) {
        const { code, errorCode, stderr } = result;
        const diagnostic = rpc.promptError ?? turn.failure?.message;
        if (signedOut.test(stderr) || (diagnostic && signedOut.test(diagnostic))) {
          throw new UserFacingError(`Pi CLI is not signed in: run \`${loginCommand}\` on this machine`);
        }
        // Pi warns on stderr, in color when forced, each time it creates the session for a new chat.
        // That warning is not the failure: remove it and keep any other text on the same line.
        const lines = stripVTControlCharacters(stderr).replace(newSessionWarning, "").split(/\r?\n/)
          .map((line) => line.trim()).filter(Boolean);
        const detail = diagnostic || lines.slice(-5).join("\n")
          || exitReason({ code, errorCode });
        throw new UserFacingError(`Pi CLI failed: ${redact(hideToken(detail), params.env)}`);
      }
      const notes: string[] = [];
      const sessionLost = savedSession && result.stderr.includes(`No project session found with id '${sessionId}';`);
      if (sessionLost) notes.push("_Note: the previous Pi session was not found; started a new one._");
      if (mcpUnconnected && (!savedSession || sessionLost)) {
        notes.push("_Note: Pi did not connect the Mage tools, because its built-in MCP support is off or replaced._");
      }
      let reply = turn.text;
      if (notes.length) {
        const note = `${reply ? "\n\n" : ""}${notes.join("\n\n")}`;
        params.onEvent({ type: "text", data: note });
        reply += note;
      }
      return { text: reply };
    },
  } satisfies CliRuntime));
}

export default createPiCliExtension();
