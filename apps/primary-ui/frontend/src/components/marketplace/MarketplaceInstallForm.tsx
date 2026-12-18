import type { UseQueryResult } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useForm } from "react-hook-form";

import { Button } from "@design-system/ui";

import type { MarketplaceApp } from "../../lib/marketplace";

const inputClass =
  "border-input bg-background focus-visible:ring-ring h-10 w-full rounded-md border px-3 text-sm outline-none focus-visible:ring-2";

export type MarketplaceInstallValues = {
  destination: "new" | "existing" | "global";
  projectName: string;
  project: string;
  name: string;
  start: boolean;
};

export type MarketplaceProjectsData = {
  projects: { id: string; name: string; archived_at?: number | null }[];
};

export function MarketplaceInstallForm({
  app,
  machine,
  legacy,
  element,
  defaultProject,
  busy,
  error,
  projects,
  onCancel,
  onInstall,
}: {
  app: MarketplaceApp;
  machine: string;
  legacy: boolean;
  element?: string;
  defaultProject?: string;
  busy: boolean;
  error: string | null;
  projects: UseQueryResult<MarketplaceProjectsData>;
  onCancel: () => void;
  onInstall: (values: MarketplaceInstallValues) => Promise<void>;
}) {
  const { register, handleSubmit, watch } = useForm<MarketplaceInstallValues>({
    defaultValues: {
      destination: defaultProject ? "existing" : "new",
      projectName: app.elements.find((item) => item.kind === "project")?.name ?? app.name,
      project: defaultProject ?? "",
      name: app.name,
      start: true,
    },
  });
  const destination = watch("destination");
  const projectName = watch("projectName");
  const project = watch("project");
  const name = watch("name");
  const disabled = {
    disabled: busy,
    disabledReason: "Wait for the current marketplace action to finish.",
  };

  return (
    <form
      data-slot="marketplace-install-form"
      className="space-y-5"
      aria-busy={busy}
      onSubmit={handleSubmit(onInstall)}
    >
      {element && <p className="text-muted-foreground text-sm">Installing {element} on its own.</p>}
      <fieldset disabled={busy} className="space-y-4">
        <legend className="mb-3 text-sm font-medium">Where should this be installed?</legend>
        {(
          [
            ["new", "A new project"],
            ["existing", "An existing project"],
            ...(app.require_project ? [] : ([["global", "Globally"]] as const)),
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-sm">
            <input type="radio" value={value} {...register("destination")} />
            {label}
          </label>
        ))}
        {app.require_project && (
          <p className="text-muted-foreground text-sm">{app.name} only installs into a project.</p>
        )}
        {destination === "new" && (
          <label className="block space-y-2 text-sm">
            <span>Project name</span>
            <input
              aria-label="Project name"
              required
              {...register("projectName", { required: true })}
              className={inputClass}
            />
          </label>
        )}
        {destination === "existing" && (
          <>
            <label className="block space-y-2 text-sm">
              <span>Project</span>
              {/* Controlled on purpose. The project list loads only once this dialog is open, and
                  when it arrives the stand-in option for `defaultProject` is replaced by the real
                  one: an uncontrolled select falls back to "Choose a project" at that point while
                  the form still holds the id, so the button stays enabled and the browser's own
                  required-field prompt blocks the submit. */}
              <select
                aria-label="Project"
                required
                {...register("project", { required: true })}
                value={project}
                className={inputClass}
              >
                <option value="">
                  {projects.isPending ? "Loading projects…" : "Choose a project"}
                </option>
                {defaultProject &&
                  !projects.data?.projects.some(
                    (item) => !item.archived_at && item.id === defaultProject,
                  ) && (
                    <option key={defaultProject} value={defaultProject}>
                      {defaultProject}
                    </option>
                  )}
                {projects.data?.projects
                  .filter((item) => !item.archived_at)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
            </label>
            {projects.isError && (
              <p role="alert" className="text-destructive text-sm">
                Couldn’t load projects.{" "}
                <button type="button" className="underline" onClick={() => void projects.refetch()}>
                  Try again
                </button>
              </p>
            )}
          </>
        )}
        {destination === "global" && (
          <p className="text-muted-foreground text-sm">
            Available globally on {machine}. Use a project to keep multiple copies separate.
          </p>
        )}
        {legacy && (
          <>
            <label className="block space-y-2 text-sm">
              <span>Copy name</span>
              <input
                aria-label="Copy name"
                required
                {...register("name", { required: true })}
                className={inputClass}
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" {...register("start")} />
              Start it right away
            </label>
          </>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" {...disabled} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={
            busy ||
            (destination === "new" && !projectName.trim()) ||
            (destination === "existing" && !project) ||
            (legacy && !name.trim())
          }
          disabledReason={
            busy
              ? "Installation is in progress."
              : "Choose a destination and fill in the required names."
          }
        >
          {busy && <LoaderCircle className="size-4 animate-spin" />}
          {busy ? "Installing…" : "Install"}
        </Button>
      </div>
    </form>
  );
}
