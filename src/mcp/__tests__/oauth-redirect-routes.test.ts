import fs from "node:fs/promises";
import path from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { credentials } from "./credentials.js";
import { routeApp, routeContext, tempDirs } from "./harness.js";

const dirs = tempDirs();
afterEach(async () => {
  vi.doUnmock("@modelcontextprotocol/sdk/client/auth.js");
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await dirs.cleanup();
});

type Setup = {
  exchangeError?: string;
  branding?: { name?: string; logo?: string; icon?: string };
  /** The id_token claims of the provider. */
  claims?: Record<string, string>;
  server?: Record<string, unknown>;
  serverName?: string;
  multiUser?: boolean;
  manages?: boolean;
  /** Servers of the shared catalog, which the agent turns on. */
  catalog?: Record<string, unknown>;
};

async function oauthRoutes({ exchangeError, branding, claims = { email: "me@example.test" }, server = {}, serverName = "calendar", multiUser = true, manages = true, catalog }: Setup = {}) {
  vi.doMock("@modelcontextprotocol/sdk/client/auth.js", () => ({
    discoverOAuthServerInfo: async () => ({ authorizationServerUrl: "https://auth.test", authorizationServerMetadata: { registration_endpoint: "https://auth.test/register" } }),
    registerClient: async () => ({ client_id: "client", redirect_uris: ["http://localhost:4000/api/mcp/oauth/callback"] }),
    startAuthorization: async (_url: unknown, options: { state: string }) => ({ authorizationUrl: new URL(`https://auth.test/authorize?state=${options.state}`), codeVerifier: "verifier" }),
    exchangeAuthorization: async () => {
      if (exchangeError) throw new Error(exchangeError);
      return { access_token: "access", token_type: "Bearer", id_token: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature` };
    },
    refreshAuthorization: vi.fn(),
    discoverAuthorizationServerMetadata: async () => undefined,
  }));
  const { createMcpExtension } = await import("../index.js");
  const work = await dirs.make("mcp-oauth-redirect-");
  const dataDir = catalog ? await dirs.make("mcp-oauth-catalog-") : work;
  if (catalog) await fs.writeFile(path.join(dataDir, "mcp.json"), JSON.stringify({ mcpServers: catalog }));
  await fs.writeFile(path.join(work, "mcp.json"), JSON.stringify(catalog ? { mcpServers: {}, sharedServers: Object.keys(catalog) } : { mcpServers: { [serverName]: { url: "https://calendar.test/mcp", ...server } } }));
  const extension = createMcpExtension();
  await extension.start({ credentials: credentials(), getDataDir: () => dataDir, getConfig: () => ({ branding, extensions: { multiUser: { enabled: multiUser } } }), getAgent: () => ({ id: "casey", workspace: work }) });
  const app = routeApp();
  extension.registerRoutes(app);
  return async (route: string, query: Record<string, string>, body?: unknown, requestHeaders: Record<string, string> = {}): Promise<Response> => {
    const headers = new Headers();
    return app.routes.get(route)!({
    get: routeContext(query, multiUser ? { user: { id: "user-a", role: "admin" } } : {}, manages).get,
    req: { query: (key: string) => query[key], json: async () => body, header: (key: string) => requestHeaders[key] },
    header: (key: string, value: string) => headers.set(key, value),
    json: (value: unknown) => Response.json(value, { headers }),
    text: (value: string, status = 200) => new Response(value, { status }),
    html: (value: string, status = 200) => new Response(value, { status }),
    redirect: (url: string) => new Response(null, { status: 302, headers: { Location: url } }),
  });
  };
}

describe("MCP OAuth return redirects", () => {
  it("returns a successful personal connection to its page with its query and hash", async () => {
    const request = await oauthRoutes();
    const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal", returnTo: "/agents/casey/mcp/calendar?view=tools#settings" });
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    const callback = await request("GET /mcp/oauth/callback", { code: "code", state });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/agents/casey/mcp/calendar?view=tools&oauth=connected&oauth_scope=personal#settings");
  });

  it("returns a provider denial to the team page and consumes the state once", async () => {
    const request = await oauthRoutes();
    const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "team", returnTo: "/agents/casey/edit" });
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    const callback = await request("GET /mcp/oauth/callback", { error: "access_denied", state });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/agents/casey/edit?oauth=error&oauth_scope=team&oauth_error=OAuth+connection+failed%3A+access_denied");
    const replay = await request("GET /mcp/oauth/callback", { code: "code", state });
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("OAuth state is invalid or expired");
  });

  it("returns an exchange failure to its page and prevents a second exchange", async () => {
    const request = await oauthRoutes({ exchangeError: "Token exchange unavailable" });
    const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal", returnTo: "/connections?agent=casey#google" });
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    const callback = await request("GET /mcp/oauth/callback", { code: "code", state });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/connections?agent=casey&oauth=error&oauth_scope=personal&oauth_error=Token+exchange+unavailable#google");
    const replay = await request("GET /mcp/oauth/callback", { code: "code", state });
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("OAuth state is invalid or expired");
  });

  it("keeps the return page through both scope-picker choices", async () => {
    const request = await oauthRoutes();
    const picker = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", returnTo: "/connections?agent=casey#settings" });
    const page = await picker.text();
    expect(page).toContain("Just me");
    expect(page).toContain("Whole team");
    const choices = Array.from(new JSDOM(page).window.document.querySelectorAll("a"), (link) => new URL(link.getAttribute("href")!, "http://localhost"));
    expect(choices.map((link) => link.searchParams.get("scope"))).toEqual(["personal", "team"]);
    for (const link of choices) {
      const authorization = await request("GET /mcp/oauth/authorize", Object.fromEntries(link.searchParams));
      const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
      const callback = await request("GET /mcp/oauth/callback", { code: "code", state });
      expect(callback.status).toBe(302);
      const location = new URL(callback.headers.get("Location")!, "http://localhost");
      expect(location.pathname).toBe("/connections");
      expect(location.searchParams.get("agent")).toBe("casey");
      expect(location.searchParams.get("oauth_scope")).toBe(link.searchParams.get("scope"));
      expect(location.hash).toBe("#settings");
    }
  });

  it("returns to Edit Agent after adding and authorizing an MCP server", async () => {
    const request = await oauthRoutes();
    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));
    const added = await request("POST /mcp/servers", { agent: "casey" }, { url: "https://new.test/mcp", credentialScope: "personal", returnTo: "/agents/casey/edit?section=extensions" });
    expect(added.status).toBe(200);
    const { authorizationUrl } = await added.json();
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const callback = await request("GET /mcp/oauth/callback", { code: "code", state });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/agents/casey/edit?section=extensions&oauth=connected&oauth_scope=personal");
  });

  it.each([undefined, "https://evil.example/", "//evil.example", "/a/..//evil.example", "/a/%2e%2e//evil.example", "/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "/\\evil.example", "/settings\u0000", "/settings\u007f", "/settings\u0085"])("keeps the popup result for an absent or unsafe returnTo: %j", async (returnTo) => {
    const request = await oauthRoutes();
    const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal", ...(returnTo === undefined ? {} : { returnTo }) });
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    const callback = await request("GET /mcp/oauth/callback", { code: "code", state });
    expect(callback.status).toBe(200);
    expect(callback.headers.get("Location")).toBeNull();
    expect(await callback.text()).toContain("You can close this window and return to Mage.");
  });

  it.each(["Acme", "Acme <Sheets>"])("renders %s as text in the popup return instruction", async (name) => {
    const request = await oauthRoutes({ branding: { name } });
    const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal" });
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    const callback = await request("GET /mcp/oauth/callback", { code: "code", state });

    expect(callback.status).toBe(200);
    const { document } = new JSDOM(await callback.text()).window;
    expect(document.body.textContent).toContain(`You can close this window and return to ${name}.`);
  });

  it("answers a JSON start with the provider address, which no cache may keep", async () => {
    const request = await oauthRoutes();
    const start = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal" }, undefined, { Accept: "application/json" });
    expect(start.status).toBe(200);
    expect(start.headers.get("Cache-Control")).toBe("no-store");
    expect(start.headers.get("Location")).toBeNull();
    const body = await start.json() as { authorizationUrl: string };
    expect(Object.keys(body)).toEqual(["authorizationUrl"]);
    expect(body.authorizationUrl).toMatch(/^https:\/\/auth\.test\/authorize\?state=.+/);
    const state = new URL(body.authorizationUrl).searchParams.get("state")!;
    expect((await request("GET /mcp/oauth/callback", { code: "code", state })).status).toBe(200);
  });

  it("refuses a JSON start without a scope instead of showing the scope page", async () => {
    const request = await oauthRoutes();
    const start = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar" }, undefined, { Accept: "application/json" });
    expect(start.status).toBe(400);
    expect(await start.text()).toBe("Invalid credential scope");
  });

  it("keeps the refusal of an unknown server for a JSON start", async () => {
    const request = await oauthRoutes();
    const start = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "nope", scope: "personal" }, undefined, { Accept: "application/json" });
    expect(start.status).toBe(404);
    expect(await start.text()).toBe("Unknown OAuth MCP server");
  });

  it("redirects for any other Accept value", async () => {
    const request = await oauthRoutes();
    const start = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal" }, undefined, { Accept: "text/html,application/json" });
    expect(start.status).toBe(302);
    expect(start.headers.get("Location")).toContain("https://auth.test/authorize?state=");
  });

  it("keeps expired and missing flows on the popup error page", async () => {
    const request = await oauthRoutes();
    const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal", returnTo: "/connections" });
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
    const callbacks: Record<string, string>[] = [{ code: "code", state }, { error: "access_denied", state: "missing" }];
    for (const query of callbacks) {
      const callback = await request("GET /mcp/oauth/callback", query);
      expect(callback.status).toBe(400);
      expect(callback.headers.get("Location")).toBeNull();
      expect(await callback.text()).toContain("You can close this window and return to Mage.");
    }
  });
});

type Routes = Awaited<ReturnType<typeof oauthRoutes>>;

/** What a person reads on a returned page. */
async function read(response: Response) {
  const { document } = new JSDOM(await response.text()).window;
  // The page in reading order: brand, heading, status message, then the optional note.
  const heading = document.querySelector("h1")!;
  const status = document.querySelector('[role="status"]')!;
  const brand = heading.previousElementSibling!;
  return {
    document,
    logo: brand.querySelector("img")?.getAttribute("src") ?? null,
    mark: brand.querySelector("svg") !== null,
    title: document.title,
    brand: brand.textContent,
    heading: heading.textContent,
    message: status.textContent,
    icon: status.querySelector('[role="img"]')?.getAttribute("aria-label") ?? null,
    note: status.parentElement!.querySelector('[role="status"] + p')?.textContent ?? null,
    choices: Array.from(document.querySelectorAll("a"), (link) => link.textContent),
  };
}

async function connect(request: Routes, outcome: Record<string, string> = { code: "code" }) {
  const authorization = await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", scope: "personal" });
  const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
  return read(await request("GET /mcp/oauth/callback", { ...outcome, state }));
}

describe("MCP connection result page", () => {
  it("names the connected account", async () => {
    const page = await connect(await oauthRoutes());
    expect(page).toMatchObject({ title: "Connected · Mage", brand: "Mage", heading: "Connected", message: "Connected as me@example.test.", icon: "Success", note: "You can close this window and return to Mage." });
  });

  it("says that the server is connected when the provider reveals no account", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
    const page = await connect(await oauthRoutes({ claims: {} }));
    expect(page).toMatchObject({ heading: "Connected", message: "MCP server connected.", icon: "Success" });
  });

  it("shows an account that contains HTML as text", async () => {
    const page = await connect(await oauthRoutes({ claims: { email: "<b>me</b>@example.test" } }));
    expect(page.message).toBe("Connected as <b>me</b>@example.test.");
    expect(page.document.querySelector("b")).toBeNull();
  });

  it("keeps the text of a failure that the provider did not send", async () => {
    const page = await connect(await oauthRoutes({ exchangeError: "Token exchange <b>unavailable</b>" }));
    expect(page).toMatchObject({ heading: "Connection failed", message: "Token exchange <b>unavailable</b>", icon: "Error" });
    expect(page.document.querySelector("b")).toBeNull();
  });

  it("gives the error of the provider as plain text", async () => {
    const page = await connect(await oauthRoutes(), { error: "access_denied<img src=x>" });
    expect(page).toMatchObject({ title: "Connection failed · Mage", heading: "Connection failed", message: "The provider returned an error: access_denied<img src=x>", icon: "Error", note: "You can close this window and return to Mage." });
    expect(page.document.querySelector("img")).toBeNull();
  });
});

/** The choice page, which a connect link with no scope gives. */
async function choose(request: Routes, query: Record<string, string> = {}) {
  return read(await request("GET /mcp/oauth/authorize", { agent: "casey", server: "calendar", ...query }));
}

describe("MCP OAuth connection choice page", () => {
  it("names the server by its card label and offers both choices", async () => {
    const page = await choose(await oauthRoutes({ server: { displayName: "Google <Work>" } }));
    expect(page).toMatchObject({ title: "Who is this connection for? · Mage", brand: "Mage", heading: "Who is this connection for?", message: "You’re connecting Google <Work>.", icon: null, note: null, choices: ["Just me", "Whole team"] });
  });

  it("uses the server name with a capital first letter when the card has no label", async () => {
    const page = await choose(await oauthRoutes());
    expect(page.message).toBe("You’re connecting Calendar.");
    expect(page.document.querySelector("a")?.getAttribute("href")).toBe("/api/mcp/oauth/authorize?agent=casey&server=calendar&scope=personal");
  });

  it("shows only Just me to a member who cannot manage the agent", async () => {
    const page = await choose(await oauthRoutes({ manages: false }));
    expect(page).toMatchObject({ choices: ["Just me"], note: null });
  });

  it("shows only Whole team and the sign-in note without a user account", async () => {
    const page = await choose(await oauthRoutes({ multiUser: false, branding: { name: "Acme" } }));
    expect(page).toMatchObject({ choices: ["Whole team"], note: "Sign in with a Acme user account to connect just for yourself." });
  });

  it.each([
    ["the configured logo before the icon", { logo: "logo.svg", icon: "icon.png" }, "/api/branding/logo"],
    ["the configured icon without a logo", { icon: "icon.png" }, "/api/branding/icon"],
    ["the Mage mark without both", {}, null],
  ])("shows %s", async (_case, branding, source) => {
    const page = await choose(await oauthRoutes({ branding: { name: "Acme", ...branding } }));
    expect(page.brand).toBe("Acme");
    expect(page.logo).toBe(source);
    expect(page.mark).toBe(source === null);
  });

  it("reads the label of a shared catalog server, with no network call", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    const page = await choose(await oauthRoutes({ catalog: { calendar: { url: "https://calendar.test/mcp", serverTitle: "Team calendar" } } }));
    expect(page.message).toBe("You’re connecting Team calendar.");
    expect(fetch).not.toHaveBeenCalled();
  });
});
