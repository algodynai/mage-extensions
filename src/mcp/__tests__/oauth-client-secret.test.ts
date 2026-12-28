import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createMcpExtension } from "../index.js";
import { McpOAuthStore, type OAuthConnection } from "../oauth.js";
import { credentials } from "./credentials.js";
import { routeApp, routeContext, tempDirs } from "./harness.js";

const dirs = tempDirs();
afterEach(async () => { vi.useRealTimers(); vi.unstubAllGlobals(); await dirs.cleanup(); });

const url = "https://mcp.example.test/mcp";
const auth = "https://auth.example.test";
const grant = (client: Partial<OAuthConnection["client"]> = {}): OAuthConnection => ({
  client: { client_id: "app", client_secret: "old-secret", redirect_uris: [], ...client },
  tokens: { access_token: "access-old", refresh_token: "refresh-old", token_type: "Bearer" },
  connectedAt: "2026-01-01T00:00:00Z", expiresAt: "2020-01-01T00:00:00Z", authorizationServerUrl: auth, state: "connected",
});

/** Authorization server double; returns the token and revocation requests it received. */
function authServer(revocationMethods?: string[], revocationEndpoint = `${auth}/revoke`) {
  const requests: Array<{ path: string; authorization: string | null; body: URLSearchParams }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(input));
    if (target.pathname.includes("oauth-protected-resource")) return new Response("", { status: 404 });
    if (target.pathname.includes(".well-known")) return Response.json({ issuer: auth, authorization_endpoint: `${auth}/authorize`, token_endpoint: `${auth}/token`, revocation_endpoint: revocationEndpoint, response_types_supported: ["code"], ...(revocationMethods ? { revocation_endpoint_auth_methods_supported: revocationMethods } : {}) });
    requests.push({ path: target.pathname, authorization: new Headers(init?.headers).get("authorization"), body: new URLSearchParams(String(init?.body)) });
    return Response.json({ access_token: "access-new", refresh_token: "refresh-new", token_type: "Bearer" });
  }));
  return requests;
}

const basic = (secret: string) => `Basic ${btoa(`app:${secret}`)}`;

async function store(connection: OAuthConnection, configured: { clientId?: string; clientSecret?: string }) {
  const created = new McpOAuthStore(await dirs.make("mcp-secret-"), "http://localhost/callback", credentials(), () => ({ url, ...configured }));
  await created.write("agent", "example", connection);
  return created;
}

it("refreshes with the rotated static client secret and stores it", async () => {
  const requests = authServer();
  const oauth = await store(grant(), { clientId: "app", clientSecret: "new-secret" });
  await expect(oauth.accessToken("agent", "example")).resolves.toBe("access-new");
  expect(requests[0]!.authorization).toBe(basic("new-secret"));
  expect((await oauth.read("agent", "example"))?.client.client_secret).toBe("new-secret");
});

it.each([
  ["a dynamic client", {}, {}],
  ["a CIMD client", { clientSource: "cimd" as const }, { clientId: "app", clientSecret: "new-secret" }],
])("keeps the stored credentials of %s", async (_label, extra, configured) => {
  const requests = authServer();
  const oauth = await store({ ...grant(), ...extra }, configured);
  await oauth.accessToken("agent", "example");
  expect(requests[0]!.authorization).toBe(basic("old-secret"));
});

it.each([
  [undefined, basic("old-secret"), null],
  [["client_secret_post"], null, "old-secret"],
])("authenticates a confidential client on revocation (methods: %s)", async (methods, authorization, secret) => {
  const requests = authServer(methods);
  const oauth = await store(grant(), {});
  await oauth.disconnect("agent", "example");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toMatchObject({ path: "/revoke", authorization });
  expect(requests[0]!.body.get("client_secret")).toBe(secret);
  expect(requests[0]!.body.get("token")).toBe("refresh-old");
});

it("sends only the client id when a public client revokes", async () => {
  const requests = authServer();
  const oauth = await store(grant({ client_secret: undefined }), {});
  await oauth.disconnect("agent", "example");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.authorization).toBeNull();
  expect(Object.fromEntries(requests[0]!.body)).toEqual({ token: "refresh-old", client_id: "app" });
});

it.each([
  ["a none hint", "none", ["client_secret_basic", "none"]],
  ["a POST hint and no advertised methods", "client_secret_post", undefined],
])("ignores the token endpoint hint on revocation (%s)", async (_label, hint, methods) => {
  const requests = authServer(methods);
  const oauth = await store(grant({ token_endpoint_auth_method: hint }), {});
  await oauth.disconnect("agent", "example");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.authorization).toBe(basic("old-secret"));
  expect(Object.fromEntries(requests[0]!.body)).toEqual({ token: "refresh-old" });
});

it("form-encodes each Basic credential so reserved characters survive", async () => {
  const requests = authServer();
  const client = { client_id: "app:+ %id", client_secret: "se+cr:et %20&=é" };
  const oauth = await store(grant(client), {});
  await oauth.disconnect("agent", "example");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  // Decoded as an RFC 6749 §2.3.1 server would: split on the colon, then form-decode each half.
  const parts = atob(requests[0]!.authorization!.replace(/^Basic /, "")).split(":");
  expect(parts.map((part) => decodeURIComponent(part.replace(/\+/g, " ")))).toEqual([client.client_id, client.client_secret]);
});

it("never posts to a plain HTTP revocation endpoint but still disconnects", async () => {
  const requests = authServer(undefined, "http://auth.example.test/revoke");
  const oauth = await store(grant(), {});
  await expect(oauth.disconnect("agent", "example")).resolves.toBe(true);
  // Revocation runs in the background; wait for its discovery before checking nothing was posted.
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(requests).toHaveLength(0);
  await expect(oauth.read("agent", "example")).resolves.toBeUndefined();
});

it("revokes on Disconnect with the secret currently in the agent configuration", async () => {
  const requests = authServer();
  const work = await dirs.make("mcp-secret-");
  await fs.writeFile(path.join(work, "mcp.json"), JSON.stringify({ mcpServers: { example: { url, oauth: { clientId: "app", clientSecret: "${APP_SECRET}" } } } }));
  await fs.writeFile(path.join(work, ".env"), "APP_SECRET=new-secret\n");
  const host = credentials();
  host.save({ agentId: "a1", integration: "mcp:example", scope: { type: "team" } }, grant());
  const extension = createMcpExtension();
  await extension.start({ credentials: host, getDataDir: () => work, getConfig: () => ({}), getAgent: () => ({ id: "a1", workspaceDir: work }) } as never);
  const app = routeApp(); extension.registerRoutes(app);
  await app.routes.get("POST /mcp/oauth/disconnect")!(routeContext({ agent: "a1", server: "example" }));
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.authorization).toBe(basic("new-secret"));
  await extension.stop();
});

it("evicts abandoned sign-ins once they expire", async () => {
  authServer();
  vi.useFakeTimers({ toFake: ["Date"] });
  const oauth = await store(grant(), {});
  const startedAt = Date.now();
  const abandoned = await oauth.begin("agent", "example", url, { clientId: "app" });
  vi.setSystemTime(startedAt + 11 * 60_000);
  await oauth.begin("agent", "example", url, { clientId: "app" });
  // Back inside the TTL: only eviction can explain the flow being gone.
  vi.setSystemTime(startedAt);
  expect(oauth.cancel(abandoned.state)).toBeUndefined();
});

it("evicts other expired sign-ins when one is cancelled, keeping live ones", async () => {
  authServer();
  vi.useFakeTimers({ toFake: ["Date"] });
  const oauth = await store(grant(), {});
  const startedAt = Date.now();
  const first = await oauth.begin("agent", "example", url, { clientId: "app" });
  const second = await oauth.begin("agent", "example", url, { clientId: "app" });
  vi.setSystemTime(startedAt + 5 * 60_000);
  const live = await oauth.begin("agent", "example", url, { clientId: "app" });
  vi.setSystemTime(startedAt + 11 * 60_000);
  expect(oauth.cancel(first.state)).toBeUndefined();
  // Back inside the TTL: only eviction can explain the flow being gone.
  vi.setSystemTime(startedAt);
  expect(oauth.cancel(second.state)).toBeUndefined();
  expect(oauth.cancel(live.state)).toBeDefined();
});
