import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, LoaderCircle, Plus, Radio, RefreshCw, Search, Trash2, X } from "lucide-react";

import { Badge, Button, Card, Field, Input, SettingsSection, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  annotateUsedPorts,
  filterLeases,
  filterUsedPorts,
  formatMemoryBytes,
  loadPorts,
  loadUsedPorts,
  portsKey,
  releasePort,
  reservePort,
  usedPortsKey,
  type PortLease,
} from "../../lib/ports";
import { useSettingsSource } from "../../lib/settings-source";
import { LoadProblem } from "./shared";

const description =
  "Static port lease registry for managed services and a live scan of listening TCP ports.";

export function PortsSettings() {
  const [source] = useSettingsSource();
  const machine = source ? sourceName(source) : "this machine";
  const queryClient = useQueryClient();

  const [serviceInput, setServiceInput] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [leaseQuery, setLeaseQuery] = useState("");
  const [usedQuery, setUsedQuery] = useState("");
  const [managedOnly, setManagedOnly] = useState(false);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastReserved, setLastReserved] = useState<string | null>(null);

  const portsQuery = useQuery({
    queryKey: portsKey(source),
    queryFn: loadPorts(source),
  });

  const usedPortsQuery = useQuery({
    queryKey: usedPortsKey(source),
    queryFn: loadUsedPorts(source),
  });

  useEffect(() => {
    setError(null);
    setNotice(null);
    setLastReserved(null);
  }, [source]);

  const leases = portsQuery.data?.leases ?? [];
  const usedList = usedPortsQuery.data?.ports ?? [];
  const visibleLeases = filterLeases(leases, leaseQuery);
  const annotatedUsed = annotateUsedPorts(usedList, leases);
  const visibleUsed = filterUsedPorts(annotatedUsed, { managedOnly, query: usedQuery });
  const managedCount = annotatedUsed.filter((row) => row.isAdiManaged).length;

  async function refreshAll() {
    await Promise.all([portsQuery.refetch(), usedPortsQuery.refetch()]);
  }

  async function handleReserve(event: React.FormEvent) {
    event.preventDefault();
    const service = serviceInput.trim();
    const key = keyInput.trim();
    if (!service || !key || busy !== null) return;
    setBusy("reserve");
    setError(null);
    setNotice(null);
    try {
      const reserved = await reservePort({ service, key }, source);
      setLastReserved(`${reserved.service}/${reserved.key} → :${reserved.port}`);
      setServiceInput("");
      setKeyInput("");
      await queryClient.invalidateQueries({ queryKey: portsKey(source) });
      await queryClient.invalidateQueries({ queryKey: usedPortsKey(source) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not reserve port.");
    } finally {
      setBusy(null);
    }
  }

  async function handleRelease(lease: PortLease) {
    if (busy !== null) return;
    const rowKey = `release:${lease.service}/${lease.key}`;
    setBusy(rowKey);
    setError(null);
    setNotice(null);
    try {
      const result = await releasePort({ service: lease.service, key: lease.key }, source);
      if (result.freed === null) {
        setError("There was no port to release.");
      } else {
        setNotice(`Released ${result.service}/${result.key} (:${result.freed}).`);
      }
      await queryClient.invalidateQueries({ queryKey: portsKey(source) });
      await queryClient.invalidateQueries({ queryKey: usedPortsKey(source) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not release lease.");
    } finally {
      setBusy(null);
    }
  }

  const refreshing = portsQuery.isFetching || usedPortsQuery.isFetching;

  return (
    <SettingsSection
      data-slot="settings-ports"
      title="Ports"
      description={description}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Refresh ports"
          disabled={refreshing || busy !== null}
          disabledReason={
            busy !== null ? "Wait for the current port action to finish." : "Already refreshing."
          }
          onClick={() => void refreshAll()}
        >
          <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} aria-hidden="true" />
          Refresh
        </Button>
      }
    >
      <div className="space-y-5">
        {error && (
          <div
            role="alert"
            data-slot="ports-error"
            className="border-destructive/40 bg-destructive/5 text-destructive flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {notice && (
          <div
            role="status"
            data-slot="ports-notice"
            className="bg-muted/60 flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Port registry & leases */}
        <Card data-slot="ports-registry" className="space-y-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold">Port registry</h4>
              <p className="text-muted-foreground text-xs">
                {portsQuery.data
                  ? `Allocator range ${portsQuery.data.range.start}–${portsQuery.data.range.end} on ${machine}.`
                  : `Static port leases on ${machine}.`}
              </p>
            </div>
            <Badge variant="outline" dot={false}>
              {leases.length === 1 ? "1 lease" : `${leases.length} leases`}
            </Badge>
          </div>

          {portsQuery.isPending ? (
            <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              Loading port registry…
            </div>
          ) : portsQuery.isError ? (
            <LoadProblem subject="port registry" machine={machine} query={portsQuery} />
          ) : (
            <>
              {leases.length > 5 && (
                <div className="relative max-w-xs">
                  <Search
                    className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                    aria-hidden="true"
                  />
                  <Input
                    data-slot="ports-leases-search"
                    size="sm"
                    aria-label="Filter leases"
                    placeholder="Filter leases by service, key, or port…"
                    className="pl-8"
                    value={leaseQuery}
                    onChange={(event) => setLeaseQuery(event.currentTarget.value)}
                  />
                </div>
              )}

              {visibleLeases.length === 0 ? (
                <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-4 text-center text-xs">
                  {leases.length === 0
                    ? "No ports reserved yet — reserve one below."
                    : "No leases match that filter."}
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                      <tr>
                        <th className="px-3 py-2 font-medium">Service</th>
                        <th className="px-3 py-2 font-medium">Key</th>
                        <th className="px-3 py-2 font-medium">Port</th>
                        <th className="px-3 py-2 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {visibleLeases.map((lease) => {
                        const rowKey = `release:${lease.service}/${lease.key}`;
                        return (
                          <tr key={`${lease.service}/${lease.key}`} data-slot="ports-lease-row">
                            <td className="px-3 py-2 text-xs font-medium">{lease.service}</td>
                            <td className="text-muted-foreground px-3 py-2 font-mono text-xs">
                              {lease.key}
                            </td>
                            <td className="px-3 py-2 font-mono text-xs tabular-nums">
                              :{lease.port}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy !== null}
                                disabledReason="Wait for the current port action to finish."
                                onClick={() => void handleRelease(lease)}
                              >
                                {busy === rowKey ? (
                                  <LoaderCircle
                                    className="size-3.5 animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                )}
                                Release
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {/* Reserve a port form */}
          <form
            onSubmit={(event) => void handleReserve(event)}
            className="flex flex-wrap items-end gap-2 border-t pt-4"
          >
            <Field label="Service" className="min-w-[160px] flex-1 max-w-xs">
              {(control) => (
                <Input
                  {...control}
                  data-slot="ports-reserve-service"
                  size="sm"
                  placeholder="frontend"
                  value={serviceInput}
                  onChange={(event) => setServiceInput(event.currentTarget.value)}
                />
              )}
            </Field>
            <Field label="Port key" className="w-40">
              {(control) => (
                <Input
                  {...control}
                  data-slot="ports-reserve-key"
                  mono
                  size="sm"
                  placeholder="http"
                  value={keyInput}
                  onChange={(event) => setKeyInput(event.currentTarget.value)}
                />
              )}
            </Field>
            <Button
              type="submit"
              size="sm"
              data-slot="ports-reserve-submit"
              disabled={!serviceInput.trim() || !keyInput.trim() || busy !== null}
              disabledReason={
                busy !== null
                  ? "Wait for the current port action to finish."
                  : "Enter both a service name and a port key."
              }
            >
              {busy === "reserve" ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Plus className="size-3.5" aria-hidden="true" />
              )}
              Reserve port
            </Button>
            {lastReserved && (
              <span
                data-slot="ports-reserved-result"
                className="text-muted-foreground ml-auto font-mono text-xs"
              >
                {lastReserved}
              </span>
            )}
          </form>
        </Card>

        {/* Listening / Used ports scan */}
        <Card data-slot="ports-used" className="space-y-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Radio className="text-muted-foreground size-4" aria-hidden="true" />
              <div>
                <h4 className="text-sm font-semibold">Ports in use</h4>
                <p className="text-muted-foreground text-xs">
                  Listening TCP ports observed on {machine}.
                </p>
              </div>
            </div>

            <div
              className="flex items-center gap-1.5"
              role="group"
              aria-label="Filter listening ports"
            >
              <Button
                type="button"
                size="sm"
                variant={!managedOnly ? "secondary" : "ghost"}
                onClick={() => setManagedOnly(false)}
              >
                All ({annotatedUsed.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={managedOnly ? "secondary" : "ghost"}
                data-slot="ports-managed-toggle"
                onClick={() => setManagedOnly(true)}
              >
                ADI managed ({managedCount})
              </Button>
            </div>
          </div>

          <div className="relative max-w-sm">
            <Search
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
              aria-hidden="true"
            />
            <Input
              data-slot="ports-used-search"
              size="sm"
              aria-label="Search listening ports"
              placeholder="Search by port, process, PID, or owner…"
              className="pl-8"
              value={usedQuery}
              onChange={(event) => setUsedQuery(event.currentTarget.value)}
            />
          </div>

          {usedPortsQuery.isPending ? (
            <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              Scanning listening ports…
            </div>
          ) : usedPortsQuery.isError ? (
            <LoadProblem subject="listening ports" machine={machine} query={usedPortsQuery} />
          ) : visibleUsed.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-4 text-center text-xs">
              {managedOnly
                ? "No ADI-managed ports are listening."
                : "No listening ports match that search."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Port</th>
                    <th className="px-3 py-2 font-medium">Process</th>
                    <th className="px-3 py-2 font-medium">PID</th>
                    <th className="px-3 py-2 font-medium">Owner</th>
                    <th className="px-3 py-2 text-right font-medium">Usage</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {visibleUsed.map((row) => (
                    <tr key={`${row.port}:${row.pid ?? ""}`} data-slot="ports-used-row">
                      <td className="px-3 py-2 font-mono text-xs tabular-nums">:{row.port}</td>
                      <td className="px-3 py-2 text-xs">
                        {row.process ?? <span className="text-muted-foreground">—</span>}
                      </td>
                      <td className="text-muted-foreground px-3 py-2 font-mono text-xs tabular-nums">
                        {row.pid ?? "—"}
                      </td>
                      <td className="px-3 py-2 text-xs">
                        {row.lease ? (
                          <Badge variant="secondary" dot={false} className="font-mono text-[11px]">
                            {row.lease.service}/{row.lease.key}
                          </Badge>
                        ) : row.isAdiManaged ? (
                          <Badge variant="outline" dot={false} className="text-[11px]">
                            ADI
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="text-muted-foreground px-3 py-2 text-right font-mono text-xs tabular-nums">
                        {row.usage
                          ? `${row.usage.cpu_percent.toFixed(1)}% · ${formatMemoryBytes(row.usage.memory_bytes)}`
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </SettingsSection>
  );
}
