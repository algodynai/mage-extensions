import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";

import { McpStaticOAuthClientSchema } from "./loader.js";

export type AgentEnvHost = { updateAgentEnv?(agentId: string, patch: { set?: Record<string, string>; remove?: string[] }): Promise<void> };

export function readEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  return Object.fromEntries(
    Object.entries(parseEnv(fs.readFileSync(filePath, "utf8"))).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readRawConfig(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return { mcpServers: {} };
  const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isRecord(raw) || !isRecord(raw.mcpServers)) throw new Error("Invalid mcp.json: mcpServers must be an object");
  return raw;
}

export function writeRawConfig(filePath: string, config: Record<string, unknown>): void {
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, filePath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

const MASK = "••••••••";

const EditableHttpServerSchema = z
  .object({
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
    oauth: McpStaticOAuthClientSchema.strict().optional(),
  })
  .passthrough();

function maskValues(values: unknown): unknown {
  return isRecord(values) ? Object.fromEntries(Object.keys(values).map((key) => [key, MASK])) : values;
}

/** Copy of a raw server entry that is safe to show: header/env values and OAuth client secret are masked. */
export function maskServerConfig(server: Record<string, unknown>): Record<string, unknown> {
  const masked: Record<string, unknown> = { ...server };
  delete masked.serverIcon;
  if ("headers" in masked) masked.headers = maskValues(masked.headers);
  if ("env" in masked) masked.env = maskValues(masked.env);
  if (isRecord(masked.oauth) && "clientSecret" in masked.oauth) masked.oauth = { ...masked.oauth, clientSecret: MASK };
  return masked;
}

const SECRET_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const OWN_SECRET_NAME = /^MCP_[A-Z0-9_]+_CLIENT_SECRET$/;
export const NO_ENV_HOOK = "This gateway cannot store the client secret yet. Update the gateway, or leave the secret empty.";

export function clientSecretOf(entry: unknown): string | undefined {
  const secret = isRecord(entry) && isRecord(entry.oauth) ? entry.oauth.clientSecret : undefined;
  return typeof secret === "string" && secret !== "" ? secret : undefined;
}

/** Name of the env var an entry's secret refers to (`${NAME}`), when it is a plain reference. */
function secretRefOf(entry: unknown): string | undefined {
  return SECRET_REF.exec(clientSecretOf(entry) ?? "")?.[1];
}

/** `MCP_<KEY>_CLIENT_SECRET`, with `_2`, `_3`... before the suffix while another entry already refers to the name. */
function deriveSecretEnvName(server: string, servers: Record<string, unknown>): string {
  const key = server.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "SERVER";
  const taken = new Set(Object.entries(servers).filter(([name]) => name !== server).flatMap(([, entry]) => secretRefOf(entry) ?? []));
  for (let n = 1; ; n++) {
    const name = `MCP_${key}${n === 1 ? "" : `_${n}`}_CLIENT_SECRET`;
    if (!taken.has(name)) return name;
  }
}

/** The var of a removed or replaced secret, when it is ours (`MCP_..._CLIENT_SECRET`) and no remaining entry refers to it. */
export function orphanedSecretVar(removed: unknown, remaining: Record<string, unknown>, excluding?: string): string | undefined {
  const name = secretRefOf(removed);
  if (!name || !OWN_SECRET_NAME.test(name)) return undefined;
  return Object.entries(remaining).some(([key, entry]) => key !== excluding && secretRefOf(entry) === name) ? undefined : name;
}

function restoreMasked(submitted: unknown, original: unknown, label: string): unknown {
  if (!isRecord(submitted)) return submitted;
  const source = isRecord(original) ? original : {};
  return Object.fromEntries(Object.entries(submitted).map(([key, value]) => {
    if (value !== MASK) return [key, value];
    if (typeof source[key] !== "string") throw new Error(`${label} "${key}" has no stored value to keep; enter a new value`);
    return [key, source[key]];
  }));
}

export function validateEditedHttpServer(submitted: unknown, original: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(submitted)) throw new Error("Server config must be a JSON object");
  for (const field of ["command", "args", "env"]) {
    if (field in submitted) throw new Error(`"${field}" is not allowed; only HTTP servers are editable`);
  }
  const next: Record<string, unknown> = { ...submitted };
  delete next.serverIcon;
  if (typeof original.serverIcon === "string") next.serverIcon = original.serverIcon;
  if ("headers" in next) next.headers = restoreMasked(next.headers, original.headers, "Header");
  if (isRecord(next.oauth) && next.oauth.clientSecret === MASK) {
    const secret = isRecord(original.oauth) ? original.oauth.clientSecret : undefined;
    if (typeof secret !== "string") throw new Error("oauth.clientSecret has no stored value to keep; enter a new value");
    next.oauth = { ...next.oauth, clientSecret: secret };
  }
  const parsed = EditableHttpServerSchema.safeParse(next);
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; "));
  const url = new URL(parsed.data.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("url must be HTTP or HTTPS without embedded credentials");
  if (original.mageManaged === true) next.mageManaged = true;
  for (const field of ["displayName", "description"]) if (!(field in next) && typeof original[field] === "string") next[field] = original[field];
  return next;
}

export function createConfigLock() {
  // One config change per agent at a time: each reads mcp.json, awaits the env hook, then writes it back.
  const configLocks = new Map<string, Promise<unknown>>();
  return async function withConfigLock<T>(agentId: string, run: () => Promise<T>): Promise<T> {
    const previous = configLocks.get(agentId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    configLocks.set(agentId, next);
    try { return await next; }
    finally { if (configLocks.get(agentId) === next) configLocks.delete(agentId); }
  };
}

export async function saveServerSecret(
  runtime: AgentEnvHost | undefined, agentId: string, agentDir: string, configPath: string,
  root: Record<string, unknown>, name: string, entry: Record<string, unknown>,
  value: string, original?: Record<string, unknown>
): Promise<void> {
  const servers = root.mcpServers as Record<string, unknown>;
  const envName = orphanedSecretVar(original, servers, name) ?? deriveSecretEnvName(name, servers);
  entry.oauth = { ...(entry.oauth as Record<string, unknown>), clientSecret: `\${${envName}}` };
  const updateEnv = runtime?.updateAgentEnv;
  if (!updateEnv) throw new Error(NO_ENV_HOOK);
  const previous = readEnvFile(path.join(agentDir, ".env"))[envName];
  await updateEnv.call(runtime, agentId, { set: { [envName]: value } });
  try {
    servers[name] = entry;
    writeRawConfig(configPath, root);
  } catch (error) {
    try { await updateEnv.call(runtime, agentId, previous === undefined ? { remove: [envName] } : { set: { [envName]: previous } }); }
    catch { console.warn(`[mcp] Failed to restore ${envName} in the agent .env`); }
    throw error;
  }
}

/** A leftover unreferenced var is harmless, so a failed removal is only logged. */
export async function dropSecretVar(runtime: AgentEnvHost | undefined, agentId: string, envName: string): Promise<void> {
  try { await runtime?.updateAgentEnv?.(agentId, { remove: [envName] }); }
  catch { console.warn(`[mcp] Failed to remove ${envName} from the agent .env`); }
}
