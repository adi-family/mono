import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";

import { Button, Field, Input, Select, Textarea, cn } from "@design-system/ui";

import {
  createProjectService,
  parseEnvMap,
  parseLines,
  parseOptionalPort,
  type NewService,
  type ProjectDetail,
} from "../../../lib/projects";

const DOCKER_PULL_OPTIONS = [
  { value: "", label: "— default —" },
  { value: "missing", label: "missing" },
  { value: "always", label: "always" },
  { value: "never", label: "never" },
] as const;

export function ProjectServiceForm({
  source,
  projectId,
  onCreated,
  onCancel,
}: {
  source?: string;
  projectId: string;
  onCreated: (next: ProjectDetail, serviceName: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"script" | "docker">("script");
  const [runCmd, setRunCmd] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [startPolicy, setStartPolicy] = useState<"on-demand" | "always">("on-demand");
  const [idleStop, setIdleStop] = useState("");
  const [image, setImage] = useState("");
  const [containerPort, setContainerPort] = useState("");
  const [pull, setPull] = useState("");
  const [volumes, setVolumes] = useState("");
  const [envText, setEnvText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("A service name is required.");
      return;
    }

    const hostOpt = host.trim() || null;
    const parsedHostPort = parseOptionalPort(port);
    if (!parsedHostPort.ok) {
      setFormError(parsedHostPort.error);
      return;
    }

    let runField = "";
    let dockerField: NewService["docker"] = null;

    if (kind === "docker") {
      const trimmedImage = image.trim();
      if (!trimmedImage) {
        setFormError("A Docker image is required.");
        return;
      }
      const parsedCport = parseOptionalPort(containerPort);
      if (!parsedCport.ok) {
        setFormError("Container port must be a number between 1 and 65535.");
        return;
      }
      dockerField = {
        image: trimmedImage,
        container_port: parsedCport.value,
        volumes: parseLines(volumes),
        environment: parseEnvMap(envText),
        pull: pull.trim() || null,
        args: [],
        command: [],
      };
    } else {
      const trimmedRun = runCmd.trim();
      if (!trimmedRun) {
        setFormError("A run command is required.");
        return;
      }
      runField = trimmedRun;
    }

    const onDemand = startPolicy === "on-demand";
    const startField = onDemand !== Boolean(hostOpt) ? (onDemand ? "on-demand" : "always") : null;
    const idleTrimmed = idleStop.trim();

    const body: NewService = {
      project: projectId,
      name: trimmedName,
      run: runField,
      host: hostOpt,
      port: parsedHostPort.value,
      working_dir: null,
      restart: null,
      start: startField,
      idle_stop: onDemand && idleTrimmed ? idleTrimmed : null,
      stop_grace: null,
      docker: dockerField,
    };

    setCreating(true);
    try {
      const next = await createProjectService(source, body);
      onCreated(next, trimmedName);
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : "Failed to add service.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <form
      data-slot="project-service-form"
      className="bg-muted/20 space-y-4 rounded-lg border p-4"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">Add service to .adi/hive.yaml</h4>
        <div
          role="group"
          aria-label="Runner kind"
          className="bg-muted inline-flex rounded-md p-0.5"
        >
          {(["script", "docker"] as const).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setKind(option)}
              className={cn(
                "cursor-pointer rounded px-2.5 py-1 text-xs font-medium capitalize transition-colors",
                kind === option
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {option}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Service name" hint="Key under services:">
          {(control) => (
            <Input
              {...control}
              mono
              placeholder="api"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>

        {kind === "script" ? (
          <Field label="Command" hint="Runs via sh -c with $PORT injected">
            {(control) => (
              <Input
                {...control}
                mono
                placeholder="bun run start"
                value={runCmd}
                onChange={(e) => setRunCmd(e.target.value)}
              />
            )}
          </Field>
        ) : (
          <Field label="Docker image" hint="Container image to run">
            {(control) => (
              <Input
                {...control}
                mono
                placeholder="nginx:1.27"
                value={image}
                onChange={(e) => setImage(e.target.value)}
              />
            )}
          </Field>
        )}

        {kind === "docker" && (
          <>
            <Field label="Container port" hint="Port inside the container">
              {(control) => (
                <Input
                  {...control}
                  mono
                  placeholder="8080"
                  value={containerPort}
                  onChange={(e) => setContainerPort(e.target.value)}
                />
              )}
            </Field>
            <Field label="Pull policy">
              {(control) => (
                <Select
                  {...control}
                  options={DOCKER_PULL_OPTIONS}
                  value={pull}
                  onValueChange={setPull}
                />
              )}
            </Field>
            <Field label="Volumes" hint="One host:container[:mode] per line">
              {(control) => (
                <Textarea
                  {...control}
                  mono
                  rows={2}
                  placeholder="./data:/data"
                  value={volumes}
                  onChange={(e) => setVolumes(e.target.value)}
                />
              )}
            </Field>
            <Field label="Environment" hint="One KEY=VALUE per line">
              {(control) => (
                <Textarea
                  {...control}
                  mono
                  rows={2}
                  placeholder="LOG_LEVEL=debug"
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                />
              )}
            </Field>
          </>
        )}

        <Field label="Host (optional)" hint="Routed by the front door, e.g. myapp.adi">
          {(control) => (
            <Input
              {...control}
              mono
              placeholder="myapp.adi"
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          )}
        </Field>

        <Field label="Host port (optional)" hint="Empty = auto-leased via ports-manager">
          {(control) => (
            <Input
              {...control}
              mono
              placeholder="auto"
              value={port}
              onChange={(e) => setPort(e.target.value)}
            />
          )}
        </Field>

        <Field label="Start policy">
          {(control) => (
            <Select
              {...control}
              options={[
                { value: "on-demand", label: "on-demand (start on request)" },
                { value: "always", label: "always (start with hive)" },
              ]}
              value={startPolicy}
              onValueChange={(next) => setStartPolicy(next === "always" ? "always" : "on-demand")}
            />
          )}
        </Field>

        {startPolicy === "on-demand" && (
          <Field label="Idle stop (optional)" hint="Default: 1h">
            {(control) => (
              <Input
                {...control}
                mono
                placeholder="1h"
                value={idleStop}
                onChange={(e) => setIdleStop(e.target.value)}
              />
            )}
          </Field>
        )}
      </div>

      {formError && (
        <p role="alert" className="text-destructive text-sm">
          {formError}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={creating}
          disabledReason="Adding service to .adi/hive.yaml…"
        >
          <Plus className="size-4" aria-hidden="true" />
          {creating ? "Adding…" : "Add service"}
        </Button>
      </div>
    </form>
  );
}
