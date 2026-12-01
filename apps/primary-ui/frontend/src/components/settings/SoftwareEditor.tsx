import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, FlaskConical, LoaderCircle } from "lucide-react";
import { Controller, useForm, type ResolverResult } from "react-hook-form";
import { Link } from "react-router-dom";

import { Badge, Button, Field, Input, Select, Switch, Textarea } from "@design-system/ui";

import {
  CUSTOM_CATEGORY_VALUE,
  draftOfInstall,
  emptySoftwareDraft,
  normalizeSlug,
  parseVersionArgs,
  saveSoftwareBody,
  softwareDraftProblem,
  softwareHref,
  sourceDisplayLabel,
  type SaveSoftware,
  type SoftwareCategory,
  type SoftwareDraft,
  type SoftwareInstall,
  type SoftwareProbe,
} from "../../lib/software";

function Disclosure({
  title,
  summary,
  hint,
  defaultOpen = false,
  slot,
  children,
}: {
  title: string;
  summary?: ReactNode;
  hint?: ReactNode;
  defaultOpen?: boolean;
  slot?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div data-slot={slot} className="rounded-lg border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="hover:bg-accent/50 focus-visible:ring-ring flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-4 py-3 text-left transition-colors outline-none focus-visible:ring-2"
      >
        <span className="flex min-w-0 items-center gap-2">
          {open ? (
            <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          )}
          <span className="text-sm font-medium">{title}</span>
        </span>
        {summary && <span className="text-muted-foreground shrink-0 text-xs">{summary}</span>}
      </button>
      {open && (
        <div className="space-y-4 border-t px-4 py-4">
          {hint && <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>}
          {children}
        </div>
      )}
    </div>
  );
}

function ProbeBanner({ probe }: { probe: SoftwareProbe }) {
  const ok = probe.exists && probe.executable && !probe.error;
  return (
    <div
      role="status"
      data-slot="software-probe-result"
      data-ok={String(ok)}
      className="bg-muted/40 flex flex-wrap items-start gap-3 rounded-lg border px-3.5 py-3 text-sm"
    >
      <Badge variant={ok ? "success" : "destructive"}>
        {ok ? "Executable found" : "Not ready"}
      </Badge>
      <div className="min-w-0 flex-1 space-y-1">
        {probe.error ? (
          <p className="text-destructive text-sm">{probe.error}</p>
        ) : (
          <p className="leading-relaxed">
            {probe.version ? (
              <code className="font-mono text-xs">{probe.version}</code>
            ) : (
              <span className="text-muted-foreground text-xs">
                Verified executable (no version output)
              </span>
            )}
          </p>
        )}
        <p className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-xs break-all">
          <span>{probe.expanded_path}</span>
          {probe.resolved_path && <span>→ {probe.resolved_path}</span>}
          {ok && <span>({sourceDisplayLabel(probe.source)})</span>}
        </p>
      </div>
    </div>
  );
}

/**
 * Create or edit a manual software installation. Supports built-in slugged categories as well as
 * custom geek categories, path probing, extra leading arguments, and environment variables.
 */
export function SoftwareEditor({
  categories,
  entry,
  initialCategory,
  busy,
  probing,
  probe,
  error,
  onSave,
  onProbe,
  onClearProbe,
}: {
  categories: SoftwareCategory[];
  /** Existing manual entry being edited; absent when adding a new installation. */
  entry?: SoftwareInstall;
  initialCategory?: string;
  busy: boolean;
  probing: boolean;
  probe: SoftwareProbe | null;
  error: string | null;
  onSave: (body: SaveSoftware) => Promise<boolean>;
  onProbe: (path: string, versionArgs: string[]) => Promise<void>;
  onClearProbe: () => void;
}) {
  const knownSlugs = categories.map((item) => item.slug);
  const [defaultValues] = useState<SoftwareDraft>(() => {
    if (entry) return draftOfInstall(entry, categories);
    return emptySoftwareDraft(initialCategory, knownSlugs);
  });

  const {
    control,
    register,
    handleSubmit,
    watch,
    getValues,
    clearErrors,
    formState: { errors },
  } = useForm<SoftwareDraft>({
    defaultValues,
    mode: "onSubmit",
    reValidateMode: "onSubmit",
    resolver: (values): ResolverResult<SoftwareDraft> => {
      const found = softwareDraftProblem(values);
      if (found) {
        return {
          values: {},
          errors: { root: { validate: { type: "validate", message: found } } },
        };
      }
      return { values, errors: {} };
    },
  });

  const draft = watch();
  const problem = errors.root?.validate?.message ?? null;

  useEffect(() => {
    const subscription = watch(() => {
      clearErrors("root");
    });
    return () => subscription.unsubscribe();
  }, [watch, clearErrors]);

  const categoryOptions = [
    ...categories.map((cat) => ({
      value: cat.slug,
      label: `${cat.name} (${cat.slug})`,
    })),
    { value: CUSTOM_CATEGORY_VALUE, label: "Custom category…" },
  ];

  const isCustomCategory = draft.categoryChoice === CUSTOM_CATEGORY_VALUE;
  const normalizedCustomSlug = normalizeSlug(draft.customSlug);
  const hasAdvanced =
    !!draft.argsText.trim() ||
    !!draft.envText.trim() ||
    !!draft.versionArgsText.trim() ||
    !!draft.notes.trim();

  const currentBody = saveSoftwareBody(draft);
  const initialBody = entry ? saveSoftwareBody(draftOfInstall(entry, categories)) : null;
  const changed = !entry || JSON.stringify(currentBody) !== JSON.stringify(initialBody);
  const canProbe = !!draft.path.trim() && !probing && !busy;

  return (
    <form
      data-slot="software-form"
      aria-busy={busy || probing}
      noValidate
      className="space-y-7"
      onSubmit={handleSubmit(async (values) => {
        await onSave(saveSoftwareBody(values));
      })}
    >
      <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
        <Field
          label="Category"
          hint="Slugged category this binary provides. Pick Custom to define your own slug."
          className={isCustomCategory ? undefined : "sm:col-span-2"}
        >
          {(controlProps) => (
            <Controller
              control={control}
              name="categoryChoice"
              render={({ field }) => (
                <Select
                  {...controlProps}
                  name={field.name}
                  options={categoryOptions}
                  value={field.value}
                  onValueChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
          )}
        </Field>

        {isCustomCategory && (
          <>
            <Field
              label="Category slug"
              hint={
                normalizedCustomSlug ? (
                  <>
                    Stored as <code className="font-mono">{normalizedCustomSlug}</code>.
                  </>
                ) : (
                  "Lowercase letters, digits and hyphens (e.g. aider, cursor-cli, llama-cpp)."
                )
              }
            >
              {(controlProps) => (
                <Input
                  {...controlProps}
                  mono
                  required
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="cursor-cli"
                  {...register("customSlug")}
                />
              )}
            </Field>
            <Field label="Category name" hint="Optional display title for this new category.">
              {(controlProps) => (
                <Input
                  {...controlProps}
                  autoComplete="off"
                  placeholder="Cursor CLI"
                  {...register("customName")}
                />
              )}
            </Field>
            <Field
              label="Category description"
              hint="Optional one-line note shown under the title."
            >
              {(controlProps) => (
                <Input
                  {...controlProps}
                  autoComplete="off"
                  placeholder="What this tool is used for"
                  {...register("customDescription")}
                />
              )}
            </Field>
          </>
        )}

        <Field
          label="Source label"
          hint="Helps tell multiple versions apart (e.g. Claude Corp, Node 20 LTS, Nightly)."
        >
          {(controlProps) => (
            <Input
              {...controlProps}
              autoComplete="off"
              placeholder="Custom build"
              {...register("label")}
            />
          )}
        </Field>

        <div data-slot="field" className="flex min-w-0 flex-col gap-1.5">
          <span id="software-default-label" className="text-sm leading-none font-medium">
            Default for category
          </span>
          <div className="flex min-h-8 items-center gap-3">
            <Controller
              control={control}
              name="setDefault"
              render={({ field }) => (
                <Switch
                  name={field.name}
                  aria-labelledby="software-default-label"
                  aria-describedby="software-default-hint"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                  onBlur={field.onBlur}
                />
              )}
            />
            <span className="text-sm">{draft.setDefault ? "Use as default" : "Keep current"}</span>
          </div>
          <p id="software-default-hint" className="text-muted-foreground text-xs leading-relaxed">
            When on, ADI subsystems resolving this category pick this installation first.
          </p>
        </div>

        <Field
          label="Executable path"
          hint="Absolute path or ~/… to the binary or wrapper script."
          className="sm:col-span-2"
        >
          {(controlProps) => (
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-56 flex-1">
                <Input
                  {...controlProps}
                  mono
                  required
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="/opt/homebrew/bin/claude or ~/.local/bin/my-wrapper"
                  {...register("path", {
                    onChange: () => onClearProbe(),
                  })}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-slot="software-probe"
                disabled={!canProbe}
                disabledReason={
                  probing
                    ? "Checking executable…"
                    : busy
                      ? "Wait for the current action to finish."
                      : "Enter an executable path to check."
                }
                onClick={() =>
                  void onProbe(getValues("path"), parseVersionArgs(getValues("versionArgsText")))
                }
              >
                {probing ? (
                  <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <FlaskConical className="size-3.5" aria-hidden="true" />
                )}
                {probing ? "Checking…" : "Verify path"}
              </Button>
            </div>
          )}
        </Field>
      </div>

      {probe && !probing && <ProbeBanner probe={probe} />}

      <Disclosure
        slot="software-advanced"
        title="Advanced launch options"
        summary={hasAdvanced ? "Configured" : "Defaults"}
        hint="Optional overrides for power users: custom version flags, fixed leading arguments, and environment variables."
        defaultOpen={hasAdvanced}
      >
        <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
          <Field
            label="Version probe flags"
            hint="Space-separated flags run to read the version. Blank uses --version."
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                mono
                autoComplete="off"
                spellCheck={false}
                placeholder="--version"
                {...register("versionArgsText")}
              />
            )}
          </Field>

          <Field
            label="Leading arguments"
            hint="One argument per line, prepended whenever ADI invokes this installation."
          >
            {(controlProps) => (
              <Textarea
                {...controlProps}
                mono
                rows={3}
                spellCheck={false}
                placeholder={"--config\n~/.config/custom.json"}
                {...register("argsText")}
              />
            )}
          </Field>

          <Field
            label="Environment variables"
            hint="One KEY=VALUE per line, applied when launching this installation."
          >
            {(controlProps) => (
              <Textarea
                {...controlProps}
                mono
                rows={3}
                spellCheck={false}
                placeholder={"CLAUDE_CONFIG_DIR=/Users/me/.claude-work"}
                {...register("envText")}
              />
            )}
          </Field>

          <Field
            label="Notes"
            hint="Optional reminder shown in the software list."
            className="sm:col-span-2"
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                autoComplete="off"
                placeholder="Pinned for project X"
                {...register("notes")}
              />
            )}
          </Field>
        </div>
      </Disclosure>

      <div className="flex flex-wrap items-center gap-3 border-t pt-5">
        <Button
          type="submit"
          data-slot="software-save"
          disabled={busy || !changed}
          disabledReason={busy ? "Saving installation…" : "There are no changes to save."}
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : entry ? "Save changes" : "Add installation"}
        </Button>
        <Button asChild variant="ghost">
          <Link to={softwareHref()}>{entry && !changed ? "Back to software" : "Cancel"}</Link>
        </Button>
        {(problem ?? error) && (
          <p
            role="alert"
            data-slot="software-form-error"
            className="text-destructive min-w-0 basis-full text-sm sm:basis-auto"
          >
            {problem ?? error}
          </p>
        )}
      </div>
    </form>
  );
}
