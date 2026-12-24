/**
 * The OAuth router. One deployment fronts many providers; every flow is two hops through here:
 *
 * 1. `GET /login/<provider>?redirect=<app-url>&scope=<optional>`
 *    → build the provider's authorize URL and 302 the browser to it. What the callback will
 *      need — provider, validated redirect target, CSRF nonce — is packed into a signed
 *      `state` ({@link signState}) and the nonce is also dropped as a cookie.
 *
 * 2. `GET /callback/<provider>?code=&state=`  (the URL registered with the provider)
 *    → verify `state` + the nonce cookie, exchange `code` for a token server-to-server, then
 *      302 the browser back to the app with the token in the URL fragment
 *      ({@link deliveryUrl}). Provider-side errors (`?error=`) are forwarded the same way.
 *
 * The router keeps no state between the two hops: trust comes from the signed `state`, not a
 * session store. `GET /` / `GET /health` report which providers are enabled.
 */

import { redirectTo, json, problem } from "./http";
import { enabledProviders, resolveProvider, type ResolvedProvider } from "./providers";
import { allowedRedirect, deliveryUrl } from "./redirect";
import { randomNonce, signState, verifyState } from "./state";
import type { Env } from "./types";

/** How long a signed `state` (and its nonce cookie) stays valid — one login attempt. */
const STATE_TTL_SECONDS = 600;

/**
 * How long a provider has for its whole answer to a token request. `fetch` sets no limit of its own.
 * This has to stay below the 30 seconds that a panel waits when a paired machine refreshes a token
 * (`CONTROL_TIMEOUT` in `crates/adi-app/src/node.rs`), or the reason of a failure comes too late.
 */
const TOKEN_TIMEOUT_SECONDS = 15;

/** The token endpoint's JSON response — the standard OAuth2 fields, plus OIDC `id_token`. */
interface TokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

/**
 * Route a request. `now` (epoch ms) is injected so tests can pin the clock; production
 * passes the default.
 */
export async function handle(
  request: Request,
  env: Env,
  now: number = Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  const segments = url.pathname.split("/").filter(Boolean);

  if (request.method === "GET" && (segments.length === 0 || segments[0] === "health")) {
    return json({ service: "adi-oauth-router", providers: enabledProviders(env) });
  }

  if (request.method === "GET" && segments.length === 2 && segments[0] === "login") {
    // Start the flow on the canonical origin or not at all: the nonce cookie is set here and
    // read back on the callback, and Pages answers on `*.pages.dev` too (see routerOrigin).
    // A login begun on one of those hosts would drop its cookie on the wrong domain and die
    // at the callback with "state / cookie mismatch"; bouncing first makes it just work.
    const canonical = routerOrigin(url, env);
    if (canonical !== url.origin) {
      return redirectTo(new URL(url.pathname + url.search, canonical).toString());
    }
    return handleLogin(url, segments[1], env, now);
  }

  if (request.method === "GET" && segments.length === 2 && segments[0] === "callback") {
    return handleCallback(url, segments[1], request, env, now);
  }

  if (request.method === "POST" && segments.length === 2 && segments[0] === "refresh") {
    return handleRefresh(segments[1], request, env);
  }

  return problem(404, "not found");
}

/**
 * `POST /refresh/<provider>` with `{ refresh_token }` → mint a fresh access token, server-to-
 * server. This is what lets a stored OAuth secret renew without the user re-authorizing: the
 * app holds the refresh token, the client secret stays here, and only the router talks to the
 * provider. The refresh token is the credential, so no extra auth is imposed. Returns JSON
 * `{ provider, access_token, token_type, expires_in, scope, refresh_token? }` — a provider may
 * rotate the refresh token, so a new one is passed back when present.
 */
async function handleRefresh(providerId: string, request: Request, env: Env): Promise<Response> {
  const provider = resolveProvider(providerId, env);
  if (!provider) return problem(404, `unknown or unconfigured provider: ${providerId}`);

  let body: { refresh_token?: unknown } | null;
  try {
    body = (await request.json()) as { refresh_token?: unknown } | null;
  } catch {
    return problem(400, "expected a JSON body { refresh_token }");
  }
  const refreshToken = typeof body?.refresh_token === "string" ? body.refresh_token : "";
  if (!refreshToken) return problem(400, "missing refresh_token");

  const result = await postToken(
    provider,
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
    }),
  );
  if (!result.ok) return problem(502, `token refresh failed: ${result.error}`);

  const token = result.token;
  return json({
    provider: providerId,
    access_token: token.access_token,
    token_type: token.token_type,
    expires_in: token.expires_in,
    scope: token.scope,
    refresh_token: token.refresh_token,
  });
}

/** Build the authorize redirect and set the CSRF nonce cookie. */
async function handleLogin(url: URL, providerId: string, env: Env, now: number): Promise<Response> {
  const provider = resolveProvider(providerId, env);
  if (!provider) return problem(404, `unknown or unconfigured provider: ${providerId}`);

  const redirect = allowedRedirect(url.searchParams.get("redirect"), env);
  if (!redirect) return problem(400, "redirect target is missing or not allow-listed");

  const nonce = randomNonce();
  const state = await signState(
    { p: providerId, r: redirect, n: nonce, t: Math.floor(now / 1000) },
    env.STATE_SECRET,
  );

  const scopeOverride = url.searchParams.get("scope");
  const scopes = scopeOverride ? scopeOverride.split(/[\s,]+/).filter(Boolean) : provider.scopes;

  const authorize = new URL(provider.authUrl);
  const p = authorize.searchParams;
  p.set("client_id", provider.clientId);
  p.set("redirect_uri", callbackUri(url, providerId, env));
  p.set("response_type", "code");
  p.set("scope", scopes.join(provider.scopeSeparator ?? " "));
  p.set("state", state);
  for (const [k, v] of Object.entries(provider.authParams ?? {})) p.set(k, v);

  return redirectTo(authorize.toString(), nonceCookie(providerId, nonce, isHttps(url)));
}

/** Verify the round-trip, exchange the code, and deliver the token to the app. */
async function handleCallback(
  url: URL,
  providerId: string,
  request: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const provider = resolveProvider(providerId, env);
  if (!provider) return problem(404, `unknown or unconfigured provider: ${providerId}`);

  const stateToken = url.searchParams.get("state");
  const state = stateToken
    ? await verifyState(stateToken, env.STATE_SECRET, STATE_TTL_SECONDS, Math.floor(now / 1000))
    : null;
  if (!state || state.p !== providerId) return problem(400, "invalid or expired state");

  // Double-submit CSRF check: the nonce in the signed state must match the cookie we set.
  const cookieName = [
    nonceCookieName(providerId, state.n),
    // The name that all sign-ins with a provider shared before each had its own. One that was open
    // during that deploy comes back with it, so this can go STATE_TTL_SECONDS after the deploy.
    `oauth_nonce_${providerId}`,
  ].find((name) => readCookie(request, name) === state.n);
  if (!cookieName) return problem(400, "state / cookie mismatch");

  // Whatever the outcome from here on, this sign-in is over. A refusal above clears nothing: the
  // cookies it came with belong to other sign-ins, which can still finish.
  const clearCookie = clearNonceCookie(cookieName, isHttps(url));

  // The delivery target is re-validated (env may have changed since login).
  const target = allowedRedirect(state.r, env);
  if (!target) return problem(400, "redirect target is no longer allow-listed", clearCookie);

  // The provider bounced the user back with an error instead of a code — forward it.
  const providerError = url.searchParams.get("error");
  if (providerError) {
    return redirectTo(
      deliveryUrl(target, {
        provider: providerId,
        error: providerError,
        error_description: url.searchParams.get("error_description") ?? undefined,
      }),
      clearCookie,
    );
  }

  const code = url.searchParams.get("code");
  if (!code) return problem(400, "missing authorization code", clearCookie);

  const result = await exchangeCode(provider, code, callbackUri(url, providerId, env));
  if (!result.ok) {
    return redirectTo(
      deliveryUrl(target, {
        provider: providerId,
        error: "token_exchange_failed",
        error_description: result.error,
      }),
      clearCookie,
    );
  }

  const token = result.token;
  const delivered: Record<string, string | undefined> = {
    provider: providerId,
    access_token: token.access_token,
    token_type: token.token_type,
    expires_in: token.expires_in != null ? String(token.expires_in) : undefined,
    scope: token.scope,
    id_token: token.id_token,
  };
  if (env.INCLUDE_REFRESH_TOKEN === "true" && token.refresh_token) {
    delivered.refresh_token = token.refresh_token;
  }
  return redirectTo(deliveryUrl(target, delivered), clearCookie);
}

/** The result of a token-endpoint POST: the parsed token, or a reason it failed. */
type TokenResult = { ok: true; token: TokenResponse } | { ok: false; error: string };

/** Exchange an authorization code for a token, server-to-server. */
function exchangeCode(
  provider: ResolvedProvider,
  code: string,
  redirectUri: string,
): Promise<TokenResult> {
  return postToken(
    provider,
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
    }),
  );
}

/**
 * POST `body` to a provider's token endpoint and parse the JSON token response. Shared by the
 * authorization-code exchange and the refresh-token exchange — both hit the same endpoint with
 * the same content type and the same success/error shape.
 *
 * A redirect is not followed, and is an error like any other status. A token endpoint has none to
 * give. `fetch` would take the answer of whatever host it names for the provider's, and on a 307 or
 * 308 send the client secret there.
 *
 * Never throws. No caller would catch it, and a sign-in that fails still has to return to the app.
 * The body is read in the same `try` as the request, since the connection can be lost after the
 * status has come. The provider can fall silent then too, so the time limit is on both.
 */
async function postToken(provider: ResolvedProvider, body: URLSearchParams): Promise<TokenResult> {
  const limit = AbortSignal.timeout(TOKEN_TIMEOUT_SECONDS * 1000);
  let res: Response;
  let text: string;
  try {
    res = await fetch(provider.tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        // GitHub returns form-encoded unless asked for JSON; Google always returns JSON.
        accept: "application/json",
        "user-agent": "adi-oauth-router",
      },
      body,
      redirect: "manual",
      signal: limit,
    });
    text = await res.text();
  } catch (e) {
    const error = limit.aborted
      ? `the provider sent no complete answer within ${TOKEN_TIMEOUT_SECONDS} seconds`
      : `network error: ${String(e)}`;
    return { ok: false, error };
  }

  let token: TokenResponse | null;
  try {
    token = JSON.parse(text) as TokenResponse | null;
  } catch {
    return { ok: false, error: `non-JSON token response (http ${res.status})` };
  }
  if (!res.ok || token?.error) {
    return { ok: false, error: token?.error_description || token?.error || `http ${res.status}` };
  }
  if (!token?.access_token) return { ok: false, error: "token response had no access_token" };
  return { ok: true, token };
}

/**
 * This deployment's own public origin — the one the provider has a redirect URI registered
 * for. `ROUTER_URL` pins it because Cloudflare Pages always answers on `<project>.pages.dev`
 * and `<branch>.<project>.pages.dev` as well as the custom domain, and unlike a Worker's
 * `workers_dev = false` there is no way to switch those off. Deriving the redirect URI from
 * whichever host the request arrived on would send the provider an unregistered URI and earn
 * a `redirect_uri_mismatch`. Falls back to the request origin when unset, which is what
 * `wrangler pages dev` and the tests want.
 */
function routerOrigin(url: URL, env: Env): string {
  if (env.ROUTER_URL) {
    try {
      return new URL(env.ROUTER_URL).origin;
    } catch {
      // A malformed ROUTER_URL shouldn't take the router down; the request origin still works
      // on the custom domain, which is where real traffic arrives.
    }
  }
  return url.origin;
}

/** The callback URL registered with the provider, on this deployment's canonical origin. */
function callbackUri(url: URL, providerId: string, env: Env): string {
  return new URL(`/callback/${providerId}`, routerOrigin(url, env)).toString();
}

function isHttps(url: URL): boolean {
  return url.protocol === "https:";
}

/**
 * Every sign-in has a cookie of its own, named after the start of its nonce. Several can be open in
 * one browser, and under one name the last to start would replace the nonce of the others. The name
 * only tells them apart: what the callback compares is the whole nonce.
 *
 * Each request here carries the cookies of all open sign-ins, until they expire with their state.
 * Chrome keeps at most 180 cookies for a site, which makes a `Cookie` header of about 9 KB, and
 * Cloudflare accepts at least 16 KB.
 */
function nonceCookieName(providerId: string, nonce: string): string {
  return `oauth_nonce_${providerId}_${nonce.slice(0, 8)}`;
}

/** A short-lived, HttpOnly, Lax nonce cookie. `Lax` still rides the top-level callback GET. */
function nonceCookie(providerId: string, nonce: string, secure: boolean): string {
  const attrs = [
    `${nonceCookieName(providerId, nonce)}=${nonce}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${STATE_TTL_SECONDS}`,
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** The cookie of one sign-in, expired — sent on every outcome of it, so its nonce never lingers. */
function clearNonceCookie(name: string, secure: boolean): string {
  const attrs = [`${name}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** Read one cookie value from the request's `Cookie` header. */
function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}
