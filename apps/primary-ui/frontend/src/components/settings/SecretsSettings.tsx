import { useEffect, useRef } from "react";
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
  type PendingOAuth,
} from "../../lib/secrets";
import { loadSettingsProjects, settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { SecretDetail } from "./secrets/SecretDetail";
import { SecretList } from "./secrets/SecretList";
import { useSecretActions } from "./secrets/useSecretActions";

function SecretsSection({ source }: { source?: string }) {
  const navigate = useNavigate();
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

  // A sign-in returning from the provider: the token is in this address's fragment. It is taken
  // out of the address before anything else, stored against the intent that was parked when the
  // sign-in started, and never kept in this page.
  useEffect(() => {
    const result = parseOAuthReturn(window.location.hash);
    if (result.kind === "none") return;
    const pending = takeOAuth();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
    navigate(secretHref(), { replace: true });
    if (result.kind === "error") {
      actions.fail(`The sign-in did not finish: ${result.message}`);
      return;
    }
    if (!pending) {
      actions.fail(
        "A sign-in returned here, but this browser has no record of which secret it was for. Start it again from New secret.",
      );
      return;
    }
    void actions.setOAuth(pending.source, oauthSecretBody(pending, result)).then((state) => {
      if (state)
        actions.announce(
          `Stored ${pending.name} from ${providerLabel(result.provider ?? pending.provider)}${pending.source && pending.source !== source ? ` on ${sourceName(pending.source)}` : ""}.`,
        );
    });
  }, []);

  function authorize(pending: PendingOAuth, scope: string | null) {
    parkOAuth(pending);
    // Opened in the click itself, so it counts as the user's own; a new tab keeps this page where it is.
    window.open(
      oauthLoginUrl(pending.provider, `${window.location.origin}${secretHref()}`, scope),
      "_blank",
      "noopener",
    );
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
  const [source] = useSettingsSource();
  // Another machine has other secrets, and nothing revealed on one may linger on the next.
  return <SecretsSection key={source ?? ""} source={source} />;
}
