import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ArrowLeft, LoaderCircle, RotateCw, Trash2 } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { Button, SettingsSection } from "@design-system/ui";

import { IS_PRIMARY_APP } from "../../../lib/app-api";
import {
  expiryText,
  projectName,
  providerLabel,
  secretHref,
  secretId,
  secretRef,
  type PendingOAuth,
  type SecretsState,
} from "../../../lib/secrets";
import type { SettingsProject } from "../../../lib/settings-api";
import { formatAge } from "../../../lib/triggers";
import { ConfirmDialog } from "../ConfirmDialog";
import { NewSecretForm, ReplaceSecretForm } from "../SecretEditor";
import { Fact, LoadProblem, Messages } from "../shared";
import { OAuthBadge, RevealedValue, ScopeBadge, ValueActions } from "./SecretBadges";
import { fullDate, secretsDescription, type SecretActions } from "./useSecretActions";

export function SecretDetail({
  source,
  machine,
  query,
  projects,
  target,
  creating,
  actions,
  authorize,
}: {
  source?: string;
  machine: string;
  query: UseQueryResult<SecretsState>;
  projects: SettingsProject[];
  /** The secret that is open; `null` while a new one is being written. */
  target: { name: string; project: string | null } | null;
  creating: boolean;
  actions: SecretActions;
  authorize: (pending: PendingOAuth, scope: string | null) => void;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The secret as it was when its sign-in was opened again. It changes once that is stored. */
  const [reauthorizing, setReauthorizing] = useState<string | null>(null);
  const secret =
    !creating && target
      ? query.data?.secrets.find((item) => secretId(item) === secretId(target))
      : undefined;
  const back = (
    <Link
      to={secretHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All secrets
    </Link>
  );
  const waiting = {
    disabled: actions.busy !== null,
    disabledReason: "Wait for the current action to finish.",
  };

  if (query.isPending)
    return (
      <>
        {back}
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          secrets…
        </p>
      </>
    );
  if (!query.data)
    return (
      <>
        {back}
        <LoadProblem subject="secrets" machine={machine} query={query} />
      </>
    );
  if (!creating && target && !secret) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="secret-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">
            No secret named “{target.name}”{" "}
            {target.project ? `in ${projectName(target.project, projects)}` : "in the global scope"}
          </h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It is not stored on {machine}. It may have been deleted.
          </p>
        </div>
      </>
    );
  }

  if (creating || !secret) {
    return (
      <>
        {back}
        <SettingsSection
          data-slot="settings-secret"
          title="New secret"
          description={secretsDescription}
        >
          <Messages actions={actions} slotPrefix="secret" />
          <NewSecretForm
            source={source}
            secrets={query.data.secrets}
            initialProject={target?.project ?? null}
            busy={actions.busy?.startsWith("set:") ?? false}
            error={actions.saveError}
            onSave={async (body) => {
              const replaced = query.data.secrets.some((item) => secretId(item) === secretId(body));
              if (!(await actions.set(body))) return false;
              actions.announce(
                replaced ? `Replaced the value of ${body.name}.` : `Saved ${body.name}.`,
                true,
              );
              navigate(secretHref(body), { replace: true });
              return true;
            }}
            onAuthorize={authorize}
          />
        </SettingsSection>
      </>
    );
  }

  const value = actions.revealed[secretId(secret)];
  const expiry = expiryText(secret.oauth?.expires_at);
  const version = `${secretId(secret)}:${secret.updated_at}`;
  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-secret"
        data-secret={secret.name}
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="font-mono break-all">{secret.name}</span>
            <ScopeBadge secret={secret} projects={projects} />
            <OAuthBadge secret={secret} />
          </span>
        }
        description={secret.description || "No description."}
        actions={
          <>
            <ValueActions secret={secret} actions={actions} />
            <Button
              variant="ghost"
              data-slot="secret-delete"
              aria-label={`Delete ${secret.name}`}
              {...waiting}
              onClick={() => {
                actions.clear();
                setConfirmDelete(true);
              }}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              Delete…
            </Button>
          </>
        }
      >
        <Messages actions={actions} quiet={confirmDelete} slotPrefix="secret" />
        {value !== undefined && (
          <div className="mb-6">
            <RevealedValue value={value} />
            <p className="text-muted-foreground mt-1.5 text-xs">
              Shown for a minute, then put away again.
            </p>
          </div>
        )}
        <dl
          data-slot="secret-facts"
          className="mb-8 grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          <Fact label="Injected as">
            <span className="font-mono">${secret.name}</span>
          </Fact>
          <Fact label="Scope">
            {secret.project ? (
              <>Project {projectName(secret.project, projects)}</>
            ) : (
              "Global — every run"
            )}
          </Fact>
          <Fact label="Updated">
            <span title={fullDate(secret.updated_at)}>{formatAge(secret.updated_at)}</span>
          </Fact>
          <Fact label="Created">
            <span title={fullDate(secret.created_at)}>{formatAge(secret.created_at)}</span>
          </Fact>
          {secret.oauth && (
            <Fact label="Signed in with">
              {providerLabel(secret.oauth.provider)}
              {expiry ? ` · ${expiry}` : ""}
            </Fact>
          )}
          {secret.oauth?.scope && (
            <Fact label="Access granted">
              <span className="font-mono text-xs break-all">{secret.oauth.scope}</span>
            </Fact>
          )}
        </dl>

        {secret.oauth && (
          <div data-slot="secret-oauth-actions" className="mb-8 rounded-lg border p-4">
            <h4 className="text-sm font-medium">{providerLabel(secret.oauth.provider)} sign-in</h4>
            <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
              {secret.oauth.has_refresh
                ? "The machine holds a refresh token and can get a new access token without you."
                : "No refresh token is stored, so a new access token needs you to sign in again."}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {secret.oauth.has_refresh && (
                <Button
                  variant="outline"
                  size="sm"
                  data-slot="secret-refresh"
                  {...waiting}
                  onClick={() =>
                    void actions
                      .refresh(secret)
                      .then((state) => state && actions.announce(`Refreshed ${secret.name}.`))
                  }
                >
                  {actions.busy === `refresh:${secretId(secret)}` ? (
                    <LoaderCircle
                      className="size-3.5 motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <RotateCw className="size-3.5" aria-hidden="true" />
                  )}
                  Refresh token
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                data-slot="secret-reauthorize"
                disabled={!IS_PRIMARY_APP}
                disabledReason="Sign-in returns to the ADI app itself. Open this page there to authorize."
                onClick={() => {
                  authorize(
                    {
                      ...secretRef(secret),
                      description: secret.description || null,
                      provider: secret.oauth!.provider,
                      ...(source ? { source } : {}),
                    },
                    secret.oauth!.scope ?? null,
                  );
                  setReauthorizing(version);
                }}
              >
                Re-authorize
              </Button>
            </div>
            {reauthorizing === version && (
              <p
                role="status"
                data-slot="secret-oauth-opened"
                className="text-muted-foreground mt-3 text-sm leading-relaxed"
              >
                The {providerLabel(secret.oauth.provider)} sign-in opened in a new tab. When it
                finishes, that tab returns here with{" "}
                <span className="font-mono">{secret.name}</span> stored again. From the ADI app it
                opens in your browser instead, and the page it returns to there asks which secret it
                is for: <span className="font-mono">{secret.name}</span> in{" "}
                {secret.project ? projectName(secret.project, projects) : "the global scope"}.
              </p>
            )}
          </div>
        )}

        <h4 className="mb-4 text-sm font-medium">Replace the value</h4>
        <ReplaceSecretForm
          // The form starts over for another secret, and after this one was saved elsewhere.
          key={version}
          secret={secret}
          busy={actions.busy === `set:${secretId(secret)}`}
          error={confirmDelete ? null : actions.saveError}
          onSave={async (body) => {
            if (!(await actions.set(body))) return false;
            actions.announce(`Replaced the value of ${body.name}.`);
            return true;
          }}
        />
      </SettingsSection>
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${secret.name}`}
          confirmLabel="Delete secret"
          busy={actions.busy !== null}
          error={actions.error}
          onClose={() => {
            actions.clear();
            setConfirmDelete(false);
          }}
          onConfirm={async () => {
            if (!(await actions.remove(secret))) return;
            actions.announce(`Deleted ${secret.name}.`, true);
            navigate(secretHref(), { replace: true });
          }}
        >
          <p>
            Delete the secret “{secret.name}” (
            {secret.project ? `project ${projectName(secret.project, projects)}` : "global"}) from{" "}
            {machine}? Runs that expect <span className="font-mono">${secret.name}</span> will no
            longer get it
            {secret.oauth
              ? `, and its ${providerLabel(secret.oauth.provider)} sign-in is dropped`
              : ""}
            . The value is not kept anywhere: this cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
