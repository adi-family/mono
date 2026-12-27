import { useState } from "react";
import { Play, Plus, RefreshCw, Server, Square, X } from "lucide-react";

import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "@design-system/ui";

import {
  formatBytes,
  formatServicePorts,
  startProjectService,
  stopProjectService,
  type ProjectDetail,
  type ProjectService,
} from "../../../lib/projects";
import { ProjectServiceForm } from "./ProjectServiceForm";

function serviceStatusMeta(service: ProjectService): {
  label: string;
  variant: "success" | "warning" | "muted";
} {
  const st = service.state ?? (service.running ? "running" : "stopped");
  if (st === "running") return { label: "running", variant: "success" };
  if (st === "starting") return { label: "starting", variant: "warning" };
  if (st === "idle-stopped") return { label: "idle-stopped", variant: "muted" };
  return { label: "stopped", variant: "muted" };
}

export function ProjectServicesTab({
  source,
  detail,
  onDetailUpdated,
  onReload,
  onNotice,
  onError,
}: {
  source?: string;
  detail: ProjectDetail;
  onDetailUpdated: (next: ProjectDetail) => void;
  onReload: () => Promise<void>;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [busyService, setBusyService] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [showForm, setShowForm] = useState(false);

  async function handleStartStop(service: ProjectService, action: "start" | "stop") {
    setBusyService(service.name);
    try {
      if (action === "start") {
        await startProjectService(source, detail.id, service.name);
        onNotice(`Started service “${service.name}”.`);
      } else {
        await stopProjectService(source, detail.id, service.name);
        onNotice(`Stopped service “${service.name}”.`);
      }
      await onReload();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : `Failed to ${action} ${service.name}.`);
    } finally {
      setBusyService(null);
    }
  }

  return (
    <div className="space-y-5">
      <Card data-slot="project-services-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Server className="text-muted-foreground size-4" aria-hidden="true" />
            <CardTitle className="text-base">Services</CardTitle>
            <span className="text-muted-foreground text-xs">
              from <code className="font-mono">.adi/hive.yaml</code>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={reloading}
              disabledReason="Reloading config…"
              onClick={async () => {
                setReloading(true);
                try {
                  await onReload();
                } finally {
                  setReloading(false);
                }
              }}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Reload config
            </Button>
            <Button
              type="button"
              size="sm"
              variant={showForm ? "outline" : "default"}
              onClick={() => setShowForm((open) => !open)}
            >
              {showForm ? (
                <>
                  <X className="size-3.5" aria-hidden="true" />
                  Close form
                </>
              ) : (
                <>
                  <Plus className="size-3.5" aria-hidden="true" />
                  Add service
                </>
              )}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {detail.services.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm">
              {detail.has_hive
                ? "This project's .adi/hive.yaml declares no services."
                : "No .adi/hive.yaml — this project has no runtime services yet."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Service</th>
                    <th className="px-3 py-2 font-medium">Host</th>
                    <th className="px-3 py-2 font-medium">Ports</th>
                    <th className="px-3 py-2 font-medium">Command</th>
                    <th className="px-3 py-2 font-medium">Start</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Usage</th>
                    <th className="px-3 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {detail.services.map((svc) => {
                    const status = serviceStatusMeta(svc);
                    const hasRunner = Boolean(svc.run);
                    const isBusy = busyService === svc.name;
                    return (
                      <tr key={svc.name} className="hover:bg-accent/25">
                        <td className="px-3 py-2 font-medium">{svc.name}</td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs">
                          {svc.host ? (
                            <a
                              href={`http://${svc.host}`}
                              target="_blank"
                              rel="noreferrer"
                              className="text-primary underline-offset-4 hover:underline"
                            >
                              {svc.host}
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs tabular-nums">
                          {formatServicePorts(svc.ports)}
                        </td>
                        <td className="text-muted-foreground max-w-xs truncate px-3 py-2 font-mono text-xs">
                          {svc.run ?? "—"}
                        </td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs">
                          {svc.start ?? "always"}
                          {svc.start === "on-demand" && svc.idle_stop ? ` (${svc.idle_stop})` : ""}
                        </td>
                        <td className="px-3 py-2">
                          {hasRunner ? (
                            <Badge variant={status.variant}>{status.label}</Badge>
                          ) : (
                            <span className="text-muted-foreground text-xs">—</span>
                          )}
                        </td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs tabular-nums">
                          {svc.usage
                            ? `${svc.usage.cpu_percent.toFixed(1)}% · ${formatBytes(svc.usage.memory_bytes)}`
                            : "—"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {hasRunner ? (
                            svc.running ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                disabledReason="Stopping service…"
                                onClick={() => void handleStartStop(svc, "stop")}
                              >
                                <Square className="size-3" aria-hidden="true" />
                                Stop
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                disabledReason="Starting service…"
                                onClick={() => void handleStartStop(svc, "start")}
                              >
                                <Play className="size-3" aria-hidden="true" />
                                Start
                              </Button>
                            )
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {showForm && (
            <ProjectServiceForm
              source={source}
              projectId={detail.id}
              onCreated={(next, serviceName) => {
                onDetailUpdated(next);
                setShowForm(false);
                onNotice(`Added service “${serviceName}” to .adi/hive.yaml.`);
              }}
              onCancel={() => setShowForm(false)}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
