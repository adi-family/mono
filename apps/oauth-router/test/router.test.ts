// @ts-expect-error The project has the types of Workers only, but this suite runs in Node.
import { createServer } from "node:http";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

import { handle } from "../src/router";
import { signState, verifyState } from "../src/state";
import type { Env } from "../src/types";

const NOW = 1_700_000_000_000; // fixed epoch ms so signed state is deterministic

function env(overrides: Partial<Env> = {}): Env {
  return {
    STATE_SECRET: "test-secret",
    APP_URL: "https://app.example",
    GOOGLE_CLIENT_ID: "gid",
    GOOGLE_CLIENT_SECRET: "gsecret",
    ...overrides,
  } as Env;
}

/** Run a login and pull out the signed state and the cookie it set, as a browser sends it back. */
async function login(
  e: Env,
  path = "https://router.example/login/google",
): Promise<{
  location: URL;
  state: string;
  cookie: string;
}> {
  const res = await handle(new Request(path), e, NOW);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  const state = location.searchParams.get("state")!;
  const cookie = res.headers.get("set-cookie")!.split(";")[0];
  return { location, state, cookie };
}

/**
 * A browser as the router sees it: it keeps the cookies it is given by name, and sends back every
 * one it has. So nothing here has to know what a sign-in calls its cookie.
 */
function browser(e: Env) {
  const cookies = new Map<string, string>();
  const cookieHeader = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");

  async function open(url: string): Promise<Response> {
    const res = await handle(new Request(url, { headers: { cookie: cookieHeader() } }), e, NOW);
    const set = res.headers.get("set-cookie");
    if (set) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(set)!;
      if (/; Max-Age=0\b/.test(set)) cookies.delete(name);
      else cookies.set(name, value);
    }
    return res;
  }

  /** Start a sign-in. Answers the address the provider returns to once the person has approved. */
  async function signIn(code = "CODE"): Promise<string> {
    const res = await open("https://router.example/login/google");
    const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
    return `https://router.example/callback/google?${new URLSearchParams({ code, state })}`;
  }

  return { cookies, cookieHeader, open, signIn };
}

/** A provider that answers every code with a token named after it. */
function stubExchange() {
  const exchange = vi.fn(async (_url: string, init: RequestInit) =>
    tokenResponse({ access_token: `token for ${(init.body as URLSearchParams).get("code")}` }),
  );
  vi.stubGlobal("fetch", exchange);
  return exchange;
}

/** The token that a callback hands to the app. */
async function deliveredToken(res: Response): Promise<string | null> {
  expect(res.status, await res.text()).toBe(302);
  const { hash } = new URL(res.headers.get("location")!);
  return new URLSearchParams(hash.slice(1)).get("access_token");
}

function tokenResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const realFetch = globalThis.fetch;
const servers: { close(): void; closeAllConnections(): void }[] = [];

/** A server on this machine that plays one host. Returns its address. */
async function host(answer: (received: string) => Response | Promise<Response>): Promise<string> {
  const server = createServer(async (req: any, res: any) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const response = await answer(`${req.method} ${body}`);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    // Node would hold the head back until there is a body to send with it.
    res.flushHeaders();
    res.end(await response.text());
  });
  servers.push(server);
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  return `http://127.0.0.1:${server.address().port}/`;
}

/** Put a host with this answer in the provider's place. The `fetch` is Node's own, since a stubbed
 * one would follow no redirect and lose no connection. */
async function playTokenEndpoint(answer: () => Response): Promise<void> {
  const provider = await host(answer);
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => realFetch(provider, init));
}

/**
 * Put a host in the provider's place that falls silent when it has the request, or when the router
 * has the head of its answer. The router's time limit runs out at that moment, not by a clock.
 */
async function playSilence(after: "request" | "head"): Promise<void> {
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    expect(ms).toBe(15_000);
    return limit.signal;
  });
  const provider = await host(() => {
    if (after === "head") return new Response(new ReadableStream());
    limit.abort();
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    const res = await realFetch(provider, init);
    // In a task of its own, before which the router always gets to read the body. An abort right here
    // would still end the wait for the head, and a limit on no more than that would pass.
    setTimeout(() => limit.abort());
    return res;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

describe("health", () => {
  it("reports the enabled providers", async () => {
    const res = await handle(new Request("https://router.example/health"), env(), NOW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service: "adi-oauth-router", providers: ["google"] });
  });
});

describe("login", () => {
  it("redirects to Google's authorize endpoint with the expected params", async () => {
    const { location, state } = await login(env());
    expect(location.origin + location.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(location.searchParams.get("client_id")).toBe("gid");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://router.example/callback/google",
    );
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(state.length).toBeGreaterThan(0);
  });

  it("404s an unconfigured provider", async () => {
    const res = await handle(new Request("https://router.example/login/github"), env(), NOW);
    expect(res.status).toBe(404);
  });

  it("400s a redirect target that is not allow-listed", async () => {
    const res = await handle(
      new Request("https://router.example/login/google?redirect=https://evil.example/"),
      env(),
      NOW,
    );
    expect(res.status).toBe(400);
  });

  it("sends the provider the ROUTER_URL callback, not the request's own host", async () => {
    // On Pages the project also answers on <project>.pages.dev, and that host is not what is
    // registered with the provider — so the redirect URI has to come from ROUTER_URL.
    const e = env({ ROUTER_URL: "https://oauth-router.withadi.dev" });
    const { location } = await login(e, "https://oauth-router.withadi.dev/login/google");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://oauth-router.withadi.dev/callback/google",
    );
  });

  it("bounces a login that arrived on a non-canonical host to ROUTER_URL", async () => {
    // Otherwise the nonce cookie would be set on the pages.dev host and the callback, which
    // lands on the custom domain, would never see it.
    const e = env({ ROUTER_URL: "https://oauth-router.withadi.dev" });
    const res = await handle(
      new Request("https://adi-oauth-router.pages.dev/login/google?scope=openid"),
      e,
      NOW,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://oauth-router.withadi.dev/login/google?scope=openid",
    );
    // Nothing was committed to yet, so no nonce cookie rides along.
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("ignores a malformed ROUTER_URL rather than failing the login", async () => {
    const e = env({ ROUTER_URL: "not a url" });
    const { location } = await login(e);
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://router.example/callback/google",
    );
  });
});

describe("callback", () => {
  it("exchanges the code and redirects the token back to the app", async () => {
    const e = env();
    const { state, cookie } = await login(e);

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      tokenResponse({
        access_token: "AT",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid email",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await handle(
      new Request(
        `https://router.example/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
      e,
      NOW + 5_000,
    );

    expect(res.status).toBe(302);
    const dest = new URL(res.headers.get("location")!);
    expect(dest.origin + dest.pathname).toBe("https://app.example/");
    const frag = new URLSearchParams(dest.hash.slice(1));
    expect(frag.get("provider")).toBe("google");
    expect(frag.get("access_token")).toBe("AT");
    expect(frag.get("token_type")).toBe("Bearer");
    expect(frag.get("expires_in")).toBe("3600");

    // The exchange hit Google's token endpoint with the code.
    expect(fetchMock).toHaveBeenCalledOnce();
    const [calledUrl] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://oauth2.googleapis.com/token");
  });

  it("exchanges the code against the same pinned redirect_uri the login used", async () => {
    // OAuth requires the two to match exactly; both have to read ROUTER_URL, not the Host.
    const e = env({ ROUTER_URL: "https://oauth-router.withadi.dev" });
    const { state, cookie } = await login(e, "https://oauth-router.withadi.dev/login/google");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      tokenResponse({ access_token: "AT" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await handle(
      new Request(
        `https://oauth-router.withadi.dev/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
        { headers: { cookie } },
      ),
      e,
      NOW + 5_000,
    );

    const body = fetchMock.mock.calls[0][1]!.body as URLSearchParams;
    expect(body.get("redirect_uri")).toBe("https://oauth-router.withadi.dev/callback/google");
  });

  it("keeps the refresh_token out of the fragment unless opted in", async () => {
    const e = env();
    const { state, cookie } = await login(e);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tokenResponse({ access_token: "AT", refresh_token: "RT" })),
    );

    const res = await handle(
      new Request(
        `https://router.example/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
      e,
      NOW + 5_000,
    );
    const frag = new URLSearchParams(new URL(res.headers.get("location")!).hash.slice(1));
    expect(frag.has("refresh_token")).toBe(false);
  });

  it("forwards the refresh_token when INCLUDE_REFRESH_TOKEN=true", async () => {
    const e = env({ INCLUDE_REFRESH_TOKEN: "true" });
    const { state, cookie } = await login(e);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tokenResponse({ access_token: "AT", refresh_token: "RT" })),
    );

    const res = await handle(
      new Request(
        `https://router.example/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
      e,
      NOW + 5_000,
    );
    const frag = new URLSearchParams(new URL(res.headers.get("location")!).hash.slice(1));
    expect(frag.get("refresh_token")).toBe("RT");
  });

  it("rejects a callback whose state is forged", async () => {
    const res = await handle(
      new Request("https://router.example/callback/google?code=CODE&state=forged", {
        headers: { cookie: "oauth_nonce_google=whatever" },
      }),
      env(),
      NOW,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a callback whose nonce cookie is missing", async () => {
    const e = env();
    const { state } = await login(e);
    const res = await handle(
      new Request(
        `https://router.example/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
      ),
      e,
      NOW + 5_000,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a cookie that matches the state in its name only", async () => {
    const e = env();
    const { state, cookie } = await login(e);
    const [name, nonce] = cookie.split("=");
    const res = await handle(
      new Request(
        `https://router.example/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
        { headers: { cookie: `${name}=${nonce.slice(0, 8)}` } },
      ),
      e,
      NOW + 5_000,
    );
    expect([res.status, await res.text()]).toEqual([400, "state / cookie mismatch\n"]);
  });

  it("forwards a provider-side error to the app as a fragment", async () => {
    const e = env();
    const { state, cookie } = await login(e);
    const res = await handle(
      new Request(
        `https://router.example/callback/google?error=access_denied&state=${encodeURIComponent(state)}`,
        { headers: { cookie } },
      ),
      e,
      NOW + 5_000,
    );
    expect(res.status).toBe(302);
    const frag = new URLSearchParams(new URL(res.headers.get("location")!).hash.slice(1));
    expect(frag.get("error")).toBe("access_denied");
    expect(frag.get("provider")).toBe("google");
  });

  it("redirects with an error when the token exchange fails", async () => {
    const e = env();
    const { state, cookie } = await login(e);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tokenResponse({ error: "invalid_grant" }, 400)),
    );

    const res = await handle(
      new Request(
        `https://router.example/callback/google?code=CODE&state=${encodeURIComponent(state)}`,
        {
          headers: { cookie },
        },
      ),
      e,
      NOW + 5_000,
    );
    expect(res.status).toBe(302);
    const frag = new URLSearchParams(new URL(res.headers.get("location")!).hash.slice(1));
    expect(frag.get("error")).toBe("token_exchange_failed");
  });

  it.each(["code=CODE", "error=access_denied"])(
    "keeps the query string of the return address (%s)",
    async (answer) => {
      // The control panel puts the id of the sign-in there, and finds the secret it is for by it.
      const returnTo = "http://app.adi/settings/secrets?signin=ab12";
      const e = env({ APP_URL: "http://app.adi" });
      const { state, cookie } = await login(
        e,
        `https://router.example/login/google?${new URLSearchParams({ redirect: returnTo })}`,
      );
      stubExchange();

      const res = await handle(
        new Request(
          `https://router.example/callback/google?${answer}&state=${encodeURIComponent(state)}`,
          { headers: { cookie } },
        ),
        e,
        NOW + 5_000,
      );
      const [address, fragment] = res.headers.get("location")!.split("#");
      expect(address).toBe(returnTo);
      expect(new URLSearchParams(fragment).get("provider")).toBe("google");
    },
  );

  it.each([
    ["https://router.example", ["Secure"]],
    ["http://localhost:8788", []],
  ])("sets and clears the cookie with the same attributes on %s", async (origin, secure) => {
    const e = env();
    const started = await handle(new Request(`${origin}/login/google`), e, NOW);
    const [set, ...setWith] = started.headers.get("set-cookie")!.split("; ");
    expect(setWith).toEqual(["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=600", ...secure]);

    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    const finished = await handle(
      new Request(`${origin}/callback/google?error=access_denied&state=${state}`, {
        headers: { cookie: set },
      }),
      e,
      NOW,
    );
    const [cleared, ...clearedWith] = finished.headers.get("set-cookie")!.split("; ");
    expect(cleared).toBe(`${set.split("=")[0]}=`);
    expect(clearedWith).toEqual(["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0", ...secure]);
  });
});

describe("sign-ins that are open in one browser at once", () => {
  it.each([
    ["the order they started in", ["first", "second"]],
    ["the opposite order", ["second", "first"]],
  ])("finish in %s", async (_order, codes) => {
    stubExchange();
    const person = browser(env());
    const returns = new Map([
      ["first", await person.signIn("first")],
      ["second", await person.signIn("second")],
    ]);

    for (const code of codes) {
      const res = await person.open(returns.get(code)!);
      expect(await deliveredToken(res)).toBe(`token for ${code}`);
    }
    expect(person.cookies.size).toBe(0);
  });

  it("survive a return that belongs to somebody else's sign-in", async () => {
    // Login CSRF: the state is genuine, but this browser never started that sign-in.
    const exchange = stubExchange();
    const person = browser(env());
    const own = await person.signIn("own");

    const res = await person.open(await browser(env()).signIn("foreign"));
    expect([res.status, await res.text()]).toEqual([400, "state / cookie mismatch\n"]);
    expect(exchange).not.toHaveBeenCalled();

    expect(await deliveredToken(await person.open(own))).toBe("token for own");
  });

  it("survive a return whose state was changed", async () => {
    const exchange = stubExchange();
    const person = browser(env());
    const own = new URL(await person.signIn("own"));

    // The nonce is the one this browser has a cookie for, so only the signature gives it away.
    const claims = await verifyState(
      own.searchParams.get("state")!,
      "test-secret",
      600,
      NOW / 1000,
    );
    const changed = new URL(own);
    changed.searchParams.set(
      "state",
      await signState({ ...claims!, r: "https://app.example/elsewhere" }, "another-secret"),
    );
    const res = await person.open(changed.toString());
    expect([res.status, await res.text()]).toEqual([400, "invalid or expired state\n"]);
    expect(exchange).not.toHaveBeenCalled();

    expect(await deliveredToken(await person.open(own.toString()))).toBe("token for own");
  });

  it("finish once each", async () => {
    const exchange = stubExchange();
    const person = browser(env());
    const callback = await person.signIn();

    expect(await deliveredToken(await person.open(callback))).toBe("token for CODE");
    const again = await person.open(callback);
    expect([again.status, await again.text()]).toEqual([400, "state / cookie mismatch\n"]);
    expect(exchange).toHaveBeenCalledOnce();
  });

  it("finish with the cookie name of the deployment before this one", async () => {
    stubExchange();
    const person = browser(env());
    const before = await person.signIn("before");
    const [nonce] = person.cookies.values();
    person.cookies.clear();
    person.cookies.set("oauth_nonce_google", nonce);
    const after = await person.signIn("after");

    expect(await deliveredToken(await person.open(before))).toBe("token for before");
    expect(person.cookies.has("oauth_nonce_google")).toBe(false);
    expect(await deliveredToken(await person.open(after))).toBe("token for after");
  });

  it("fit into one Cookie header, as many as a browser keeps", async () => {
    // Chrome keeps at most 180 cookies for a site, and Cloudflare accepts a header of 16 KB.
    stubExchange();
    const person = browser(env());
    const first = await person.signIn("first");
    for (let open = 1; open < 180; open++) await person.signIn();

    expect(person.cookies.size).toBe(180);
    expect(person.cookieHeader().length).toBeLessThan(16 * 1024);
    expect(await deliveredToken(await person.open(first))).toBe("token for first");
  });
});

describe("refresh", () => {
  it("exchanges a refresh token for a fresh access token", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      tokenResponse({
        access_token: "AT2",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "RT2",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await handle(
      new Request("https://router.example/refresh/google", {
        method: "POST",
        body: JSON.stringify({ refresh_token: "RT1" }),
      }),
      env(),
      NOW,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      provider: "google",
      access_token: "AT2",
      expires_in: 3600,
      refresh_token: "RT2",
    });

    // It hit the token endpoint with grant_type=refresh_token + the refresh token.
    expect(fetchMock).toHaveBeenCalledOnce();
    const body = fetchMock.mock.calls[0][1]!.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("RT1");
  });

  it.each(["{}", "null", "5", "[]", '"x"'])("400s a missing refresh_token (%s)", async (body) => {
    const res = await handle(
      new Request("https://router.example/refresh/google", { method: "POST", body }),
      env(),
      NOW,
    );
    expect([res.status, await res.text()]).toEqual([400, "missing refresh_token\n"]);
  });

  it("404s an unconfigured provider", async () => {
    const res = await handle(
      new Request("https://router.example/refresh/github", {
        method: "POST",
        body: JSON.stringify({ refresh_token: "x" }),
      }),
      env(),
      NOW,
    );
    expect(res.status).toBe(404);
  });

  it("502s when the provider rejects the refresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tokenResponse({ error: "invalid_grant" }, 400)),
    );
    const res = await handle(
      new Request("https://router.example/refresh/google", {
        method: "POST",
        body: JSON.stringify({ refresh_token: "stale" }),
      }),
      env(),
      NOW,
    );
    expect(res.status).toBe(502);
  });
});

describe("a token endpoint that redirects to another host", () => {
  /** What reached the other host. */
  let elsewhere: string[] = [];

  async function redirectTokenEndpoint(status: number) {
    const other = await host((received) => {
      elsewhere.push(received);
      return tokenResponse({ access_token: "not from the provider" });
    });
    await playTokenEndpoint(() => Response.redirect(other, status));
  }

  afterEach(() => {
    elsewhere = [];
  });

  it.each([302, 307, 308])("fails a sign-in with http %i", async (status) => {
    await redirectTokenEndpoint(status);
    const person = browser(env());
    const res = await person.open(await person.signIn());

    expect(elsewhere).toEqual([]);
    expect(res.status).toBe(302);
    const { hash } = new URL(res.headers.get("location")!);
    expect(Object.fromEntries(new URLSearchParams(hash.slice(1)))).toEqual({
      provider: "google",
      error: "token_exchange_failed",
      error_description: `non-JSON token response (http ${status})`,
    });
  });

  it.each([302, 307, 308])("fails a refresh with http %i", async (status) => {
    await redirectTokenEndpoint(status);
    const res = await handle(
      new Request("https://router.example/refresh/google", {
        method: "POST",
        body: JSON.stringify({ refresh_token: "RT" }),
      }),
      env(),
      NOW,
    );

    expect(elsewhere).toEqual([]);
    expect([res.status, await res.text()]).toEqual([
      502,
      `token refresh failed: non-JSON token response (http ${status})\n`,
    ]);
  });
});

/** An answer that announces more than it sends before the connection closes. */
function cutOff(status: number): Response {
  return new Response("{", { status, headers: { "content-length": "100", connection: "close" } });
}

describe.each([
  ["a token response that breaks off", () => cutOff(200), "network error: "],
  ["a redirect that breaks off", () => cutOff(307), "network error: "],
  ["the JSON value null", () => tokenResponse(null), "token response had no access_token"],
  ["a redirect whose body is null", () => tokenResponse(null, 307), "http 307"],
])("a token endpoint that answers with %s", (_name, answer, reason) => {
  beforeEach(() => playTokenEndpoint(answer));
  failsWith(reason);
});

describe.each(["request", "head"] as const)("a token endpoint silent after the %s", (after) => {
  beforeEach(() => playSilence(after));
  failsWith("the provider sent no complete answer within 15 seconds");
});

/** Whatever keeps a provider from giving a token, both flows end alike. */
function failsWith(reason: string) {
  it("ends a sign-in in the app, with the reason", async () => {
    const person = browser(env());
    const res = await person.open(await person.signIn());

    expect(res.status).toBe(302);
    const { hash } = new URL(res.headers.get("location")!);
    expect(Object.fromEntries(new URLSearchParams(hash.slice(1)))).toEqual({
      provider: "google",
      error: "token_exchange_failed",
      error_description: expect.stringMatching(`^${reason}`),
    });
    expect(person.cookies.size).toBe(0);
  });

  it("fails a refresh with the reason", async () => {
    const res = await handle(
      new Request("https://router.example/refresh/google", {
        method: "POST",
        body: JSON.stringify({ refresh_token: "RT" }),
      }),
      env(),
      NOW,
    );

    expect([res.status, await res.text()]).toEqual([
      502,
      expect.stringMatching(`^token refresh failed: ${reason}`),
    ]);
  });
}
