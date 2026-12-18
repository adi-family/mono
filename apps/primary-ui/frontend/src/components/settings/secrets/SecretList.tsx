import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { KeyRound, LoaderCircle, Plus, Search, X } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card, Select, SettingsSection } from "@design-system/ui";

import { IS_PRIMARY_APP } from "../../../lib/app-api";
import {
  filterSecrets,
  newSecretHref,
  parseScopeFilter,
  scopeFilterValue,
  secretId,
  secretScopes,
  sortSecrets,
  type ScopeFilter,
  type SecretsState,
} from "../../../lib/secrets";
import type { SettingsProject } from "../../../lib/settings-api";
import { LoadProblem, Messages } from "../shared";
import { SecretRow } from "./SecretRow";
import { secretsDescription, type SecretActions } from "./useSecretActions";

export function SecretList({
  machine,
  query,
  projects,
  actions,
}: {
  machine: string;
  query: UseQueryResult<SecretsState>;
  projects: SettingsProject[];
  actions: SecretActions;
}) {
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const secrets = sortSecrets(query.data?.secrets ?? []);
  const scopes = secretScopes(secrets, projects);
  // A scope whose last secret was removed is no longer offered: fall back to all of them.
  const activeScope = scopes.some((item) => item.value === scopeFilterValue(scope)) ? scope : "all";
  const shown = filterSecrets(secrets, search, activeScope, projects);
  const filtered = !!search.trim() || activeScope !== "all";

  return (
    <SettingsSection
      data-slot="settings-secrets"
      title="Secrets"
      description={secretsDescription}
      actions={
        <Button asChild data-slot="secret-new">
          <Link to={newSecretHref(typeof activeScope === "object" ? activeScope.project : null)}>
            <Plus className="size-4" aria-hidden="true" />
            New secret
          </Link>
        </Button>
      }
    >
      <Messages actions={actions} slotPrefix="secret" />
      {query.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          secrets…
        </p>
      ) : query.isError && !query.data ? (
        <LoadProblem subject="secrets" machine={machine} query={query} />
      ) : secrets.length === 0 ? (
        <div
          data-slot="secrets-empty"
          className="rounded-xl border border-dashed px-6 py-14 text-center"
        >
          <KeyRound className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
          <h4 className="font-medium">No secrets on {machine} yet</h4>
          <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
            Store an API key or a token once, and every run that is allowed it finds it in its
            environment.
          </p>
          <Button asChild className="mt-5">
            <Link to={newSecretHref()}>
              <Plus className="size-4" aria-hidden="true" />
              New secret
            </Link>
          </Button>
        </div>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
              <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
              <input
                aria-label="Search secrets"
                placeholder="Search secrets…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
              />
              {search && (
                <button
                  type="button"
                  aria-label="Clear search"
                  className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                  onClick={() => setSearch("")}
                >
                  <X className="text-muted-foreground size-4" aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="w-full sm:w-56">
              <Select
                aria-label="Scope"
                options={scopes.map((item) => ({
                  value: item.value,
                  label: `${item.label} (${item.count})`,
                }))}
                value={scopeFilterValue(activeScope)}
                onValueChange={(next) => setScope(parseScopeFilter(next))}
              />
            </div>
            <p
              role="status"
              data-slot="secrets-count"
              className="text-muted-foreground text-xs sm:ml-auto"
            >
              {filtered ? `${shown.length} of ${secrets.length}` : secrets.length}{" "}
              {secrets.length === 1 ? "secret" : "secrets"}
            </p>
          </div>
          {!IS_PRIMARY_APP && (
            <p data-slot="secrets-showcase-note" className="text-muted-foreground mb-3 text-xs">
              Values are revealed and copied in the ADI app itself; this showcase lists, sets and
              deletes them.
            </p>
          )}
          {query.isError && (
            <p role="alert" className="text-muted-foreground mb-3 text-xs">
              Couldn’t refresh just now; showing the last list that loaded.
            </p>
          )}
          {shown.length ? (
            <Card className="gap-0 p-0 shadow-none">
              <ul aria-label="Secrets" className="divide-y">
                {shown.map((secret) => (
                  <SecretRow
                    key={secretId(secret)}
                    secret={secret}
                    projects={projects}
                    actions={actions}
                  />
                ))}
              </ul>
            </Card>
          ) : (
            <div className="rounded-xl border border-dashed py-12 text-center">
              <h4 className="font-medium">No secrets match</h4>
              <Button
                variant="outline"
                className="mt-4"
                onClick={() => {
                  setSearch("");
                  setScope("all");
                }}
              >
                Reset filters
              </Button>
            </div>
          )}
        </>
      )}
    </SettingsSection>
  );
}
