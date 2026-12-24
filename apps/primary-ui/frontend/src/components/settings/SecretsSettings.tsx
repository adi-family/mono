import { useEffect, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";

import { sourceName } from "../../lib/app-chat-sources";
import {
  loadSecrets,
  oauthLoginUrl,
  oauthSecretBody,
  parkOAuth,
  parseOAuthReturn,
  providerLabel,
  secretHref,
  secretsKey,
  takeOAuth,
  type OAuthReturn,
  type PendingOAuth,
} from "../../lib/secrets";
import { loadSettingsProjects, settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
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

function SecretsSection({
  source,
  signIn,
}: {
  source?: string;
  signIn: RefObject<ReturnedSignIn | null>;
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

  function authorize(pending: PendingOAuth, scope: string | null) {
    const returnTo = `${window.location.origin}${parkOAuth(pending)}`;
    // Opened in the click itself, so it counts as the user's own; a new tab keeps this page where it is.
    window.open(oauthLoginUrl(pending.provider, returnTo, scope), "_blank", "noopener");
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
  return <SecretList machine={machine} query={query} projects={known} actions={actions} />;
}

export function SecretsSettings() {
  const navigate = useNavigate();
  const [source, choose] = useSettingsSource();
  const signIn = useRef<ReturnedSignIn | null>(null);
  const [returning, setReturning] = useState(
    () => parseOAuthReturn(window.location).kind !== "none",
  );

  // A sign-in returning from the provider: the token is in this address's fragment, and the query
  // says which sign-in it is. Both are taken out of the address before anything else. The token is
  // stored against the intent that was parked when the sign-in started, and never kept in this
  // page. That intent also names the machine, while this tab has opened on the one picked last in
  // any tab.
  useEffect(() => {
    const result = parseOAuthReturn(window.location);
    if (result.kind !== "none") {
      window.history.replaceState(window.history.state, "", secretHref());
      navigate(secretHref(), { replace: true });
      const pending = takeOAuth(result);
      const switched = pending !== null && pending.source !== source;
      signIn.current = { result, pending, switched };
      if (switched) choose(pending.source);
    }
    setReturning(false);
  }, []);

  // The section opens once the machine is settled, or the switch would drop its message.
  if (returning) return null;
  // Another machine has other secrets, and nothing revealed on one may linger on the next.
  return <SecretsSection key={source ?? ""} source={source} signIn={signIn} />;
}
