import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { Controller, useForm, type ResolverResult } from "react-hook-form";
import { Link } from "react-router-dom";

import {
  Button,
  Field,
  Input,
  Select,
  Textarea,
  cn,
  type FieldControlProps,
} from "@design-system/ui";

import { IS_PRIMARY_APP } from "../../lib/app-api";
import {
  oauthCallbackUrl,
  oauthFlowStatus,
  oauthProviders,
  projectName,
  providerAccesses,
  providerLabel,
  relayProviders,
  secretHref,
  secretId,
  secretNameProblem,
  secretsKey,
  startOAuthFlow,
  type OAuthFlowStatus,
  type PendingOAuth,
  type Secret,
  type SetSecret,
  type StartedOAuthFlow,
} from "../../lib/secrets";
import {
  loadSettingsProjects,
  settingsProjectsKey,
  type SettingsProject,
} from "../../lib/settings-api";

/**
 * A value being typed in: masked like a password, but a textarea, so a multi-line value — a
 * private key, a JSON credential — arrives whole instead of having its line breaks stripped.
 */
export function SecretValueInput({
  control,
  value,
  onChange,
}: {
  control: FieldControlProps;
  value: string;
  onChange: (value: string) => void;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="flex items-start gap-1.5">
      <Textarea
        {...control}
        mono
        name="value"
        rows={3}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        data-1p-ignore=""
        data-lpignore="true"
        data-masked={!shown}
        placeholder="Stored encrypted"
        className={cn("min-h-16", !shown && "[-webkit-text-security:disc]")}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={shown ? "Hide the value" : "Show the value"}
        aria-pressed={shown}
        onClick={() => setShown((current) => !current)}
      >
        {shown ? (
          <EyeOff className="size-4" aria-hidden="true" />
        ) : (
          <Eye className="size-4" aria-hidden="true" />
        )}
      </Button>
    </div>
  );
}

const oauthOnlyHere = "Sign-in returns to the ADI app itself. Open this page there to authorize.";
const relayBusyReason = "A sign-in is already in progress.";

/**
 * How long a relay sign-in is worth asking about while no answer comes. The machine ends one that
 * nobody finished after 15 minutes, `FLOW_TIMEOUT` in adi-oauth, or up to a minute later.
 */
const relaySignInLastsMs = 16 * 60_000;

/** The scope of a returned sign-in until one is chosen. No project can have this id. */
const noScope = "?";
const scopeName = (project: string | null | undefined, projects: SettingsProject[]) =>
  project ? projectName(project, projects) : "the global scope";

type NewSecretValues = {
  kind: "typed" | "oauth" | "relay" | "returned";
  name: string;
  project: string;
  description: string;
  value: string;
  provider: string;
  scopes: string[];
  relayProvider: string;
};

/** A new secret: typed in, or obtained by signing in to a provider. */
export function NewSecretForm({
  source,
  secrets,
  initialProject,
  busy,
  error,
  returned = false,
  onSave,
  onAuthorize,
  onCancel,
}: {
  source?: string;
  /** The secrets already on the machine, to say when a save would replace one. */
  secrets: Secret[];
  initialProject: string | null;
  busy: boolean;
  error: string | null;
  /**
   * The value is that of a sign-in which is already back. The form then asks only where to store it,
   * and `onSave` gets no value: the page that holds the token adds it. No scope is chosen at first:
   * the sign-in may have been started for a project, and a token stored globally reaches every run.
   */
  returned?: boolean;
  onSave: (body: SetSecret) => Promise<boolean>;
  /** Park the intent and open the provider's sign-in in a new tab. */
  onAuthorize: (pending: PendingOAuth, scope: string | null) => void;
  onCancel?: () => void;
}) {
  const {
    control,
    register,
    handleSubmit,
    watch,
    setValue,
    clearErrors,
    formState: { errors },
  } = useForm<NewSecretValues>({
    defaultValues: {
      kind: returned ? "returned" : "typed",
      name: "",
      project: returned ? noScope : (initialProject ?? ""),
      description: "",
      value: "",
      provider: oauthProviders[0].value,
      scopes: [],
      relayProvider: relayProviders[0].value,
    },
    mode: "onSubmit",
    reValidateMode: "onSubmit",
    resolver: (values): ResolverResult<NewSecretValues> => {
      const currentAccesses = providerAccesses(values.provider);
      const found =
        secretNameProblem(values.name) ??
        (values.project === noScope
          ? "Choose a scope."
          : values.kind === "typed" && !values.value
            ? "Enter the value to store."
            : values.kind === "oauth" && currentAccesses.length > 0 && values.scopes.length === 0
              ? "Select at least one access."
              : null);
      if (found)
        return { values: {}, errors: { root: { validate: { type: "validate", message: found } } } };
      return { values, errors: {} };
    },
  });
  const queryClient = useQueryClient();
  const [opened, setOpened] = useState<string | null>(null);
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayStatus, setRelayStatus] = useState<string | null>(null);
  /**
   * The sign-in being waited for. The form links to its address until it ends, because its tab can
   * be blocked, or closed by mistake.
   */
  const [relayFlow, setRelayFlow] = useState<StartedOAuthFlow | null>(null);
  const kind = watch("kind");
  const name = watch("name");
  const project = watch("project");
  const description = watch("description");
  const provider = watch("provider");
  const relayProvider = watch("relayProvider");
  const problem = errors.root?.validate?.message ?? null;

  useEffect(() => {
    const subscription = watch(() => {
      clearErrors("root");
      setOpened(null);
    });
    return () => subscription.unsubscribe();
  }, [watch, clearErrors]);

  useEffect(() => {
    setRelayStatus(null);
    setRelayFlow(null);
    setRelayBusy(false);
  }, [kind]);

  // Poll a callback-relay flow every 1.5s until it reaches a terminal state, then refresh the
  // secrets list on success — starting a flow doesn't change what's stored until `status` says
  // `done`, unlike every other secrets mutation which answers with a fresh list itself.
  useEffect(() => {
    if (!relayFlow) return;
    const overAt = Date.now() + relaySignInLastsMs;
    let cancelled = false;
    async function poll() {
      while (!cancelled) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (cancelled) return;
        let result: OAuthFlowStatus;
        try {
          result = await oauthFlowStatus(source, relayFlow!.flow_id);
        } catch (cause) {
          if (cancelled) return;
          const failure = `The last check failed (${cause instanceof Error ? cause.message : "no answer"}).`;
          // The sign-in goes on without this page, and the machine may answer again before it ends.
          if (Date.now() < overAt) {
            setRelayStatus(`Waiting for sign-in… ${failure}`);
            continue;
          }
          setRelayStatus(`Stopped waiting for this sign-in. ${failure}`);
          setRelayBusy(false);
          setRelayFlow(null);
          return;
        }
        if (cancelled) return;
        if (result.status === "pending") {
          setRelayStatus("Waiting for sign-in…");
          continue;
        }
        if (result.status === "exchanging") {
          setRelayStatus("Exchanging the code…");
          continue;
        }
        setRelayBusy(false);
        setRelayFlow(null);
        if (result.status === "done") {
          setRelayStatus(`Connected — stored as ${result.name}.`);
          void queryClient.invalidateQueries({ queryKey: secretsKey(source) });
        } else if (result.status === "error") {
          setRelayStatus(`Error: ${result.message}`);
        } else {
          setRelayStatus("Lost track of this sign-in.");
        }
        return;
      }
    }
    void poll();
    return () => {
      cancelled = true;
    };
  }, [relayFlow, source, queryClient]);

  async function handleShowRelayCallbackUrl() {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setRelayStatus("Error: a secret name is required.");
      return;
    }
    setRelayStatus("Looking up the callback URL…");
    try {
      const { callback_url: callbackUrl } = await oauthCallbackUrl(source, {
        name: trimmedName,
        provider: relayProvider,
        project: project || null,
      });
      setRelayStatus(`Callback URL: ${callbackUrl}`);
    } catch (cause) {
      setRelayStatus(`Error: ${cause instanceof Error ? cause.message : "The request failed."}`);
    }
  }

  async function handleRelayConnect() {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setRelayStatus("Error: a secret name is required.");
      return;
    }
    // Opened synchronously inside the click itself, so it counts as a user gesture and isn't
    // popup-blocked; navigated to the real authorize URL once `/oauth/start` answers.
    const opened = window.open("about:blank", "_blank");
    // `noopener` would leave no tab to navigate. Without an opener, the provider's page has no way to
    // reach the panel either.
    if (opened) opened.opener = null;
    setRelayBusy(true);
    setRelayStatus("Starting…");
    try {
      const started = await startOAuthFlow(source, {
        name: trimmedName,
        provider: relayProvider,
        project: project || null,
        description: description.trim() || null,
      });
      // The tab is still on a page of the panel's own, where a `javascript:` address runs as the panel.
      if (!/^https?:/i.test(started.authorize_url))
        throw new Error("The machine gave no web address to sign in at.");
      if (opened) {
        opened.location.href = started.authorize_url;
      } else {
        // The Mac app opens no tab for a page. It hands the address to the default browser, which
        // needs the real one. With `noopener` the answer is null even then, so a pop-up that was
        // blocked goes unnoticed here.
        window.open(started.authorize_url, "_blank", "noopener");
      }
      setRelayStatus("Waiting for sign-in…");
      setRelayFlow(started);
    } catch (cause) {
      opened?.close();
      setRelayStatus(`Error: ${cause instanceof Error ? cause.message : "The request failed."}`);
      setRelayBusy(false);
    }
  }

  const projects = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
    staleTime: 30000,
    retry: false,
  });
  const known = projects.data ?? [];
  const trimmed = name.trim();
  const existing = secrets.find(
    (secret) => secretId(secret) === secretId({ name: trimmed, project }),
  );
  /** The secrets that a returned sign-in may be for, whichever scope is chosen. */
  const namesakes = returned ? secrets.filter((secret) => secret.name === trimmed) : [];
  // An archived project takes no new secrets, but a sign-in can renew one that it has.
  const unlisted = new Set(
    [project, ...namesakes.map((secret) => secret.project ?? "")].filter(
      (id) => id && id !== noScope && !known.some((item) => item.id === id),
    ),
  );
  const scopeOptions = [
    ...(returned ? [{ value: noScope, label: "Choose a scope", disabled: true }] : []),
    { value: "", label: "Global — available to every run" },
    ...known.map((item) => ({ value: item.id, label: item.name })),
    ...Array.from(unlisted, (id) => ({ value: id, label: id })),
  ];
  const accesses = providerAccesses(provider);

  return (
    <form
      data-slot="secret-form"
      aria-busy={busy}
      noValidate
      className="space-y-6"
      onSubmit={handleSubmit(async (values) => {
        const trimmedName = values.name.trim();
        if (values.kind === "typed" || values.kind === "returned") {
          await onSave({
            name: trimmedName,
            project: values.project || null,
            value: values.value,
            description: values.description.trim() || null,
          });
          return;
        }
        // The callback-relay branch below never submits the form: Connect and Show callback URL
        // are independent actions, each with its own button, not one "value from" submission.
        if (values.kind === "relay") return;
        const currentAccesses = providerAccesses(values.provider);
        onAuthorize(
          {
            name: trimmedName,
            project: values.project || null,
            description: values.description.trim() || null,
            provider: values.provider,
            ...(source ? { source } : {}),
          },
          currentAccesses.length ? values.scopes.join(" ") : null,
        );
        setOpened(values.provider);
      })}
    >
      {!returned && (
        <div role="group" aria-label="Where the value comes from" className="flex flex-wrap gap-1">
          {(
            [
              ["typed", "Typed value"],
              ["oauth", "OAuth sign-in"],
              ["relay", "Callback relay"],
            ] as const
          ).map(([id, label]) => (
            <Button
              key={id}
              type="button"
              variant="ghost"
              size="sm"
              data-kind={id}
              aria-pressed={kind === id}
              className={cn(kind === id && "bg-muted text-foreground")}
              onClick={() => setValue("kind", id)}
            >
              {label}
            </Button>
          ))}
        </div>
      )}

      <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
        <Field
          label="Name"
          hint="The environment variable it is injected as: letters, digits and underscores."
        >
          {(controlProps) => (
            <Input
              {...controlProps}
              mono
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="API_KEY"
              {...register("name")}
            />
          )}
        </Field>
        <Field
          label="Scope"
          hint={
            projects.isError
              ? "Couldn’t load the projects; Global is still available."
              : "A project’s secret reaches only that project’s runs, and overrides a global one of the same name."
          }
        >
          {(controlProps) => (
            <Controller
              control={control}
              name="project"
              render={({ field }) => (
                <Select
                  {...controlProps}
                  name={field.name}
                  options={scopeOptions}
                  value={field.value}
                  onValueChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
          )}
        </Field>
        <Field
          label="Description"
          hint="What it is for. Shown in the list; never the value."
          className="sm:col-span-2"
        >
          {(controlProps) => (
            <Input
              {...controlProps}
              autoComplete="off"
              placeholder="What it’s for"
              {...register("description")}
            />
          )}
        </Field>
        {kind === "typed" ? (
          <Field
            label="Value"
            hint="Encrypted at rest on the machine. It is not shown again unless you reveal it."
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <Controller
                control={control}
                name="value"
                render={({ field }) => (
                  <SecretValueInput
                    control={controlProps}
                    value={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
            )}
          </Field>
        ) : kind === "relay" ? (
          <>
            <Field label="Provider">
              {(controlProps) => (
                <Controller
                  control={control}
                  name="relayProvider"
                  render={({ field }) => (
                    <Select
                      {...controlProps}
                      name={field.name}
                      options={relayProviders}
                      value={field.value}
                      onValueChange={field.onChange}
                      onBlur={field.onBlur}
                    />
                  )}
                />
              )}
            </Field>
            <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
              <Button
                type="button"
                data-slot="secret-relay-connect"
                disabled={relayBusy}
                disabledReason={relayBusyReason}
                onClick={() => void handleRelayConnect()}
              >
                {relayBusy && (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                )}
                Connect {providerLabel(relayProvider)}
              </Button>
              <Button
                type="button"
                variant="ghost"
                data-slot="secret-relay-callback-url"
                disabled={relayBusy}
                disabledReason={relayBusyReason}
                onClick={() => void handleShowRelayCallbackUrl()}
              >
                Show callback URL
              </Button>
            </div>
            {relayStatus && (
              <p
                role="status"
                data-slot="secret-relay-status"
                className="bg-muted rounded-lg border p-3 text-sm sm:col-span-2"
              >
                {relayStatus}
                {relayFlow && (
                  <>
                    {" "}
                    <a
                      href={relayFlow.authorize_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-slot="secret-relay-link"
                      className="inline-flex items-center gap-1 underline underline-offset-4"
                    >
                      Open the sign-in page
                      <ArrowUpRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                    </a>
                  </>
                )}
              </p>
            )}
            <p className="text-muted-foreground text-xs leading-relaxed sm:col-span-2">
              Opens the provider in a new tab. This node pulls the result back through{" "}
              <span className="font-mono">callback.withadi.dev</span> — no inbound connection to
              this machine is needed. Set{" "}
              <span className="font-mono">{relayProvider.toUpperCase()}_CLIENT_ID</span> and{" "}
              <span className="font-mono">{relayProvider.toUpperCase()}_CLIENT_SECRET</span> first
              (as typed secrets, same scope), and register the callback URL this prints with the
              provider — it stays the same across logins.
            </p>
          </>
        ) : kind === "oauth" ? (
          <>
            <Field label="Provider">
              {(controlProps) => (
                <Controller
                  control={control}
                  name="provider"
                  render={({ field }) => (
                    <Select
                      {...controlProps}
                      name={field.name}
                      options={oauthProviders}
                      value={field.value}
                      onValueChange={(next) => {
                        field.onChange(next);
                        setValue("scopes", []);
                      }}
                      onBlur={field.onBlur}
                    />
                  )}
                />
              )}
            </Field>
            {accesses.length > 0 && (
              <fieldset className="min-w-0 space-y-2 sm:col-span-2">
                <legend className="text-sm font-medium">Access</legend>
                <p className="text-muted-foreground text-xs">
                  What to ask {providerLabel(provider)} for. The secret records what was actually
                  granted.
                </p>
                <Controller
                  control={control}
                  name="scopes"
                  render={({ field }) => (
                    <div data-slot="secret-access" className="space-y-2">
                      {accesses.map((access) => (
                        <label key={access.scope} className="flex items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            className="accent-primary mt-0.5 size-4 shrink-0"
                            value={access.scope}
                            checked={field.value.includes(access.scope)}
                            onChange={(event) =>
                              field.onChange(
                                event.target.checked
                                  ? [...field.value, access.scope]
                                  : field.value.filter((scope) => scope !== access.scope),
                              )
                            }
                          />
                          {access.label}
                        </label>
                      ))}
                    </div>
                  )}
                />
              </fieldset>
            )}
          </>
        ) : null}
      </div>

      {existing && (
        <p
          role="status"
          data-slot="secret-exists"
          className="bg-muted rounded-lg border p-3 text-sm"
        >
          <span className="font-mono">{trimmed}</span> already exists in{" "}
          {scopeName(existing.project, known)}. Saving replaces its value
          {existing.oauth && kind === "typed"
            ? ` and drops its ${providerLabel(existing.oauth.provider)} sign-in`
            : ""}
          .{" "}
          <Link to={secretHref(existing)} className="underline underline-offset-4">
            Open it
          </Link>
        </p>
      )}
      {!existing && namesakes.length > 0 && (
        <p
          role="status"
          data-slot="secret-elsewhere"
          className="bg-muted rounded-lg border p-3 text-sm"
        >
          <span className="font-mono">{trimmed}</span> already exists in{" "}
          {namesakes.map((secret) => scopeName(secret.project, known)).join(" and ")}. If the
          sign-in is for {namesakes.length > 1 ? "one of them" : "that secret"}, choose its scope.
        </p>
      )}
      {opened && (
        <p
          role="status"
          data-slot="secret-oauth-opened"
          className="bg-muted rounded-lg border p-3 text-sm"
        >
          The {providerLabel(opened)} sign-in opened in a new tab. When it finishes, that tab
          returns here with <span className="font-mono">{trimmed}</span> stored, and this list picks
          it up. From the ADI app it opens in your browser instead, and the page it returns to there
          asks which secret it is for: <span className="font-mono">{trimmed}</span> in{" "}
          {scopeName(project, known)}.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3 border-t pt-5">
        {kind === "typed" || kind === "returned" ? (
          <Button
            type="submit"
            data-slot="secret-save"
            disabled={busy}
            disabledReason="The secret is being saved."
          >
            {busy && (
              <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            )}
            {busy ? "Saving…" : existing ? "Replace existing secret" : "Save secret"}
          </Button>
        ) : kind === "oauth" ? (
          <Button
            type="submit"
            data-slot="secret-authorize"
            disabled={!IS_PRIMARY_APP}
            disabledReason={oauthOnlyHere}
          >
            Authorize with {providerLabel(provider)}
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Button>
        ) : null}
        <Button asChild variant="ghost">
          <Link to={secretHref()} onClick={onCancel}>
            Cancel
          </Link>
        </Button>
        {(problem ?? error) && (
          <p
            role="alert"
            data-slot="secret-form-error"
            className="text-destructive min-w-0 basis-full text-sm sm:basis-auto"
          >
            {problem ?? error}
          </p>
        )}
      </div>
      {kind === "oauth" && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          You sign in at <span className="font-mono">oauth-router.withadi.dev</span> in a new tab —
          a provider will not redirect to a private <span className="font-mono">.adi</span> name —
          and the token comes back to this page, which stores it on the machine.
        </p>
      )}
    </form>
  );
}

type ReplaceSecretValues = {
  value: string;
  description: string;
};

/** A new value for an existing secret. The name and the scope are what the secret is. */
export function ReplaceSecretForm({
  secret,
  busy,
  error,
  onSave,
}: {
  secret: Secret;
  busy: boolean;
  error: string | null;
  onSave: (body: SetSecret) => Promise<boolean>;
}) {
  const {
    control,
    register,
    handleSubmit,
    setValue,
    clearErrors,
    formState: { errors },
  } = useForm<ReplaceSecretValues>({
    defaultValues: { value: "", description: secret.description ?? "" },
    mode: "onSubmit",
    reValidateMode: "onSubmit",
    resolver: (values): ResolverResult<ReplaceSecretValues> => {
      if (!values.value)
        return {
          values: {},
          errors: { root: { validate: { type: "validate", message: "Enter the new value." } } },
        };
      return { values, errors: {} };
    },
  });
  const problem = errors.root?.validate?.message ?? null;

  return (
    <form
      data-slot="secret-replace-form"
      aria-busy={busy}
      noValidate
      className="space-y-5"
      onSubmit={handleSubmit(async (values) => {
        // The description is sent along every time: a save without one would clear it.
        if (
          await onSave({
            name: secret.name,
            project: secret.project || null,
            value: values.value,
            description: values.description.trim() || null,
          })
        ) {
          setValue("value", "");
        }
      })}
    >
      <Field
        label="New value"
        hint={
          secret.oauth
            ? `Typing a value in makes this a typed secret: its ${providerLabel(secret.oauth.provider)} sign-in and refresh token are dropped.`
            : "Replaces the stored value. The old one is not kept."
        }
      >
        {(controlProps) => (
          <Controller
            control={control}
            name="value"
            render={({ field }) => (
              <SecretValueInput
                control={controlProps}
                value={field.value}
                onChange={(next) => {
                  clearErrors("root");
                  field.onChange(next);
                }}
              />
            )}
          />
        )}
      </Field>
      <Field label="Description" hint="Saved with the new value.">
        {(controlProps) => (
          <Input
            {...controlProps}
            autoComplete="off"
            placeholder="What it’s for"
            {...register("description")}
          />
        )}
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="outline"
          data-slot="secret-replace"
          disabled={busy}
          disabledReason="The secret is being saved."
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : "Replace value"}
        </Button>
        {(problem ?? error) && (
          <p
            role="alert"
            data-slot="secret-form-error"
            className="text-destructive min-w-0 text-sm"
          >
            {problem ?? error}
          </p>
        )}
      </div>
    </form>
  );
}
