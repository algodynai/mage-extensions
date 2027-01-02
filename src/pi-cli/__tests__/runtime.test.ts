import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createPiCliExtension } from "../index.js";
import { bluePng, redPng } from "../../__tests__/fixtures/inline-images.js";
import { reportBackFixture } from "../../__tests__/fixtures/report-back.js";
import type { HistoryEvent, RuntimeRunParams, StreamEvent } from "../../local-cli/runtime.js";

let dir: string;
let binary: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mage-pi-test-"));
  binary = join(dir, "pi");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function fakePi(
  script: string,
  file = binary,
  promptResponse: { success: boolean; data?: { disposition: string }; error?: string } =
    { success: true, data: { disposition: "started" } },
) {
  await writeFile(file, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const emit = (event) => console.log(JSON.stringify(event));
const reply = (text) => emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "text", text }],
} });
function run(input, lines, prompt) {
  ${script}
}
if (args[1] === "rpc") {
  const lines = require("node:readline").createInterface({ input: process.stdin });
  lines.once("line", (line) => {
    const prompt = JSON.parse(line);
    if (prompt.type !== "prompt" || typeof prompt.id !== "string") process.exit(1);
    emit({ type: "response", command: "prompt", id: prompt.id, ...${JSON.stringify(promptResponse)} });
    run(prompt.message, lines, prompt);
    if (lines.listenerCount("line") === 0) emit({ type: "agent_settled" });
  });
} else {
  run();
}
`, { mode: 0o755 });
}

async function setup(config: { path?: string } = { path: binary }) {
  const extension = createPiCliExtension();
  await extension.start({ getConfig: () => ({ extensions: { "pi-cli": config } }) });
  const [runtime] = extension.getRuntimes();
  const events: StreamEvent[] = [];
  const history: HistoryEvent[] = [];
  const sessionMeta = new Map<string, unknown>();
  const params: RuntimeRunParams = {
    agent: { model: { model: "default" } },
    workspaceDir: dir,
    message: "Use bash to check the sample.",
    abortSignal: new AbortController().signal,
    host: {
      sessionMeta: {
        read: async (key) => sessionMeta.get(key),
        async write(key, value) { sessionMeta.set(key, value); },
      },
      systemPrompt: async () => ({ text: "System instructions" }),
      normalizeAttachments: async (files) => files,
    },
    onEvent: (event) => events.push(event),
    onHistoryEvent: (event) => history.push(event),
  };
  return { runtime, params, events, history, sessionMeta };
}

test("passes report-back context to a nested Pi command but not status", async () => {
  const reportBack = await reportBackFixture(dir);
  await fakePi(`
if (args[0] === "--version") {
  ${reportBack.recordProbe}
  console.log("1.8.0");
} else {
  ${reportBack.invoke}
  reply("Done.");
}
`);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, env: reportBack.env })).toEqual({ text: "Done." });
  await reportBack.expectNestedEnv();
  expect(await runtime.status()).toMatchObject({ version: "1.8.0" });
  await reportBack.expectProbeEnv();
});

test("streams the recorded Pi turn and saves the last assistant reply", async () => {
  // Native Pi 1.8.0, using a local model endpoint and an invented prompt.
  const fixture = await readFile(new URL("./fixtures/pi-1.8.0.jsonl", import.meta.url), "utf8");
  await fakePi(`process.stdout.write(${JSON.stringify(fixture)});`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "A blue tulip." });
  const call = { id: "call_fixture_bash", name: "bash" };
  const args = { command: "printf 'A blue tulip.'" };
  const result = { ...call, content: "A blue tulip.", isError: false };
  expect(events).toEqual([
    { type: "thinking", data: "I should check the sample." },
    { type: "text", data: "Checking the sample." },
    { type: "tool_start", toolName: "bash" },
    { type: "tool_call", ...call, arguments: args },
    { type: "tool_end", toolName: "bash", isError: false },
    { type: "tool_result", ...result },
    { type: "thinking", data: "I should check the sample." },
    { type: "text", data: "A blue tulip." },
  ]);
  expect(history.map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "Use bash to check the sample." },
    { type: "system_prompt", text: "System instructions" },
    { type: "assistant_thinking", text: "I should check the sample." },
    { type: "assistant_text", text: "Checking the sample." },
    { type: "meta", provider: "fixture", model: "fixture-v1", stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, total: 0 } } },
    { type: "tool_call", ...call, args },
    { type: "tool_result", ...result },
    { type: "assistant_thinking", text: "I should check the sample." },
    { type: "assistant_text", text: "A blue tulip." },
    { type: "meta", provider: "fixture", model: "fixture-v1", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, total: 0 } } },
    { type: "turn_end" },
  ]);
});

test("fills in only unstreamed blocks and ignores protocol chatter", async () => {
  await fakePi(`
console.log("not JSON");
emit({ type: "unknown" });
emit({ type: "message_end", message: { role: "system", content: [{ type: "text", text: "Internal prompt" }] } });
reply("An earlier reply.");
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "NO_" } });
emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "thinking", thinking: "Stay quiet." }, { type: "text", text: "NO_" }, { type: "text", text: "REPLY" }],
} });
emit({ type: "agent_settled" });
emit({ type: "agent_settled" });
`);
  const { runtime, params, events, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "NO_REPLY" });
  expect(events).toEqual([
    { type: "text", data: "An earlier reply." },
    { type: "text", data: "NO_" },
    { type: "thinking", data: "Stay quiet." },
    { type: "text", data: "REPLY" },
  ]);
  expect(history.filter(({ type }) => type === "turn_end")).toHaveLength(1);
});

test("persists its session before spawn and passes runtime inputs through the child process", async () => {
  await fakePi(`
const file = args[args.indexOf("--append-system-prompt") + 1];
fs.writeFileSync("invocation.json", JSON.stringify({
  args, input, cwd: process.cwd(), saved: JSON.parse(fs.readFileSync("session.json", "utf8")),
  prompt: fs.readFileSync(file, "utf8"), mode: fs.statSync(file).mode & 0o777,
}));
reply("Done.");
`);
  const first = await setup();
  first.sessionMeta.set("cliSession", { runtime: "claude-code", id: "another-runtime" });
  first.params.host.sessionMeta.write = async (key, value) => {
    first.sessionMeta.set(key, value);
    await writeFile(join(dir, "session.json"), JSON.stringify(value));
  };
  first.params.agent.model = { provider: "fixture", model: "fixture-v1" };
  first.params.thinkLevel = "low";
  first.params.message = "--a message that starts with a flag";
  first.params.nudge = "Keep it short.";
  first.params.attachments = [{ path: "uploads/sample.txt", mimeType: "text/plain" }];
  first.params.host.normalizeAttachments = async () => [{ path: "/workspace/Files/sample.txt", mimeType: "text/plain" }];
  first.params.host.systemPrompt = async () => ({ text: "Private instructions", renderedContext: "From Ada" });
  first.params.context = { sender: "Ada" };
  expect(await first.runtime.run(first.params)).toEqual({ text: "Done." });
  const invocation = JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"));
  const file = invocation.args.at(-1);
  expect(invocation).toEqual({
    args: [
      "--mode", "rpc", "--session-id", expect.stringMatching(/^[\da-f-]{36}$/),
      "--model", "fixture/fixture-v1", "--thinking", "low", "--append-system-prompt", file,
    ],
    cwd: await realpath(dir),
    input: "--a message that starts with a flag\n\nAttached files:\n- /workspace/Files/sample.txt\n\nKeep it short.",
    saved: { runtime: "pi-cli", id: invocation.args[3] },
    prompt: "Private instructions",
    mode: 0o600,
  });
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(first.history.slice(0, 3).map(({ timestamp, ...event }) => event)).toEqual([
    { type: "user", text: "--a message that starts with a flag", attachments: [{ path: "uploads/sample.txt", mimeType: "text/plain" }] },
    { type: "system_prompt", text: "Private instructions" },
    { type: "system_context", context: { sender: "Ada" }, rendered: "From Ada" },
  ]);

  const later = await setup();
  later.params.host.sessionMeta = first.params.host.sessionMeta;
  later.params.thinkLevel = "unknown";
  await later.runtime.run(later.params);
  const resumed = JSON.parse(await readFile(join(dir, "invocation.json"), "utf8"));
  expect(resumed.args).toEqual(["--mode", "rpc", "--session-id", invocation.saved.id, "--append-system-prompt", expect.any(String)]);
  expect(resumed.prompt).toBe("System instructions");
  await expect(readFile(resumed.args.at(-1))).rejects.toMatchObject({ code: "ENOENT" });
});

test("notes a missing saved session once without retrying or warning on a first turn", async () => {
  await fakePi(`
const id = args[args.indexOf("--session-id") + 1];
fs.appendFileSync("attempts", id + "\\n");
console.error("Warning: No project session found with id '" + id + "'; creating a new session with that id.");
reply("A fresh answer.");
`);
  const first = await setup();
  expect(await first.runtime.run(first.params)).toEqual({ text: "A fresh answer." });
  expect(first.events).toEqual([{ type: "text", data: "A fresh answer." }]);

  const resumed = await setup();
  resumed.sessionMeta.set("cliSession", { runtime: "pi-cli", id: "session-missing" });
  expect(await resumed.runtime.run(resumed.params)).toEqual({
    text: "A fresh answer.\n\n_Note: the previous Pi session was not found; started a new one._",
  });
  expect(resumed.events).toEqual([
    { type: "text", data: "A fresh answer." },
    { type: "text", data: "\n\n_Note: the previous Pi session was not found; started a new one._" },
  ]);
  const attempts = (await readFile(join(dir, "attempts"), "utf8")).trim().split("\n");
  expect(attempts).toEqual([expect.stringMatching(/^[\da-f-]{36}$/), "session-missing"]);
  expect(resumed.sessionMeta.get("cliSession")).toEqual({ runtime: "pi-cli", id: "session-missing" });
});

test.each([
  ["a failed assistant with exit zero", `
emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", content: [], stopReason: "error",
  errorMessage: "404 not_found_error",
} });
`, "Pi CLI failed: 404 not_found_error"],
  ["signed-out stderr", `
console.error("No API key found for anthropic. Use /login.");
process.exitCode = 1;
`, "Pi CLI is not signed in: run \`pi auth login <provider>\` on this machine"],
  ["a nonzero exit with a long diagnostic", `
console.error("x".repeat(8192));
console.error("Hide this sixth line");
console.error("Could not start");
console.error("Retry later");
console.error("api_key=invented-key");
console.error("Request used Bearer invented-bearer");
console.error("Credential was " + process.env.TEST_PI_API_KEY);
process.exitCode = 3;
`, "Pi CLI failed: Could not start\nRetry later\napi_key=[REDACTED]\nRequest used Bearer [REDACTED]\nCredential was [REDACTED]"],
  ["a first turn that fails after Pi creates its session", `
console.error("Warning: No project session found with id 'example-id'; creating a new session with that id.");
console.error('Error: Model "fixture/missing" not found. Use --list-models to see available models.');
process.exitCode = 1;
`, 'Pi CLI failed: Error: Model "fixture/missing" not found. Use --list-models to see available models.'],
  ["a colored new-session warning with a diagnostic on the same line", `
process.stderr.write("\\u001b[33mWarning: No project session found with id 'example-id'; creating a new session with that id.\\u001b[39mfetch failed\\n");
process.exitCode = 1;
`, "Pi CLI failed: fetch failed"],
])("throws a user-facing error for %s", async (_scenario, script, message) => {
  vi.stubEnv("TEST_PI_API_KEY", "invented-environment-credential");
  await fakePi(script);
  const { runtime, params, events } = await setup();
  await expect(runtime.run(params)).rejects.toMatchObject({ userFacing: true, message });
  expect(events).toEqual([]);
});

test("Stop returns partial text, keeps the session and terminates the child process group", async () => {
  const tool = `
const fs = require("node:fs");
process.on("SIGTERM", () => { fs.writeFileSync("term", "received"); process.exit(); });
fs.writeFileSync("processes.json", JSON.stringify({ leader: process.ppid, tool: process.pid }));
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: {
  type: "text_delta", contentIndex: 0, delta: "Working...",
} }));
setInterval(() => {}, 1000);
`;
  await fakePi(`
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", ${JSON.stringify(tool)}], { stdio: ["ignore", "inherit", "inherit"] });
lines.on("line", () => {});
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`);
  const { runtime, params, sessionMeta } = await setup();
  const controller = new AbortController();
  let pending: Promise<string> | undefined;
  params.abortSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]);
  params.onSessionHandle = (handle) => { pending = runtime.steer(handle, "Pending follow-up"); };
  params.onEvent = (event) => {
    if (event.type === "text") controller.abort();
  };
  expect(await runtime.run(params)).toEqual({ text: "Working...", aborted: true });
  expect(pending && await pending).toBe("rejected");
  expect(sessionMeta.get("cliSession")).toEqual({ runtime: "pi-cli", id: expect.stringMatching(/^[\da-f-]{36}$/) });
  expect(await readFile(join(dir, "term"), "utf8")).toBe("received");
  const { leader, tool: child } = JSON.parse(await readFile(join(dir, "processes.json"), "utf8"));
  expect(() => process.kill(leader, 0)).toThrow(/ESRCH/);
  expect(() => process.kill(child, 0)).toThrow(/ESRCH/);
}, 9000);

test("uses the agent executable in preference to the gateway default and validates the override", async () => {
  const agentBinary = join(dir, "agent-pi");
  await fakePi('reply("Gateway binary");');
  await fakePi('reply("Agent binary");', agentBinary);
  const { runtime, params } = await setup();
  params.agent.extensions = { "pi-cli": { path: agentBinary } };
  expect(runtime.validateAgentConfig(params.agent)).toEqual({ valid: true, errors: [] });
  expect(await runtime.run(params)).toEqual({ text: "Agent binary" });
  await chmod(agentBinary, 0o644);
  expect(runtime.validateAgentConfig(params.agent)).toEqual({
    valid: false, errors: ["extensions.pi-cli.path must point to an executable file"],
  });
  await expect(runtime.run(params)).rejects.toMatchObject({
    userFacing: true,
    message: `Pi CLI is not installed (looked in: extensions.pi-cli.path ${agentBinary})`,
  });
});

test("discovers all models in a table larger than the captured stdout tail", async () => {
  await fakePi(`
if (args[0] !== "--list-models") process.exit(1);
console.log("not-in-table  ignore-me  32K");
console.log("provider  model  context  max-out  thinking  images");
for (let i = 0; i < 180; i++) console.log("fixture   orchard-" + i + "   32K   8K   yes   no");
console.log("unexpected trailing text");
`);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual(Array.from({ length: 180 }, (_, index) => ({
    id: `fixture/orchard-${index}`, label: `fixture / orchard-${index}`,
  })));
});

test.each([
  ["a header with no rows", 'console.log("provider  model  context  max-out  thinking  images");'],
  ["login guidance", 'console.log("No models available. Use /login or set an API key.");'],
  ["unrecognized output", 'console.log("fixture  sample-model  32K");'],
  ["a nonzero exit", `
console.log("provider  model  context");
console.log("fixture   partial-model  32K");
process.exitCode = 1;
`],
  ["a timed-out listing", `
console.log("provider  model  context");
console.log("fixture   partial-model  32K");
setTimeout(() => {}, 6500);
`],
])("returns no models for %s", async (_scenario, script) => {
  await fakePi(script);
  const { runtime } = await setup();
  expect(await runtime.listModels()).toEqual([]);
}, 8000);

test("reports the installed Pi version and login command with no provider-wide sign-in claim", async () => {
  await fakePi(`
if (args.join(" ") !== "--version") throw new Error("Unexpected status probe");
console.log("1.8.0");
`);
  const { runtime } = await setup();
  const loginCommand = "pi auth login <provider>";
  expect(await runtime.status()).toEqual({ installed: true, version: "1.8.0", loginCommand });
  await rm(binary);
  expect(await runtime.status()).toEqual({ installed: false, loginCommand });
});

test("passes a model chosen in the model picker to Pi unchanged", async () => {
  await fakePi(`reply(args[args.indexOf("--model") + 1]);`);
  const { runtime, params } = await setup();
  params.agent.model = { provider: "pi-cli", model: "openrouter/anthropic/claude-haiku-5.5" };
  expect(await runtime.run(params)).toEqual({ text: "openrouter/anthropic/claude-haiku-5.5" });
  params.model = { provider: "pi-cli", model: "opencode-go/claude-haiku-5-5" };
  expect(await runtime.run(params)).toEqual({ text: "opencode-go/claude-haiku-5-5" });
  params.model = { provider: "openrouter", model: "anthropic/claude-haiku-5.5" };
  expect(await runtime.run(params)).toEqual({ text: "openrouter/anthropic/claude-haiku-5.5" });
  params.model = { provider: "pi-cli", model: "gpt-4o-mini" };
  expect(await runtime.run(params)).toEqual({ text: "pi-cli/gpt-4o-mini" });
});

test("falls back from blank paths to the login-shell PATH and accepts a providerless model override", async () => {
  const gatewayPath = join(dir, "gateway-bin");
  await mkdir(gatewayPath);
  await symlink(process.execPath, join(gatewayPath, "node"));
  const shell = join(dir, "login-shell");
  await writeFile(shell, `#!/bin/sh
export PATH="${dir}"
exec /bin/sh -c "$2"
`, { mode: 0o755 });
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("PATH", gatewayPath);
  await fakePi(`
const model = args[args.indexOf("--model") + 1];
const thinking = args[args.indexOf("--thinking") + 1];
reply(model + ":" + thinking);
`);
  const { runtime, params } = await setup({ path: "" });
  params.agent.extensions = { "pi-cli": { path: "" } };
  params.agent.model = { provider: "fixture", model: "fixture-v1" };
  params.model = { model: "other-model" };
  params.thinkLevel = "off";
  expect(runtime.resolveDisplayModel(params.agent)).toEqual({ provider: "fixture", model: "fixture-v1" });
  expect(await runtime.run(params)).toEqual({ text: "other-model:off" });
});

const metaUsages = (history: HistoryEvent[]) => history.flatMap((event) => event.type === "meta" ? [event.usage] : []);

test("forwards each call's usage, with cost trimmed to input/output/total", async () => {
  await fakePi(`
const usage = (input, cacheRead, extra = {}) => ({
  input, output: 7, cacheRead, cacheWrite: 3, totalTokens: input + 7 + cacheRead + 3, ...extra,
});
const end = (stopReason, usage) => emit({ type: "message_end", message: {
  role: "assistant", provider: "fixture", model: "fixture-v1", stopReason, content: [{ type: "text", text: "Hi" }], usage,
} });
end("toolUse", usage(100, 400));
end("stop", usage(150, 500, { cost: { input: 0.25, output: 0.5, cacheRead: 0.125, cacheWrite: 0.0625, total: 0.9375 } }));
`);
  const { runtime, params, history } = await setup();
  await runtime.run(params);
  expect(metaUsages(history)).toEqual([
    { input: 100, output: 7, cacheRead: 400, cacheWrite: 3, totalTokens: 510 },
    { input: 150, output: 7, cacheRead: 500, cacheWrite: 3, totalTokens: 660, cost: { input: 0.25, output: 0.5, total: 0.9375 } },
  ]);
});

test.each([
  { success: true, data: { disposition: "handled" } },
  { success: false, error: "Prompt refused" },
])("ends a Pi run without publishing a handle when prompt response is %j", async (response) => {
  await fakePi('lines.on("line", () => {});', binary, response);
  const { runtime, params } = await setup();
  const onSessionHandle = vi.fn();
  const result = runtime.run({ ...params, onSessionHandle, abortSignal: AbortSignal.timeout(1000) });
  if (response.success) await expect(result).resolves.toEqual({ text: "" });
  else await expect(result).rejects.toThrow("Pi CLI failed: Prompt refused");
  expect(onSessionHandle).not.toHaveBeenCalled();
});

test.each([
  ["missing", "undefined"],
  ["malformed", JSON.stringify({ input: "many", output: 1 })],
])("omits usage on a call with %s usage, keeps its text, and the earlier call's usage stays", async (_name, usage) => {
  await fakePi(`
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "toolUse",
  content: [{ type: "text", text: "First" }], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } } });
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "text", text: "Second" }], usage: ${usage} } });
`);
  const { runtime, params, history } = await setup();
  expect(await runtime.run(params)).toEqual({ text: "Second" });
  expect(metaUsages(history)).toEqual([{ input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 }, undefined]);
  expect(history).toContainEqual(expect.objectContaining({ type: "assistant_text", text: "Second" }));
});

test("omits usage when the call ended in an error", async () => {
  await fakePi(`
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "error",
  errorMessage: "boom", content: [], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } } });
`);
  const { runtime, params, history } = await setup();
  await runtime.run(params).catch(() => undefined);
  expect(metaUsages(history)).toEqual([undefined]);
});

test("acknowledges Pi text and image steers from RPC responses before returning the final reply", async () => {
  await fakePi(`
    let count = 0;
    lines.on("line", (line) => {
      const command = JSON.parse(line);
      fs.appendFileSync("steers.jsonl", line + "\\n");
      if (command.type !== "steer") process.exit(1);
      emit({ id: command.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
      if (++count === 2) {
        reply("Updated answer.");
        emit({ type: "agent_settled" });
      }
    });
    setTimeout(() => emit({ type: "agent_settled" }), 700).unref();
  `);
  const { runtime, params } = await setup();
  let delivery: Promise<string[]> | undefined;
  const onSessionHandle = vi.fn((handle: unknown) => {
    delivery = Promise.all([
      runtime.steer?.(handle, "  Change focus.\n") ?? "unavailable",
      runtime.steer?.(handle, "Look at this.", [{ type: "image", mimeType: "image/png", data: "aW1n" }]) ?? "unavailable",
    ]);
  });
  const result = await runtime.run({ ...params, onSessionHandle });
  expect(onSessionHandle).toHaveBeenCalledTimes(1);
  expect(delivery && await delivery).toEqual(["accepted", "accepted"]);
  expect(result).toEqual({ text: "Updated answer." });
  const written = (await readFile(join(dir, "steers.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(written).toEqual([
    { id: expect.any(String), type: "steer", message: "  Change focus.\n" },
    { id: expect.any(String), type: "steer", message: "Look at this.", images: [
      { type: "image", mimeType: "image/png", data: "aW1n" },
    ] },
  ]);
});

test.each([
  ["queued", "rejected", ["steer", "clear_queue"]],
  ["handled", "accepted", ["steer"]],
])("settles a Pi steer acknowledged as %s after agent_settled before closing stdin", async (disposition, expected, commands) => {
  await fakePi(`
    lines.on("line", (line) => {
      const command = JSON.parse(line);
      fs.appendFileSync("rpc-order", command.type + "\\n");
      if (command.type === "steer") {
        reply("Final answer.");
        emit({ type: "agent_settled" });
        setTimeout(() => emit({
          id: command.id, type: "response", command: "steer", success: true, data: { disposition: "${disposition}" },
        }), 25);
      }
      if (command.type === "clear_queue") {
        setTimeout(() => {
          fs.appendFileSync("rpc-order", "clear response\\n");
          emit({ id: command.id, type: "response", command: "clear_queue", success: true });
        }, 25);
      }
    });
    lines.on("close", () => fs.appendFileSync("rpc-order", "stdin closed\\n"));
  `);
  const { runtime, params } = await setup();
  let activeHandle: unknown;
  let delivery: Promise<string> | undefined;
  let afterSettled: Promise<string> | undefined;
  const result = await runtime.run({
    ...params,
    abortSignal: AbortSignal.timeout(2000),
    onSessionHandle(handle) {
      activeHandle = handle;
      delivery = runtime.steer(handle, "Too close to the end");
    },
    onHistoryEvent(event) {
      if (event.type === "turn_end") afterSettled = runtime.steer(activeHandle, "After settlement");
    },
  });
  expect(result).toEqual({ text: "Final answer." });
  expect(delivery && await delivery).toBe(expected);
  expect(afterSettled && await afterSettled).toBe("rejected");
  expect(await runtime.steer(activeHandle, "After exit")).toBe("rejected");
  expect((await readFile(join(dir, "rpc-order"), "utf8")).trim().split("\n")).toEqual([
    ...commands, ...(disposition === "queued" ? ["clear response"] : []), "stdin closed",
  ]);
});

test.each(["steer", "clear_queue"])("finishes a settled Pi turn when the %s reply is dropped", async (dropped) => {
  await fakePi(`
    lines.on("line", (line) => {
      const { id, type } = JSON.parse(line);
      if (type === "steer") emit({ type: "agent_settled" });
      if (type === "${dropped}") reply("Final answer.");
      else emit({ id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
    });
  `);
  const { runtime, params } = await setup();
  let delivery: Promise<string> | undefined;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = await runtime.run({
      ...params,
      abortSignal: AbortSignal.timeout(4000),
      onSessionHandle(handle) { delivery = runtime.steer(handle, "Too close to the end"); },
      onEvent(event) {
        if (event.type === "text" && event.data === "Final answer.") vi.advanceTimersByTime(5000);
      },
    });
    expect(result).toEqual({ text: "Final answer." });
    expect(delivery && await delivery).toBe("rejected");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("cancels headless Pi dialogs and leaves notifications unanswered", async () => {
  await fakePi(`
    let replies = 0;
    lines.on("line", (line) => {
      fs.appendFileSync("dialog-replies.jsonl", line + "\\n");
      if (++replies === 4) {
        reply("Continued.");
        emit({ type: "agent_settled" });
      }
    });
    emit({ type: "extension_ui_request", id: "notification", method: "notify" });
    for (const method of ["select", "confirm", "input", "editor"]) {
      emit({ type: "extension_ui_request", id: method, method });
    }
  `);
  const { runtime, params } = await setup();
  expect(await runtime.run({ ...params, abortSignal: AbortSignal.timeout(1000) })).toEqual({ text: "Continued." });
  const written = (await readFile(join(dir, "dialog-replies.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  expect(written).toEqual(["select", "confirm", "input", "editor"].map((id) => ({
    type: "extension_ui_response", id, cancelled: true,
  })));
});

test.each(["refuses", "exits"])("rejects a pending Pi steer when the CLI %s", async (scenario) => {
  await fakePi(`
    lines.on("line", (line) => {
      const { id } = JSON.parse(line);
      if (${JSON.stringify(scenario)} === "exits") process.exit(0);
      emit({ id, type: "response", command: "steer", success: false, error: "Steer refused" });
      emit({ type: "agent_settled" });
    });
  `);
  const { runtime, params } = await setup();
  let delivery: Promise<string> | undefined;
  expect(await runtime.run({
    ...params,
    abortSignal: AbortSignal.timeout(1000),
    onSessionHandle(handle) { delivery = runtime.steer(handle, "Follow up"); },
  })).toEqual({ text: "" });
  expect(delivery && await delivery).toBe("rejected");
});

test.each([
  { name: "one image", data: [redPng] },
  { name: "two images", data: [redPng, bluePng] },
  { name: "omitted images", data: undefined },
  { name: "empty images", data: [] },
])("sends the Pi normal prompt with $name", async ({ data }) => {
  await fakePi(`
    fs.writeFileSync("prompt.json", JSON.stringify(prompt));
    reply("Done.");
  `);
  const { runtime, params } = await setup();
  const images = data?.map((bytes) => ({ type: "image" as const, mimeType: "image/png", data: bytes }));
  expect(await runtime.run({ ...params, ...(images === undefined ? {} : { images }) })).toEqual({ text: "Done." });
  const command = JSON.parse(await readFile(join(dir, "prompt.json"), "utf8"));
  expect(command).toEqual({
    id: "prompt", type: "prompt", message: "Use bash to check the sample.",
    ...(data?.length ? { images: data.map((bytes) => ({ type: "image", mimeType: "image/png", data: bytes })) } : {}),
  });
});

test.each(["", "   "])("falls back from a blank agent path (%j) to the valid global path", async (path) => {
  await fakePi('reply("Done.");');
  const { runtime, params } = await setup();
  params.agent.extensions = { "pi-cli": { path } };
  expect(runtime.validateAgentConfig(params.agent)).toEqual({ valid: true, errors: [] });
  expect(await runtime.run(params)).toEqual({ text: "Done." });
});

const mageUrl = "http://127.0.0.1:1234/mcp";
const mageToken = "invented-turn-token";
const withMcp = (params: RuntimeRunParams) => {
  params.host.mcp = async () => ({ url: mageUrl, token: mageToken, resolveTool: () => undefined });
};

test("connects Pi to the Mage endpoint and turns off local subagent tools, on new and resumed sessions", async () => {
  await fakePi(`
const file = args[args.indexOf("-e") + 1];
const source = fs.readFileSync(file, "utf8");
fs.appendFileSync("launches.jsonl", JSON.stringify({
  args, file, source, mode: fs.statSync(file).mode & 0o777, token: process.env.MAGE_MCP_TOKEN,
}) + "\\n");
reply("Done.");
`);
  const { runtime, params } = await setup();
  withMcp(params);
  await runtime.run(params);
  await runtime.run(params);
  const launches = (await readFile(join(dir, "launches.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(launches).toHaveLength(2);
  for (const { args, file, source, mode, token } of launches) {
    expect(args[args.indexOf("--exclude-tools") + 1]).toBe("subagent,subagent_*");
    expect(args).toContain("-e");
    expect(args).not.toEqual(expect.arrayContaining(["--no-extensions"]));
    expect(args).not.toContain("--no-mcp");
    expect(args).not.toContain("--tools");
    expect(token).toBe(mageToken);
    expect(args.join(" ")).not.toContain(mageToken);
    expect(source).not.toContain(mageToken);
    expect(mode).toBe(0o600);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

test("the Pi extension registers the Mage server with direct tools and a long timeout", async () => {
  await fakePi(`
fs.copyFileSync(args[args.indexOf("-e") + 1], "registered.mjs");
reply("Done.");
`);
  const { runtime, params } = await setup();
  withMcp(params);
  await runtime.run(params);
  const { default: extension } = await import(pathToFileURL(join(dir, "registered.mjs")).href);
  const registered: unknown[] = [];
  extension({ registerMcpServer: (...call: unknown[]) => registered.push(call) });
  expect(registered).toEqual([["mage", {
    url: "http://127.0.0.1:1234/mcp",
    headers: { Authorization: "Bearer ${MAGE_MCP_TOKEN}" },
    exposure: "direct",
    timeout: 86400,
  }]]);
  expect(() => extension({})).not.toThrow();
});

test("keeps Mage tool calls out of the stream and in the history", async () => {
  await fakePi(`
const call = (toolCallId, toolName, args, text, extra = {}) => {
  emit({ type: "tool_execution_start", toolCallId, toolName, args, ...extra });
  emit({ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text }] }, isError: false, ...extra });
};
call("call-mage", "mcp__mage__subagent", { task: "Count the tulips." }, "Twelve.");
call("call-bash", "bash", { command: "ls" }, "tulips.txt");
call("call-nested", "mcp__mage__send_file", { path: "tulips.txt" }, "Sent.", { parentToolCallId: "call-codemode" });
reply("Done.");
`);
  const { runtime, params, events, history } = await setup();
  withMcp(params);
  await runtime.run(params);
  expect(events).toEqual([
    { type: "tool_start", toolName: "bash" },
    { type: "tool_call", id: "call-bash", name: "bash", arguments: { command: "ls" } },
    { type: "tool_end", toolName: "bash", isError: false },
    { type: "tool_result", id: "call-bash", name: "bash", content: "tulips.txt", isError: false },
    { type: "text", data: "Done." },
  ]);
  expect(history.flatMap((event) => event.type === "tool_call" || event.type === "tool_result" ? [[event.type, event.name]] : [])).toEqual([
    ["tool_call", "mcp__mage__subagent"], ["tool_result", "mcp__mage__subagent"],
    ["tool_call", "bash"], ["tool_result", "bash"],
    ["tool_call", "mcp__mage__send_file"], ["tool_result", "mcp__mage__send_file"],
  ]);
});

const unconnected = "_Note: Pi did not connect the Mage tools, because its built-in MCP support is off or replaced._";

test("notes that Pi did not connect the Mage tools on a new session only", async () => {
  await fakePi(`
emit({ type: "extension_error", extensionPath: "/tmp/invented/mage-mcp.js", event: "register_mcp_server",
  error: 'MCP server "mage" is registered, but no loaded extension connects MCP servers; another extension may have replaced the built-in MCP support' });
emit({ type: "extension_error", event: "register_mcp_server", error: 'MCP server "mage" is registered, but not connected' });
reply("An answer.");
`);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { runtime, params, events } = await setup();
  withMcp(params);
  expect(await runtime.run(params)).toEqual({ text: `An answer.\n\n${unconnected}` });
  expect(events).toEqual([{ type: "text", data: "An answer." }, { type: "text", data: `\n\n${unconnected}` }]);
  expect(warn).toHaveBeenCalledTimes(1);
  events.length = 0;
  expect(await runtime.run(params)).toEqual({ text: "An answer." });
  expect(events).toEqual([{ type: "text", data: "An answer." }]);
  expect(warn).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

test("redacts the turn token in events, history and replies", async () => {
  await fakePi(`
const text = "Header was " + process.env.MAGE_MCP_TOKEN;
emit({ type: "tool_execution_start", toolCallId: "call-env", toolName: "bash", args: { command: "env" } });
emit({ type: "tool_execution_end", toolCallId: "call-env", toolName: "bash", result: { content: [{ type: "text", text }] }, isError: false });
reply(text);
`);
  const { runtime, params, events, history } = await setup();
  withMcp(params);
  expect(await runtime.run(params)).toEqual({ text: "Header was [REDACTED]" });
  expect(events).toContainEqual({ type: "tool_result", id: "call-env", name: "bash", content: "Header was [REDACTED]", isError: false });
  expect(JSON.stringify([events, history])).not.toContain(mageToken);
});

test.each([
  ["a Pi error message", `
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", content: [],
  stopReason: "error", errorMessage: "Rejected " + process.env.MAGE_MCP_TOKEN } });
`],
  ["stderr", `
console.error("Rejected " + process.env.MAGE_MCP_TOKEN);
process.exitCode = 1;
`],
])("redacts the turn token in %s", async (_source, script) => {
  await fakePi(script);
  const { runtime, params } = await setup();
  withMcp(params);
  await expect(runtime.run(params)).rejects.toMatchObject({ message: "Pi CLI failed: Rejected [REDACTED]" });
});

test("returns an aborted result when the turn stops while the endpoint starts", async () => {
  await fakePi('fs.writeFileSync("launched", ""); reply("Done.");');
  const { runtime, params, history } = await setup();
  const controller = new AbortController();
  params.abortSignal = controller.signal;
  params.host.mcp = async () => {
    controller.abort();
    return { url: mageUrl, token: mageToken, resolveTool: () => undefined };
  };
  expect(await runtime.run(params)).toEqual({ text: "", aborted: true });
  expect(history).toEqual([]);
  await expect(readFile(join(dir, "launched"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("redacts the turn token when Pi streams it in pieces", async () => {
  await fakePi(`
const token = process.env.MAGE_MCP_TOKEN;
const delta = (type, contentIndex, text) => emit({ type: "message_update", assistantMessageEvent: { type, contentIndex, delta: text } });
for (const piece of ["The value is ", token.slice(0, 6), token.slice(6, 11), token.slice(11) + " and in", "vented."]) {
  delta("text_delta", 0, piece);
}
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop",
  content: [{ type: "text", text: "The value is " + token + " and invented." }] } });
`);
  const { runtime, params, events, history } = await setup();
  withMcp(params);
  const joined = (list: string[]) => list.join("");
  expect(await runtime.run(params)).toEqual({ text: "The value is [REDACTED] and invented." });
  expect(joined(events.flatMap((event) => event.type === "text" ? [event.data] : []))).toBe("The value is [REDACTED] and invented.");
  expect(joined(history.flatMap((event) => event.type === "assistant_text" ? [event.text] : []))).toBe("The value is [REDACTED] and invented.");
});

test("streams the calls of a user's own mage server when Mage gives no endpoint", async () => {
  await fakePi(`
emit({ type: "tool_execution_start", toolCallId: "call-own", toolName: "mcp__mage__forecast", args: {} });
reply("Done.");
`);
  const { runtime, params, events } = await setup();
  await runtime.run(params);
  expect(events).toContainEqual({ type: "tool_call", id: "call-own", name: "mcp__mage__forecast", arguments: {} });
});

test("redacts the turn token when Pi splits it between two text blocks", async () => {
  await fakePi(`
const token = process.env.MAGE_MCP_TOKEN;
const blocks = [{ type: "text", text: token.slice(0, 9) }, { type: "thinking", thinking: "Next." }, { type: "text", text: token.slice(9) }];
blocks.forEach((block, contentIndex) => emit({ type: "message_update", assistantMessageEvent: {
  type: block.type + "_delta", contentIndex, delta: block.text ?? block.thinking,
} }));
emit({ type: "message_end", message: { role: "assistant", provider: "fixture", model: "fixture-v1", stopReason: "stop", content: blocks } });
`);
  const { runtime, params, events, history } = await setup();
  withMcp(params);
  expect(await runtime.run(params)).toEqual({ text: "[REDACTED]" });
  expect(events.flatMap((event) => event.type === "text" ? [event.data] : []).join("")).toBe("[REDACTED]");
  expect(history.flatMap((event) => event.type === "assistant_text" ? [event.text] : []).join("")).toBe("[REDACTED]");
});

test("keeps the whole partial reply on Stop when its end looks like the token", async () => {
  await fakePi(`
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Sign in" } });
lines.on("line", () => {});
`);
  const { runtime, params } = await setup();
  withMcp(params);
  const controller = new AbortController();
  params.abortSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
  params.onEvent = (event) => { if (event.type === "text") controller.abort(); };
  expect(await runtime.run(params)).toEqual({ text: "Sign in", aborted: true });
}, 9000);
