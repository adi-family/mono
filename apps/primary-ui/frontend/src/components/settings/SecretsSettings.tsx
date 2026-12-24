import { useEffect, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";

import { Badge, Button, SettingsSection } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  loadSecrets,
  oauthProviders,
  oauthSecretBody,
  parseOAuthReturn,
  projectName,
  providerLabel,
  secretHref,
  secretId,
  secretsKey,
  startOAuthLogin,
  sweepOAuth,
  takeOAuth,
  type OAuthReturn,
  type PendingOAuth,
  type SetSecret,
} from "../../lib/secrets";
import { loadSettingsProjects, settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { PageLoader } from "../PageLoader";
import { NewSecretForm } from "./SecretEditor";
import { Fact, LoadProblem } from "./shared";
import { knownScopes } from "./secrets/known-scopes";
import { SecretDetail } from "./secrets/SecretDetail";
import { SecretList } from "./secrets/SecretList";
import { useSecretActions } from "./secrets/useSecretActions";

/** A sign-in that came back from the provider, on its way to the section that stores it. */
type ReturnedSignIn = {
  result: Exclude<OAuthReturn, { kind: "none" }>;
  pending: PendingOAuth | null;
  /** Whether the tab had to leave the machine it opened on for the one the sign-in is for. */
  switched: boolean;
};

/**
 * A token that came back to a browser with no record of the secret it is for. Every sign-in started
 * in the Mac app ends like this: its window keeps the record in a storage of its own, and the
 * provider opens in the default browser. But a link that somebody made up looks the same, so only
 * the person can say that the token is theirs, and what for.
 */
type UnclaimedToken = Extract<OAuthReturn, { kind: "token" }> & {
  provider: keyof typeof knownScopes;
  arrivedAt: number;
};

/** A browser that keeps nothing has no record either, and throws when it is asked for one. */
function takeRecord(result: ReturnedSignIn["result"]): PendingOAuth | null {
  try {
    return takeOAuth(result);
  } catch {
    return null;
  }
}

/**
 * The access that the address of an unclaimed token names. A made-up address can put an instruction
 * there, on the very page that asks which secret the token is for. The form of a scope does not rule
 * that out: "Type_GITHUB_TOKEN_below" has it, also as the end of one of Google's addresses. So this
 * shows the scopes that the panel knows, and only counts the rest.
 */
function AccessGranted({ provider, scope }: { provider: keyof typeof knownScopes; scope: string }) {
  const named = new Set(scope.split(/[\s,]+/).filter(Boolean));
  const scopes = knownScopes[provider].filter((item) => named.has(item));
  const rest = named.size - scopes.length;
  return (
    <dl className="mb-6">
      <Fact label="Access granted">
        <ul className="mt-1 flex flex-wrap gap-1.5">
          {scopes.map((item) => (
            <li key={item} className="flex min-w-0">
              <Badge
                data-slot="secret-granted"
                className="shrink font-mono break-all whitespace-normal"
              >
                {item}
              </Badge>
            </li>
          ))}
        </ul>
        {rest > 0 && (
          <p data-slot="secret-granted-rest" className="text-muted-foreground mt-1.5 text-xs">
            {rest} {rest === 1 ? "item" : "items"} left out: ADI knows no such{" "}
            {providerLabel(provider)} scope.
          </p>
        )}
      </Fact>
    </dl>
  );
}

function SecretsSection({
  source,
  signIn,
  unclaimed,
  onSettled,
}: {
  source?: string;
  signIn: RefObject<ReturnedSignIn | null>;
  unclaimed: UnclaimedToken | null;
  /** The unclaimed token was stored or given up. */
  onSettled: () => void;
}) {
  const [params] = useSearchParams();
  const name = params.get("secret");
  const project = params.get("project") || null;
  const creating = name === null && params.get("new") === "1";
  const machine = source ? sourceName(source) : "this machine";
  const query = useQuery({
    queryKey: secretsKey(source),
    queryFn: loadSecrets(source),
    refetchInterval: 30000,
    retry: false,
  });
  const projects = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
    staleTime: 30000,
    retry: false,
  });
  const actions = useSecretActions(source);
  const place = `${name ?? ""}|${project ?? ""}|${creating}`;
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    actions.moved();
  }, [place]);

  // The ref is emptied as it is read: this section starts over on every machine picked later, and
  // must not store the token again.
  useEffect(() => {
    const returned = signIn.current;
    signIn.current = null;
    if (!returned) return;
    const { result, pending, switched } = returned;
    if (result.kind === "error") {
      actions.fail(`The sign-in did not finish: ${result.message}`);
      return;
    }
    if (!pending) {
      const provider = result.provider ? ` with ${providerLabel(result.provider)}` : "";
      actions.fail(
        `A sign-in${provider} returned here, but this browser has no record of which secret it was for. Nothing was stored. Start it again from New secret.`,
      );
      return;
    }
    void actions.setOAuth(pending.source, oauthSecretBody(pending, result)).then((state) => {
      if (state)
        actions.announce(
          `Stored ${pending.name} from ${providerLabel(result.provider ?? pending.provider)}${switched ? ` on ${machine}` : ""}.`,
        );
    });
  }, []);

  async function claim(token: UnclaimedToken, secret: SetSecret) {
    const existing = query.data?.secrets.find((item) => secretId(item) === secretId(secret));
    // The machine counts `expires_in` from when it gets the token, the provider from when it sent it.
    const waited = Math.round((Date.now() - token.arrivedAt) / 1000);
    const state = await actions.setOAuth(
      source,
      oauthSecretBody(
        {
          ...secret,
          description: secret.description ?? existing?.description ?? null,
          provider: token.provider,
        },
        { ...token, expiresIn: token.expiresIn && Math.max(0, token.expiresIn - waited) },
      ),
    );
    if (!state) return false;
    // What was revealed of this secret is the old token now, and `setOAuth` does not put it away.
    actions.hide(secretId(secret));
    onSettled();
    const scope = secret.project ? projectName(secret.project, projects.data) : "the global scope";
    actions.announce(
      `Stored ${secret.name} from ${providerLabel(token.provider)} in ${scope} on ${machine}.`,
    );
    return true;
  }

  function giveUp() {
    // `setOAuth` reports a refused save as the page's own error, and the list would go on showing it.
    actions.clear();
    onSettled();
  }

  function authorize(pending: PendingOAuth, scope: string | null) {
    // Opened in the click itself, so it counts as the user's own; a new tab keeps this page where it is.
    window.open(startOAuthLogin(pending, scope, window.location.origin), "_blank", "noopener");
  }

  const known = projects.data ?? [];
  if (name !== null || creating)
    return (
      <SecretDetail
        source={source}
        machine={machine}
        query={query}
        projects={known}
        target={name !== null ? { name, project } : project ? { name: "", project } : null}
        creating={creating}
        actions={actions}
        authorize={authorize}
      />
    );
  if (unclaimed)
    return (
      <SettingsSection
        data-slot="settings-secret-returned"
        title={`Which secret is this ${providerLabel(unclaimed.provider)} sign-in for?`}
        description={`This browser has no record of it, which is usual for a sign-in started in the ADI app or in another browser. Enter the same name and scope as there to store it on ${machine}, or first pick another machine at the top of the page. If you did not start this sign-in, cancel: your agents would work with somebody else’s account.`}
      >
        {unclaimed.scope && <AccessGranted provider={unclaimed.provider} scope={unclaimed.scope} />}
        {query.data ? (
          <NewSecretForm
            source={source}
            secrets={query.data.secrets}
            initialProject={null}
            busy={actions.busy !== null}
            error={actions.error}
            returned
            onSave={(body) => claim(unclaimed, body)}
            onAuthorize={authorize}
            onCancel={giveUp}
          />
        ) : (
          // The form cannot come first: without the list, it does not know which names are taken.
          <>
            <p className="text-muted-foreground mb-4 text-sm">
              The sign-in waits here until the secrets on {machine} have loaded. Leaving this page
              drops it.
            </p>
            {query.isPending ? (
              <PageLoader variant="compact" label="Loading secrets…" />
            ) : (
              <LoadProblem subject="secrets" machine={machine} query={query} />
            )}
            <Button variant="ghost" className="mt-5" onClick={giveUp}>
              Cancel
            </Button>
          </>
        )}
      </SettingsSection>
    );
  return <SecretList machine={machine} query={query} projects={known} actions={actions} />;
}

export function SecretsSettings() {
  const navigate = useNavigate();
  const [source, choose] = useSettingsSource();
  const signIn = useRef<ReturnedSignIn | null>(null);
  const [unclaimed, setUnclaimed] = useState<UnclaimedToken | null>(null);
  const [returning, setReturning] = useState(
    () => parseOAuthReturn(window.location).kind !== "none",
  );

  // A sign-in returning from the provider: the token is in this address's fragment, and the query
  // says which sign-in it is. Both are taken out of the address before anything else. The token is
  // stored against the intent that was parked when the sign-in started, and never kept in this
  // page. That intent also names the machine, while this tab has opened on that of the tab used
  // last. A token without an intent is kept until the person has named its secret or cancelled.
  useEffect(() => {
    const result = parseOAuthReturn(window.location);
    if (result.kind !== "none") {
      window.history.replaceState(window.history.state, "", secretHref());
      navigate(secretHref(), { replace: true });
      const pending = takeRecord(result);
      // The router names one of these with every token, so a token without one is not from there.
      const provider = oauthProviders.find(({ value }) => value === result.provider)?.value;
      if (!pending && provider && result.kind === "token") {
        setUnclaimed({ ...result, provider, arrivedAt: Date.now() });
      } else {
        const switched = pending !== null && pending.source !== source;
        signIn.current = { result, pending, switched };
        if (switched) choose(pending.source);
      }
    }
    sweepOAuth();
    setReturning(false);
  }, []);

  // The section opens once the machine is settled, or the switch would drop its message.
  if (returning) return null;
  // Another machine has other secrets, and nothing revealed on one may linger on the next.
  return (
    <SecretsSection
      key={source ?? ""}
      source={source}
      signIn={signIn}
      unclaimed={unclaimed}
      onSettled={() => setUnclaimed(null)}
    />
  );
}
