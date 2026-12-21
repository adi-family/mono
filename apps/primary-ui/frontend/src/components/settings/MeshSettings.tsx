import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowRight,
  LoaderCircle,
  Network,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";

import { Badge, Button, Card, Field, Input, SettingsSection, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  addMeshForward,
  allowMeshPeer,
  allowMeshPort,
  denyMeshPeer,
  denyMeshPort,
  loadMesh,
  meshKey,
  meshStatusInfo,
  parsePort,
  removeMeshForward,
  shortPeerId,
  startMesh,
  stopMesh,
  type MeshState,
} from "../../lib/mesh";
import { useSettingsSource } from "../../lib/settings-source";
import { LoadProblem } from "./shared";
import { CopyButton } from "./users/CopyButton";

const description =
  "Peer-to-peer mesh identity, exposed local TCP ports, authorized peers, and local-to-peer port forwards over iroh.";

export function MeshSettings() {
  const [source] = useSettingsSource();
  const queryClient = useQueryClient();

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [allowPortInput, setAllowPortInput] = useState("");
  const [peerInput, setPeerInput] = useState("");
  const [fwdName, setFwdName] = useState("");
  const [fwdListen, setFwdListen] = useState("");
  const [fwdPeer, setFwdPeer] = useState("");
  const [fwdPort, setFwdPort] = useState("");

  const meshQuery = useQuery({
    queryKey: meshKey,
    queryFn: ({ signal }) => loadMesh({ signal }),
  });

  async function mutate(
    key: string,
    fn: () => Promise<MeshState>,
    successMessage?: string,
  ): Promise<boolean> {
    if (busy !== null) return false;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const fresh = await fn();
      await queryClient.cancelQueries({ queryKey: meshKey });
      queryClient.setQueryData(meshKey, fresh);
      if (successMessage) setNotice(successMessage);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The mesh request failed. Try again.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  const mesh = meshQuery.data;
  const status = meshStatusInfo(mesh);
  const statusBadgeVariant =
    status.state === "online" ? "success" : status.state === "down" ? "destructive" : "muted";

  const parsedAllowPort = parsePort(allowPortInput);
  const parsedFwdListen = parsePort(fwdListen);
  const parsedFwdPort = parsePort(fwdPort);
  const canAddForward =
    parsedFwdListen !== null && parsedFwdPort !== null && fwdPeer.trim().length > 0;

  const sortedAllowPorts = [...(mesh?.allow ?? [])].sort((a, b) => a - b);
  const sortedPeers = [...(mesh?.authorized_peers ?? [])].sort((a, b) => a.localeCompare(b));
  const sortedForwards = [...(mesh?.forwards ?? [])].sort((a, b) => a.listen - b.listen);

  async function handleExposePort(event: React.FormEvent) {
    event.preventDefault();
    if (parsedAllowPort === null) {
      setError("Enter a valid port number between 1 and 65535.");
      return;
    }
    const ok = await mutate(
      "allow-port",
      () => allowMeshPort(parsedAllowPort),
      `Exposed local port ${parsedAllowPort} to authorized peers.`,
    );
    if (ok) setAllowPortInput("");
  }

  async function handleAuthorizePeer(event: React.FormEvent) {
    event.preventDefault();
    const peer = peerInput.trim();
    if (!peer) return;
    const ok = await mutate(
      "allow-peer",
      () => allowMeshPeer(peer),
      `Authorized peer ${shortPeerId(peer)}.`,
    );
    if (ok) setPeerInput("");
  }

  async function handleAddForward(event: React.FormEvent) {
    event.preventDefault();
    if (!canAddForward || parsedFwdListen === null || parsedFwdPort === null) {
      setError("Enter a valid local port, peer ID or ticket, and remote port.");
      return;
    }
    const peer = fwdPeer.trim();
    const ok = await mutate(
      "add-forward",
      () =>
        addMeshForward({
          listen: parsedFwdListen,
          peer,
          port: parsedFwdPort,
          name: fwdName.trim() || null,
        }),
      `Added forward 127.0.0.1:${parsedFwdListen} → ${shortPeerId(peer)}:${parsedFwdPort}.`,
    );
    if (ok) {
      setFwdName("");
      setFwdListen("");
      setFwdPeer("");
      setFwdPort("");
    }
  }

  return (
    <SettingsSection
      data-slot="settings-mesh"
      title="Mesh"
      description={description}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Refresh mesh"
          disabled={meshQuery.isFetching || busy !== null}
          disabledReason={
            busy !== null ? "Wait for the current mesh action to finish." : "Already refreshing."
          }
          onClick={() => void meshQuery.refetch()}
        >
          <RefreshCw
            className={cn("size-3.5", meshQuery.isFetching && "animate-spin")}
            aria-hidden="true"
          />
          Refresh
        </Button>
      }
    >
      <div className="space-y-5">
        {source && (
          <div className="bg-muted/40 text-muted-foreground rounded-xl border px-4 py-3 text-xs">
            Mesh configuration always applies to <strong>this machine</strong>, not{" "}
            <span>{sourceName(source)}</span>.
          </div>
        )}

        {error && (
          <div
            role="alert"
            data-slot="mesh-error"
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
            data-slot="mesh-notice"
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

        {meshQuery.isPending ? (
          <div className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Loading mesh state…
          </div>
        ) : meshQuery.isError || !mesh ? (
          <LoadProblem subject="mesh settings" machine="this machine" query={meshQuery} />
        ) : (
          <>
            {/* This machine: status, start/stop, endpoint ID & ticket */}
            <Card data-slot="mesh-identity" className="space-y-4 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Network className="text-muted-foreground size-4" aria-hidden="true" />
                  <h4 className="text-sm font-semibold">This machine</h4>
                  <Badge data-slot="mesh-status" variant={statusBadgeVariant}>
                    {status.label}
                  </Badge>
                </div>

                {mesh.running ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-slot="mesh-stop"
                    disabled={busy !== null}
                    disabledReason="Wait for the current mesh action to finish."
                    onClick={() => void mutate("stop", stopMesh, "Mesh daemon stopped.")}
                  >
                    {busy === "stop" ? (
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Square className="size-3" aria-hidden="true" />
                    )}
                    Stop mesh
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    data-slot="mesh-start"
                    disabled={busy !== null}
                    disabledReason="Wait for the current mesh action to finish."
                    onClick={() => void mutate("start", startMesh, "Mesh daemon started.")}
                  >
                    {busy === "start" ? (
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Play className="size-3.5" aria-hidden="true" />
                    )}
                    Start mesh
                  </Button>
                )}
              </div>

              {!mesh.enabled && !mesh.running && (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  Mesh is off on this machine — it dials out to no peer and nothing here is
                  reachable at <code className="font-mono">*.n.adi</code> until it is turned on.
                  Start it above, or join a fleet.
                </p>
              )}

              <div className="space-y-3 border-t pt-3">
                <div className="space-y-1">
                  <div className="text-xs font-medium">Endpoint ID</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      readOnly
                      mono
                      size="sm"
                      aria-label="Mesh endpoint ID"
                      value={mesh.id}
                      className="flex-1"
                    />
                    <CopyButton value={mesh.id} label="Copy ID" variant="outline" />
                  </div>
                  <p className="text-muted-foreground text-xs">
                    The minimal token a peer can dial; resolved through discovery.
                  </p>
                </div>

                <div className="space-y-1">
                  <div className="text-xs font-medium">Ticket</div>
                  {mesh.ticket ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        readOnly
                        mono
                        size="sm"
                        aria-label="Mesh ticket"
                        value={mesh.ticket}
                        className="flex-1"
                      />
                      <CopyButton value={mesh.ticket} label="Copy ticket" variant="outline" />
                    </div>
                  ) : (
                    <p className="text-muted-foreground rounded-lg border border-dashed px-3 py-2 text-xs">
                      Start the mesh daemon to publish a ticket a peer can dial without discovery.
                    </p>
                  )}
                  <p className="text-muted-foreground text-xs">
                    Includes the endpoint ID, relay, and direct addresses — the reliable token to
                    hand a peer.
                  </p>
                </div>
              </div>
            </Card>

            {/* Exposed local ports */}
            <Card data-slot="mesh-ports" className="space-y-4 p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">Ports exposed to peers</h4>
                  <p className="text-muted-foreground text-xs">
                    Local TCP ports authorized peers are allowed to tunnel to.
                  </p>
                </div>
                <Badge variant="outline" dot={false}>
                  {sortedAllowPorts.length === 0
                    ? "None exposed"
                    : sortedAllowPorts.length === 1
                      ? "1 port"
                      : `${sortedAllowPorts.length} ports`}
                </Badge>
              </div>

              {sortedAllowPorts.length === 0 ? (
                <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-4 text-center text-xs">
                  No ports exposed — add one below to let authorized peers reach it.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                      <tr>
                        <th className="px-3 py-2 font-medium">Port</th>
                        <th className="px-3 py-2 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {sortedAllowPorts.map((port) => {
                        const rowKey = `deny-port:${port}`;
                        return (
                          <tr key={port} data-slot="mesh-allow-row">
                            <td className="px-3 py-2 font-mono text-xs tabular-nums">:{port}</td>
                            <td className="px-3 py-2 text-right">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy !== null}
                                disabledReason="Wait for the current mesh action to finish."
                                onClick={() =>
                                  void mutate(
                                    rowKey,
                                    () => denyMeshPort(port),
                                    `Stopped exposing port ${port}.`,
                                  )
                                }
                              >
                                {busy === rowKey ? (
                                  <LoaderCircle
                                    className="size-3.5 animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                )}
                                Deny
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <form
                onSubmit={(event) => void handleExposePort(event)}
                className="flex flex-wrap items-end gap-2"
              >
                <Field label="Local port" className="w-36">
                  {(control) => (
                    <Input
                      {...control}
                      data-slot="mesh-allow-port-input"
                      mono
                      size="sm"
                      inputMode="numeric"
                      placeholder="3000"
                      value={allowPortInput}
                      onChange={(event) => setAllowPortInput(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <Button
                  type="submit"
                  size="sm"
                  data-slot="mesh-allow-port-submit"
                  disabled={parsedAllowPort === null || busy !== null}
                  disabledReason={
                    busy !== null
                      ? "Wait for the current mesh action to finish."
                      : "Enter a port number between 1 and 65535."
                  }
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  Expose port
                </Button>
              </form>
            </Card>

            {/* Authorized peers */}
            <Card data-slot="mesh-peers" className="space-y-4 p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="text-muted-foreground size-4" aria-hidden="true" />
                  <div>
                    <h4 className="text-sm font-semibold">Authorized peers</h4>
                    <p className="text-muted-foreground text-xs">
                      Default-deny: only peers listed here may reach exposed ports.
                    </p>
                  </div>
                </div>
                <Badge variant="outline" dot={false}>
                  {sortedPeers.length === 0
                    ? "none allowed"
                    : sortedPeers.length === 1
                      ? "1 allowed"
                      : `${sortedPeers.length} allowed`}
                </Badge>
              </div>

              {sortedPeers.length === 0 ? (
                <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-4 text-center text-xs">
                  No peer may use the exposed ports. Add an endpoint ID or ticket below to allow
                  one.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                      <tr>
                        <th className="px-3 py-2 font-medium">Endpoint ID</th>
                        <th className="px-3 py-2 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {sortedPeers.map((peer) => {
                        const rowKey = `deny-peer:${peer}`;
                        return (
                          <tr key={peer} data-slot="mesh-peer-row">
                            <td className="px-3 py-2 font-mono text-xs" title={peer}>
                              {shortPeerId(peer)}
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex items-center justify-end gap-1">
                                <CopyButton value={peer} label="Copy" />
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={busy !== null}
                                  disabledReason="Wait for the current mesh action to finish."
                                  onClick={() =>
                                    void mutate(
                                      rowKey,
                                      () => denyMeshPeer(peer),
                                      `Revoked peer ${shortPeerId(peer)}.`,
                                    )
                                  }
                                >
                                  {busy === rowKey ? (
                                    <LoaderCircle
                                      className="size-3.5 animate-spin"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Trash2 className="size-3.5" aria-hidden="true" />
                                  )}
                                  Revoke
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <form
                onSubmit={(event) => void handleAuthorizePeer(event)}
                className="flex flex-wrap items-end gap-2"
              >
                <Field label="Peer ID or ticket" className="min-w-[220px] flex-1">
                  {(control) => (
                    <Input
                      {...control}
                      data-slot="mesh-peer-input"
                      mono
                      size="sm"
                      placeholder="Endpoint ID or adimesh: ticket"
                      value={peerInput}
                      onChange={(event) => setPeerInput(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <Button
                  type="submit"
                  size="sm"
                  data-slot="mesh-peer-submit"
                  disabled={!peerInput.trim() || busy !== null}
                  disabledReason={
                    busy !== null
                      ? "Wait for the current mesh action to finish."
                      : "Enter a peer endpoint ID or ticket first."
                  }
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  Authorize peer
                </Button>
              </form>
            </Card>

            {/* Local -> Peer forwards */}
            <Card data-slot="mesh-forwards" className="space-y-4 p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">Forwards</h4>
                  <p className="text-muted-foreground text-xs">
                    Bind a local port on this machine to reach a port exposed on a peer.
                  </p>
                </div>
                <Badge variant="outline" dot={false}>
                  {sortedForwards.length} {sortedForwards.length === 1 ? "forward" : "forwards"}
                </Badge>
              </div>

              {sortedForwards.length === 0 ? (
                <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-4 text-center text-xs">
                  No forwards — add one below to reach a peer’s port locally.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                      <tr>
                        <th className="px-3 py-2 font-medium">Name</th>
                        <th className="px-3 py-2 font-medium">Local</th>
                        <th className="px-3 py-2 font-medium">Peer</th>
                        <th className="px-3 py-2 font-medium">Remote</th>
                        <th className="px-3 py-2 text-right font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {sortedForwards.map((fwd) => {
                        const rowKey = `rm-fwd:${fwd.listen}`;
                        return (
                          <tr key={fwd.listen} data-slot="mesh-forward-row">
                            <td className="px-3 py-2 text-xs">
                              {fwd.name || <span className="text-muted-foreground">—</span>}
                            </td>
                            <td className="px-3 py-2 font-mono text-xs tabular-nums">
                              127.0.0.1:{fwd.listen}
                            </td>
                            <td className="px-3 py-2 font-mono text-xs" title={fwd.peer}>
                              <span className="inline-flex items-center gap-1.5">
                                <ArrowRight
                                  className="text-muted-foreground size-3"
                                  aria-hidden="true"
                                />
                                {shortPeerId(fwd.peer)}
                              </span>
                            </td>
                            <td className="px-3 py-2 font-mono text-xs tabular-nums">
                              :{fwd.port}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={busy !== null}
                                disabledReason="Wait for the current mesh action to finish."
                                onClick={() =>
                                  void mutate(
                                    rowKey,
                                    () => removeMeshForward(fwd.listen),
                                    `Removed forward on local port ${fwd.listen}.`,
                                  )
                                }
                              >
                                {busy === rowKey ? (
                                  <LoaderCircle
                                    className="size-3.5 animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                )}
                                Remove
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <form
                onSubmit={(event) => void handleAddForward(event)}
                className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7.5rem_minmax(0,2fr)_7.5rem_auto] sm:items-end"
              >
                <Field label="Name (optional)">
                  {(control) => (
                    <Input
                      {...control}
                      data-slot="mesh-fwd-name"
                      size="sm"
                      placeholder="e.g. db"
                      value={fwdName}
                      onChange={(event) => setFwdName(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <Field label="Local port">
                  {(control) => (
                    <Input
                      {...control}
                      data-slot="mesh-fwd-listen"
                      mono
                      size="sm"
                      inputMode="numeric"
                      placeholder="5000"
                      value={fwdListen}
                      onChange={(event) => setFwdListen(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <Field label="Peer ID or ticket">
                  {(control) => (
                    <Input
                      {...control}
                      data-slot="mesh-fwd-peer"
                      mono
                      size="sm"
                      placeholder="Endpoint ID or adimesh: ticket"
                      value={fwdPeer}
                      onChange={(event) => setFwdPeer(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <Field label="Remote port">
                  {(control) => (
                    <Input
                      {...control}
                      data-slot="mesh-fwd-port"
                      mono
                      size="sm"
                      inputMode="numeric"
                      placeholder="3000"
                      value={fwdPort}
                      onChange={(event) => setFwdPort(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <Button
                  type="submit"
                  size="sm"
                  data-slot="mesh-fwd-submit"
                  disabled={!canAddForward || busy !== null}
                  disabledReason={
                    busy !== null
                      ? "Wait for the current mesh action to finish."
                      : "Enter valid local port, peer, and remote port."
                  }
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  Add forward
                </Button>
              </form>
            </Card>
          </>
        )}
      </div>
    </SettingsSection>
  );
}
