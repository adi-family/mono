/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOM_SECRET_SENTINEL,
  expiryText,
  filterSecrets,
  newSecretHref,
  oauthLoginUrl,
  oauthSecretBody,
  parkOAuth,
  parseOAuthReturn,
  parseScopeFilter,
  pendingOAuthKey,
  projectName,
  providerAccesses,
  providerLabel,
  relayProviders,
  scopeFilterValue,
  secretHref,
  secretId,
  secretNameProblem,
  secretRef,
  secretScopes,
  secretSelectOptions,
  secretsKey,
  sortSecrets,
  startOAuthLogin,
  sweepOAuth,
  takeOAuth,
  type PendingOAuth,
  type Secret,
} from "./secrets";

const secret = (name: string, project?: string, extra: Partial<Secret> = {}): Secret => ({
  name,
  project: project ?? null,
  created_at: 1,
  updated_at: 2,
  ...extra,
});
const projects = [
  { id: "p-one", name: "One" },
  { id: "p-two", name: "Two" },
];
const list = [
  secret("OPENAI_API_KEY", undefined, { description: "Model access" }),
  secret("GMAIL_TOKEN", undefined, { oauth: { provider: "google", has_refresh: true } }),
  secret("API_KEY", "p-two", { description: "Billing sandbox" }),
  secret("API_KEY", "p-one"),
  secret("API_KEY"),
];

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

test("secret reads are cached per machine, and a secret is its scope plus its name", () => {
  assert.deepEqual(secretsKey(), ["settings-secrets", ""]);
  assert.deepEqual(secretsKey("studio"), ["settings-secrets", "studio"]);
  assert.notEqual(secretId(secret("API_KEY")), secretId(secret("API_KEY", "p-one")));
  assert.equal(secretId({ name: "API_KEY", project: "" }), secretId(secret("API_KEY")));
  assert.deepEqual(secretRef(secret("API_KEY", "p-one")), { name: "API_KEY", project: "p-one" });
  assert.deepEqual(secretRef({ name: "API_KEY", project: "" }), { name: "API_KEY", project: null });
});

test("a secret's views keep its name and scope in the query", () => {
  assert.equal(secretHref(), "/settings/secrets");
  assert.equal(secretHref(secret("API_KEY")), "/settings/secrets?secret=API_KEY");
  assert.equal(
    secretHref(secret("API_KEY", "p-one")),
    "/settings/secrets?secret=API_KEY&project=p-one",
  );
  assert.equal(newSecretHref(), "/settings/secrets?new=1");
  assert.equal(newSecretHref("p-one"), "/settings/secrets?new=1&project=p-one");
});

test("a name must be an environment variable identifier", () => {
  for (const name of ["API_KEY", "DATABASE_URL", "token2", "_hidden", "X", "  PADDED  "])
    assert.equal(secretNameProblem(name), null, name);
  assert.equal(secretNameProblem("  "), "A secret name is required.");
  for (const name of ["2FA", "with space", "dash-ed", "dot.ted", "a/b", "ключ", "A=B"])
    assert.match(secretNameProblem(name) ?? "", /letters, digits and underscores/, name);
});

test("secrets list global first, then project by project, each by name", () => {
  assert.deepEqual(
    sortSecrets(list).map((item) => `${item.project ?? "global"}/${item.name}`),
    [
      "global/API_KEY",
      "global/GMAIL_TOKEN",
      "global/OPENAI_API_KEY",
      "p-one/API_KEY",
      "p-two/API_KEY",
    ],
  );
});

test("the scope filter counts what each scope holds and names projects", () => {
  assert.deepEqual(secretScopes(list, projects), [
    { value: "all", label: "All scopes", count: 5 },
    { value: "global", label: "Global", count: 3 },
    { value: "project:p-one", label: "One", count: 1 },
    { value: "project:p-two", label: "Two", count: 1 },
  ]);
  // A project that is archived, or not listed yet, is still a scope: it shows by its id.
  assert.equal(secretScopes([secret("X", "gone")])[2].label, "gone");
  assert.equal(projectName("p-one", projects), "One");
  for (const filter of ["all", "global", { project: "p-one" }] as const)
    assert.deepEqual(parseScopeFilter(scopeFilterValue(filter)), filter);
  assert.equal(parseScopeFilter("project:"), "all");
  assert.equal(parseScopeFilter("nonsense"), "all");
});

test("the list filter combines a scope with every search word", () => {
  const names = (items: Secret[]) =>
    items.map((item) => `${item.project ?? "global"}/${item.name}`);
  assert.equal(filterSecrets(list, "").length, 5);
  assert.deepEqual(names(filterSecrets(list, "", "global")), [
    "global/OPENAI_API_KEY",
    "global/GMAIL_TOKEN",
    "global/API_KEY",
  ]);
  assert.deepEqual(names(filterSecrets(list, "", { project: "p-one" })), ["p-one/API_KEY"]);
  assert.deepEqual(names(filterSecrets(list, "api_key two", "all", projects)), ["p-two/API_KEY"]);
  assert.deepEqual(names(filterSecrets(list, "google")), ["global/GMAIL_TOKEN"]);
  assert.deepEqual(names(filterSecrets(list, "MODEL access")), ["global/OPENAI_API_KEY"]);
  // "global" is searchable too: a substring match, so OPENAI_API_KEY is an api_key as well.
  assert.deepEqual(names(filterSecrets(list, "global api_key")), [
    "global/OPENAI_API_KEY",
    "global/API_KEY",
  ]);
  assert.deepEqual(filterSecrets(list, "billing", "global"), []);
});

test("an OAuth secret shows its provider and a coarse expiry", () => {
  assert.deepEqual(["google", "github", "linear", ""].map(providerLabel), [
    "Google",
    "GitHub",
    "Linear",
    "OAuth",
  ]);
  const now = 1_800_000_000_000;
  const at = (seconds: number) => expiryText(now / 1000 + seconds, now);
  assert.deepEqual([-5, 0, 59, 60, 3599, 3600, 47 * 3600, 48 * 3600, 30 * 86400].map(at), [
    "expired",
    "expired",
    "expires in 0m",
    "expires in 1m",
    "expires in 59m",
    "expires in 1h",
    "expires in 47h",
    "expires in 2d",
    "expires in 30d",
  ]);
  assert.equal(expiryText(null), null);
  assert.equal(expiryText(undefined), null);
  assert.equal(providerAccesses("google").length, 5);
  assert.deepEqual(providerAccesses("github"), []);
});

test("the sign-in address carries the return address and the requested access", () => {
  assert.equal(
    oauthLoginUrl(
      "google",
      "http://app.adi/settings/secrets",
      "email https://mail.google.com/",
      "https://router.test",
    ),
    "https://router.test/login/google?redirect=http%3A%2F%2Fapp.adi%2Fsettings%2Fsecrets&scope=email+https%3A%2F%2Fmail.google.com%2F",
  );
  assert.equal(
    oauthLoginUrl(
      "github",
      "http://app.adi/settings/secrets?signin=ab12",
      " ",
      "https://router.test",
    ),
    "https://router.test/login/github?redirect=http%3A%2F%2Fapp.adi%2Fsettings%2Fsecrets%3Fsignin%3Dab12",
  );
});

const gmail: PendingOAuth = {
  name: "GMAIL_TOKEN",
  project: "p-one",
  description: "Inbox",
  provider: "google",
  source: "studio",
};
/** Parks a sign-in and reads its id off the address it has to return to. */
function park(pending: PendingOAuth, storage: ReturnType<typeof memoryStorage>, now?: number) {
  const returnTo = parkOAuth(pending, storage, now);
  const id = /^\/settings\/secrets\?signin=([0-9a-f]{32})$/.exec(returnTo)?.[1];
  assert.ok(id, returnTo);
  return id;
}

test("the address a sign-in starts with brings it back to the intent it was parked with", () => {
  const storage = memoryStorage();
  const login = new URL(startOAuthLogin(gmail, "email", "http://app.adi", storage));
  assert.equal(login.pathname, "/login/google");
  assert.equal(login.searchParams.get("scope"), "email");

  // All the router does to the return address is to put its answer into the fragment.
  const returnTo = new URL(login.searchParams.get("redirect") ?? "");
  returnTo.hash = "access_token=at-1&provider=google";
  assert.equal(returnTo.origin + returnTo.pathname, "http://app.adi/settings/secrets");
  const returned = parseOAuthReturn(returnTo);
  assert.ok(returned.kind === "token");
  assert.deepEqual(takeOAuth(returned, storage), gmail);
});

test("a parked sign-in is read once, and only if it is well formed", () => {
  const storage = memoryStorage();
  const id = park(gmail, storage);
  assert.deepEqual(takeOAuth({ id, provider: "google" }, storage), gmail);
  assert.equal(takeOAuth({ id, provider: "google" }, storage), null, "consumed by the first read");
  storage.setItem(`${pendingOAuthKey}.${id}`, JSON.stringify(gmail));
  assert.equal(takeOAuth({ id, provider: "google" }, storage), null, "one with an id has a time");

  // A page loaded before there were ids parks its sign-in under the key alone, for a return without one.
  const old = { id: null, provider: null };
  const single = memoryStorage({
    [pendingOAuthKey]: JSON.stringify({ name: "T", provider: "github" }),
  });
  assert.deepEqual(takeOAuth(old, single), {
    name: "T",
    project: null,
    description: null,
    provider: "github",
  });
  assert.equal(takeOAuth(old, single), null, "consumed by the first read");
  for (const bad of [
    "not json",
    "null",
    JSON.stringify({ name: "bad name", provider: "google" }),
    JSON.stringify({ name: "T" }),
    JSON.stringify({ name: "T", provider: "google", source: "Not/A/Node" }),
  ]) {
    const store = memoryStorage({ [pendingOAuthKey]: bad });
    const taken = takeOAuth(old, store);
    assert.equal(store.data.has(pendingOAuthKey), false, "a malformed intent is still removed");
    if (bad.includes("Not/A/Node"))
      assert.deepEqual(
        taken,
        { name: "T", project: null, description: null, provider: "google" },
        "an unusable machine falls back to this one",
      );
    else assert.equal(taken, null, bad);
  }
});

test("a sign-in gets no other sign-in's intent, and leaves it for its own", () => {
  const storage = memoryStorage({
    [pendingOAuthKey]: JSON.stringify({ name: "OLD_PAGE_TOKEN", provider: "google" }),
  });
  const id = park(gmail, storage);
  for (const [other, why] of [
    [{ id, provider: "github" }, "another provider"],
    [{ id: null, provider: "github" }, "another provider, on a page without ids"],
    [{ id: "0".repeat(32), provider: "google" }, "an id nothing is parked under"],
  ] as const)
    assert.equal(takeOAuth(other, storage), null, why);
  assert.equal(takeOAuth({ id, provider: "google" }, storage)?.name, "GMAIL_TOKEN");
  assert.equal(takeOAuth({ id: null, provider: "google" }, storage)?.name, "OLD_PAGE_TOKEN");
  assert.equal(storage.data.size, 0);
});

test("a sign-in that has not returned within the hour is forgotten", () => {
  const start = 1_800_000_000_000;
  const at = (minutes: number) => start + minutes * 60_000;
  const storage = memoryStorage({ "adi.other": "kept" });
  const take = (id: string, now: number) => takeOAuth({ id, provider: "google" }, storage, now);
  assert.deepEqual(take(park(gmail, storage, start), at(59)), gmail);
  assert.equal(take(park(gmail, storage, start), at(60)), null);

  // Nobody returns for one that was given up, so the next sign-in clears it away.
  park(gmail, storage, start);
  const open = [park(gmail, storage, at(30)), park(gmail, storage, at(61))];
  assert.deepEqual(
    [...storage.data.keys()],
    ["adi.other", ...open.map((id) => `${pendingOAuthKey}.${id}`)],
  );
});

test("a sign-in from a page without ids has its hour from when it is first seen", () => {
  const at = (minutes: number) => 1_800_000_000_000 + minutes * 60_000;
  const storage = memoryStorage();
  // Such a page writes no time, whenever it parks.
  const parkOld = () =>
    storage.setItem(pendingOAuthKey, JSON.stringify({ name: "T", provider: "google" }));
  const take = (now: number) => takeOAuth({ id: null, provider: "google" }, storage, now)?.name;

  parkOld();
  sweepOAuth(storage, at(0));
  assert.equal(take(at(59)), "T");

  parkOld();
  sweepOAuth(storage, at(0));
  sweepOAuth(storage, at(30));
  assert.equal(take(at(60)), undefined, "seen again, it does not start over");

  parkOld();
  park(gmail, storage, at(0));
  park(gmail, storage, at(60));
  assert.equal(storage.data.has(pendingOAuthKey), false, "a new sign-in sees it and clears it too");

  parkOld();
  assert.equal(take(at(61)), "T", "the page is still open, and parks another");
});

test("a returning sign-in is a token, a provider error, or nothing to do with OAuth", () => {
  const returned = (hash: string, search = "") => parseOAuthReturn({ search, hash });
  assert.deepEqual(returned(""), { kind: "none" });
  assert.deepEqual(returned("#trigger-form", "?signin=ab12"), { kind: "none" });
  assert.deepEqual(
    returned(
      "#error=access_denied&error_description=The+user+said+no&provider=github",
      "?signin=ab12",
    ),
    { kind: "error", id: "ab12", message: "The user said no", provider: "github" },
  );
  assert.deepEqual(returned("#error=access_denied"), {
    kind: "error",
    id: null,
    message: "access_denied",
    provider: null,
  });
  const token = returned(
    "#access_token=at-1&refresh_token=rt-1&expires_in=3599&scope=email+openid&provider=google",
    "?signin=ab12",
  );
  assert.deepEqual(token, {
    kind: "token",
    id: "ab12",
    accessToken: "at-1",
    refreshToken: "rt-1",
    expiresIn: 3599,
    scope: "email openid",
    provider: "google",
  });
  assert.deepEqual(returned("#access_token=at-2&expires_in=soon"), {
    kind: "token",
    id: null,
    accessToken: "at-2",
    refreshToken: null,
    expiresIn: null,
    scope: null,
    provider: null,
  });
  assert.equal(token.kind, "token");
  if (token.kind !== "token") return;
  assert.deepEqual(
    oauthSecretBody(
      { name: "GMAIL_TOKEN", project: null, description: "Inbox", provider: "github" },
      token,
    ),
    {
      name: "GMAIL_TOKEN",
      project: null,
      description: "Inbox",
      provider: "google",
      access_token: "at-1",
      refresh_token: "rt-1",
      expires_in: 3599,
      scope: "email openid",
    },
  );
  // The provider named when the sign-in started stands when the router does not name one.
  assert.equal(
    oauthSecretBody(
      { name: "T", project: "p", description: null, provider: "github" },
      { ...token, provider: null },
    ).provider,
    "github",
  );
});

test("the callback relay offers X first, since the DevRel dashboard's worked example is X", () => {
  assert.deepEqual(
    relayProviders.map((p) => p.value),
    ["x", "google", "github", "slack"],
  );
  assert.deepEqual(
    relayProviders.map((p) => providerLabel(p.value)),
    ["X", "Google", "GitHub", "Slack"],
  );
});

test("secretSelectOptions lists global secrets, suggested default, and custom option", () => {
  const list = [
    secret("OPENAI_API_KEY", undefined, { description: "Work OpenAI" }),
    secret("PROJECT_ONLY", "p-one"),
    secret("ANTHROPIC_WORK"),
  ];

  // Unstored suggested default appears first, followed by global secrets (project secrets excluded) and Custom.
  const withMissingDefault = secretSelectOptions(list, "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY");
  assert.deepEqual(
    withMissingDefault.options.map((o) => o.value),
    ["", "ANTHROPIC_API_KEY", "ANTHROPIC_WORK", "OPENAI_API_KEY", CUSTOM_SECRET_SENTINEL],
  );
  assert.equal(
    withMissingDefault.options[1].label,
    "ANTHROPIC_API_KEY · Default (not in Secrets yet)",
  );
  assert.equal(withMissingDefault.options[3].label, "OPENAI_API_KEY — Work OpenAI");
  assert.equal(withMissingDefault.isStored, false);
  assert.equal(withMissingDefault.isCustom, false);

  // Selecting an existing stored secret marks isStored = true and isCustom = false.
  const pickedStored = secretSelectOptions(list, "ANTHROPIC_WORK", "ANTHROPIC_API_KEY");
  assert.equal(pickedStored.isStored, true);
  assert.equal(pickedStored.isCustom, false);

  // Stored suggested default is labeled as Default without "(not in Secrets yet)" and not duplicated.
  const withStoredDefault = secretSelectOptions(list, "OPENAI_API_KEY", "OPENAI_API_KEY");
  assert.deepEqual(
    withStoredDefault.options.map((o) => o.value),
    ["", "OPENAI_API_KEY", "ANTHROPIC_WORK", CUSTOM_SECRET_SENTINEL],
  );
  assert.equal(withStoredDefault.options[1].label, "OPENAI_API_KEY · Default");
  assert.equal(withStoredDefault.isStored, true);
  assert.equal(withStoredDefault.isCustom, false);

  // An unknown non-default name flags isCustom = true so the custom name input is shown.
  const custom = secretSelectOptions(list, "MY_CUSTOM_KEY", "ANTHROPIC_API_KEY");
  assert.equal(custom.isStored, false);
  assert.equal(custom.isCustom, true);
});
