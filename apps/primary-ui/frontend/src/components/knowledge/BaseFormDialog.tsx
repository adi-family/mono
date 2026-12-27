import { useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { Button } from "@design-system/ui";

import { sourceKey, sourceName } from "../../lib/app-chat-sources";
import {
  buildBaseAddress,
  isValidSegment,
  type KnowledgeAgentOption,
  type KnowledgeLevel,
  type KnowledgeProviderDto,
  type NewKnowledgeBaseInput,
} from "../../lib/knowledge";
import type { SettingsProject } from "../../lib/settings-api";

interface BaseFormValues {
  level: KnowledgeLevel;
  owner: string;
  name: string;
  provider: string;
  description: string;
}

export function BaseFormDialog({
  source,
  availableSources,
  onSourceChange,
  defaultLevel = "global",
  projects,
  agents,
  providers,
  busy,
  error,
  onCreate,
  onClose,
}: {
  source?: string;
  availableSources?: readonly (string | undefined)[];
  onSourceChange?: (source?: string) => void;
  defaultLevel?: KnowledgeLevel;
  projects: readonly SettingsProject[];
  agents: readonly KnowledgeAgentOption[];
  providers: readonly KnowledgeProviderDto[];
  busy: boolean;
  error?: string | null;
  onCreate: (input: NewKnowledgeBaseInput) => Promise<boolean>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const defaultProvider =
    providers.find((p) => p.name === "sqlite")?.name ?? providers[0]?.name ?? "sqlite";

  const {
    register,
    watch,
    setValue,
    handleSubmit,
    formState: { errors },
  } = useForm<BaseFormValues>({
    defaultValues: {
      level: defaultLevel,
      owner:
        defaultLevel === "project"
          ? (projects[0]?.id ?? "")
          : defaultLevel === "agent"
            ? (agents[0]?.name ?? "")
            : "",
      name: defaultLevel === "agent" ? "memory" : "notes",
      provider: defaultProvider,
      description: "",
    },
  });

  const level = watch("level");
  const owner = watch("owner");
  const name = watch("name");

  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const previewAddress = buildBaseAddress(level, owner || "<owner>", name || "<name>");

  const onSubmit = handleSubmit(async (values) => {
    const base = buildBaseAddress(values.level, values.owner, values.name);
    const description = values.description.trim();
    const ok = await onCreate({
      base,
      provider: values.provider || undefined,
      description: description || undefined,
    });
    if (ok) onClose();
  });

  const inputClass =
    "border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2";

  return (
    <dialog
      ref={ref}
      data-slot="knowledge-base-dialog"
      aria-label="New knowledge base"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-1 text-lg font-semibold">New knowledge base</h2>
      <p className="text-muted-foreground mb-4 font-mono text-xs">{previewAddress}</p>

      <form onSubmit={onSubmit} className="space-y-4">
        {availableSources && availableSources.length > 1 && onSourceChange && (
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Machine</span>
            <select
              aria-label="Machine"
              data-slot="knowledge-base-source"
              className={inputClass}
              value={sourceKey(source)}
              onChange={(event) => {
                const next = event.target.value || undefined;
                onSourceChange(next);
                if (level !== "global") setValue("owner", "");
              }}
            >
              {availableSources.map((candidate) => (
                <option key={sourceKey(candidate)} value={sourceKey(candidate)}>
                  {sourceName(candidate)}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Scope</span>
            <select
              className={inputClass}
              {...register("level", {
                onChange: (event) => {
                  const nextLevel = event.target.value as KnowledgeLevel;
                  if (nextLevel === "global") {
                    setValue("owner", "");
                  } else if (nextLevel === "project") {
                    setValue("owner", projects[0]?.id ?? "");
                  } else if (nextLevel === "agent") {
                    setValue("owner", agents[0]?.name ?? "");
                  }
                },
              })}
            >
              <option value="agent">Agent</option>
              <option value="project">Project</option>
              <option value="global">Global (shared)</option>
            </select>
          </label>

          {level !== "global" ? (
            <label className="block space-y-1.5 text-xs">
              <span className="text-muted-foreground font-medium">
                {level === "project" ? "Project" : "Agent"}
              </span>
              <input
                type="text"
                list={level === "project" ? "kb-project-options" : "kb-agent-options"}
                placeholder={level === "project" ? "project-id" : "agent-name"}
                className={`${inputClass} font-mono`}
                {...register("owner", {
                  validate: (value) =>
                    isValidSegment(value) || "Use letters, numbers, -, _, or . (no leading dot).",
                })}
              />
              {level === "project" ? (
                <datalist id="kb-project-options">
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </datalist>
              ) : (
                <datalist id="kb-agent-options">
                  {agents.map((a) => (
                    <option key={a.name} value={a.name} />
                  ))}
                </datalist>
              )}
              {errors.owner && (
                <span role="alert" className="text-destructive block text-xs">
                  {errors.owner.message}
                </span>
              )}
            </label>
          ) : (
            <div className="flex items-end pb-2 text-xs">
              <span className="text-muted-foreground">Readable and writable by every agent.</span>
            </div>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Base name</span>
            <input
              autoFocus
              type="text"
              placeholder="runbooks"
              className={`${inputClass} font-mono`}
              {...register("name", {
                validate: (value) =>
                  isValidSegment(value) || "Use letters, numbers, -, _, or . (no leading dot).",
              })}
            />
            {errors.name && (
              <span role="alert" className="text-destructive block text-xs">
                {errors.name.message}
              </span>
            )}
          </label>

          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Provider</span>
            <select className={inputClass} {...register("provider")}>
              {providers.length > 0 ? (
                providers.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                  </option>
                ))
              ) : (
                <option value="sqlite">sqlite</option>
              )}
            </select>
          </label>
        </div>

        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Description</span>
          <textarea
            rows={2}
            placeholder="What belongs in this base (optional)"
            className={`${inputClass} resize-y`}
            {...register("description")}
          />
        </label>

        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for the knowledge base to finish creating."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy}
            disabledReason="Creating the knowledge base."
            data-slot="knowledge-base-submit"
          >
            {busy ? "Creating…" : "Create base"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
