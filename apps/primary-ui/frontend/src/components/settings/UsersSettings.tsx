import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ExternalLink,
  KeyRound,
  Link2,
  LoaderCircle,
  Lock,
  Radio,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Unlock,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import { Badge, Button, Card, Field, Input, SettingsSection, Switch, cn } from "@design-system/ui";

import { aclCatalogKey, loadAclCatalog } from "../../lib/acl";
import { NotificationPopover } from "../NotificationPopover";
import { PageLoader } from "../PageLoader";
import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  filterUsers,
  fleetDashboardsKey,
  fleetReachKey,
  indexReachByNode,
  loadFleetDashboards,
  loadFleetReach,
  loadSiblings,
  loadUserInvites,
  loadUsers,
  nodeAppHost,
  nodeAppUrl,
  normalizeRole,
  reachDisplay,
  siblingsKey,
  userInvitesKey,
  usersKey,
  type FleetJoined,
  type FleetNode,
  type RoleFilter,
} from "../../lib/users";
import { ConfirmDialog } from "./ConfirmDialog";
import { LoadProblem } from "./shared";
import { CopyButton } from "./users/CopyButton";
import { InviteCreator } from "./users/InviteCreator";
import { MintedInviteCard, type MintedInvite } from "./users/MintedInviteCard";
import { OpenInvitesList } from "./users/OpenInvitesList";
import { PendingNicknameBanner } from "./users/PendingNicknameBanner";
import { SiblingsPanel } from "./users/SiblingsPanel";
import { UserCard } from "./users/UserCard";
import { useUserActions } from "./users/useUserActions";

const description =
  "Paired users and devices that can reach this machine over the mesh, their roles, access grants, standing instructions, remote sources, and open invites.";

type ConfirmTarget =
  | { kind: "unpair"; node: FleetNode }
  | { kind: "drop-source"; petname: string; hasGrants: boolean }
  | { kind: "drop-viewer"; petname: string; isSource: boolean };

export function UsersSettings() {
  const [source] = useSettingsSource();
  const machine = source ? sourceName(source) : "this machine";
  const actions = useUserActions(source);

  const [queryText, setQueryText] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [showJoinForm, setShowJoinForm] = useState(false);
  const [joinToken, setJoinToken] = useState("");
  const [joinGrantBack, setJoinGrantBack] = useState(true);
  const [joinedResult, setJoinedResult] = useState<FleetJoined | null>(null);
  const [minted, setMinted] = useState<MintedInvite | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [unlockOpenNode, setUnlockOpenNode] = useState<string | null>(null);
  const [unlockUsername, setUnlockUsername] = useState("");
  const [unlockPassword, setUnlockPassword] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fleetQuery = useQuery({
    queryKey: usersKey(source),
    queryFn: loadUsers(source),
  });

  const invitesQuery = useQuery({
    queryKey: userInvitesKey(source),
    queryFn: loadUserInvites(source),
  });

  const aclCatalogQuery = useQuery({
    queryKey: aclCatalogKey(source),
    queryFn: loadAclCatalog(source),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const siblingsQuery = useQuery({
    queryKey: siblingsKey(source),
    queryFn: loadSiblings(source),
    retry: false,
  });

  const nodes = fleetQuery.data?.nodes ?? [];

  const reachQuery = useQuery({
    queryKey: fleetReachKey(source),
    queryFn: loadFleetReach(source),
    enabled: false,
    retry: false,
  });

  const dashboardsQuery = useQuery({
    queryKey: fleetDashboardsKey(source),
    queryFn: loadFleetDashboards(source),
    enabled: nodes.length > 0,
    retry: false,
  });

  // Drop bearer invites, one-time credentials, and unlock state when switching machines.
  useEffect(() => {
    setMinted(null);
    setShowInviteForm(false);
    setShowJoinForm(false);
    setJoinToken("");
    setJoinGrantBack(true);
    setJoinedResult(null);
    setConfirmTarget(null);
    setUnlockOpenNode(null);
    setUnlockUsername("");
    setUnlockPassword("");
    actions.clear();
  }, [source]);

  // 1-second tick while a minted invite or open invite is visible so countdowns stay accurate.
  const hasLiveCountdown = Boolean(minted) || (invitesQuery.data?.invites.length ?? 0) > 0;
  useEffect(() => {
    if (!hasLiveCountdown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasLiveCountdown]);

  // Automatically clear expired minted invite token from memory.
  useEffect(() => {
    if (minted && nowMs >= minted.deadlineMs) {
      setMinted(null);
    }
  }, [minted, nowMs]);

  const openInvites = invitesQuery.data?.invites ?? [];
  const visibleNodes = filterUsers(nodes, queryText, roleFilter);
  const adminCount = nodes.filter((n) => normalizeRole(n.role) === "admin").length;
  const memberCount = nodes.length - adminCount;
  const nowUnix = Math.floor(nowMs / 1000);

  const reachByNode = useMemo(() => indexReachByNode(reachQuery.data), [reachQuery.data]);
  const nodeByPetname = useMemo(() => {
    const map = new Map<string, FleetNode>();
    for (const n of nodes) map.set(n.petname, n);
    return map;
  }, [nodes]);
  const remoteSources = dashboardsQuery.data?.nodes ?? [];

  async function handleJoinSubmit(event: React.FormEvent) {
    event.preventDefault();
    const token = joinToken.trim();
    if (!token) return;
    setJoinedResult(null);
    const result = await actions.joinFleet(token, joinGrantBack);
    if (result) {
      setJoinToken("");
      setJoinedResult(result);
    }
  }

  async function handleUnlockSubmit(event: React.FormEvent, nodeName: string) {
    event.preventDefault();
    if (!unlockPassword) return;
    const updated = await actions.unlockNode(nodeName, unlockPassword, unlockUsername);
    if (updated) {
      setUnlockOpenNode(null);
      setUnlockUsername("");
      setUnlockPassword("");
    }
  }

  async function runConfirmedAction() {
    if (!confirmTarget) return;
    let updated: unknown = null;
    if (confirmTarget.kind === "unpair") {
      updated = await actions.unpair(confirmTarget.node.petname);
    } else if (confirmTarget.kind === "drop-source") {
      updated = await actions.dropSource(confirmTarget.petname);
    } else if (confirmTarget.kind === "drop-viewer") {
      updated = await actions.dropViewer(confirmTarget.petname);
    }
    if (updated) setConfirmTarget(null);
  }

  const refreshing = fleetQuery.isFetching || invitesQuery.isFetching || dashboardsQuery.isFetching;

  return (
    <SettingsSection
      data-slot="settings-users"
      title="Users"
      description={description}
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Refresh users"
            disabled={refreshing}
            disabledReason="Already refreshing users."
            onClick={() => {
              void fleetQuery.refetch();
              void invitesQuery.refetch();
              if (nodes.length > 0) void dashboardsQuery.refetch();
            }}
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "animate-spin")}
              aria-hidden="true"
            />
            Refresh
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="users-reach-button"
            disabled={nodes.length === 0 || actions.busy !== null}
            disabledReason={
              nodes.length === 0
                ? "Pair a node first before checking reachability."
                : "Wait for the current fleet action to finish."
            }
            onClick={() => void actions.checkReach()}
          >
            {actions.busy === "reach" ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Radio className="size-3.5" aria-hidden="true" />
            )}
            {actions.busy === "reach" ? "Checking…" : "Check reachability"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="users-join-button"
            onClick={() => setShowJoinForm((prev) => !prev)}
          >
            <Link2 className="size-3.5" aria-hidden="true" />
            Join node
          </Button>
          <Button
            type="button"
            size="sm"
            data-slot="users-invite-button"
            onClick={() => setShowInviteForm((prev) => !prev)}
          >
            <UserPlus className="size-3.5" aria-hidden="true" />
            Invite user
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <NotificationPopover
          notice={actions.notice}
          error={actions.error}
          noticeSlot="users-notice"
          errorSlot="users-error"
          onDismissNotice={actions.clear}
          onDismissError={actions.clear}
        />

        {minted && (
          <MintedInviteCard minted={minted} nowMs={nowMs} onDismiss={() => setMinted(null)} />
        )}

        {showInviteForm && (
          <InviteCreator
            actions={actions}
            aclCatalog={aclCatalogQuery.data}
            onMinted={(invite) =>
              setMinted({
                invite,
                deadlineMs: Date.now() + invite.ttl_secs * 1000,
              })
            }
            onClose={() => setShowInviteForm(false)}
          />
        )}

        {/* Join a remote node */}
        {showJoinForm && (
          <Card data-slot="users-join-panel" className="space-y-4 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h4 className="text-sm font-semibold">Join a remote node</h4>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Spend an invite token minted on another machine (same as{" "}
                  <code className="font-mono">adi-mono mesh join</code>). This machine dials out, so
                  nothing needs to be open here.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close join form"
                onClick={() => setShowJoinForm(false)}
                className="text-muted-foreground hover:text-foreground shrink-0"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={(event) => void handleJoinSubmit(event)} className="space-y-3">
              <Field label="Invite token">
                {(control) => (
                  <Input
                    {...control}
                    data-slot="users-join-token"
                    mono
                    size="sm"
                    placeholder="adi-invite:…"
                    value={joinToken}
                    onChange={(event) => setJoinToken(event.currentTarget.value)}
                  />
                )}
              </Field>

              <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium">
                    Grant the viewer back what it granted us
                  </div>
                  <p className="text-muted-foreground text-xs">
                    Mutual pairing by default (grants <code className="font-mono">http:app</code>{" "}
                    back). Turn off for a one-way join where the far side reaches nothing here.
                  </p>
                </div>
                <Switch
                  aria-label="Grant the viewer back what it granted us"
                  data-slot="users-join-grant-back"
                  checked={joinGrantBack}
                  disabled={actions.busy === "join"}
                  onCheckedChange={setJoinGrantBack}
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowJoinForm(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  data-slot="users-join-submit"
                  disabled={!joinToken.trim() || actions.busy !== null}
                  disabledReason={
                    actions.busy === "join"
                      ? "Dialling the remote machine…"
                      : actions.busy !== null
                        ? "Wait for the current fleet action to finish."
                        : "Paste an adi-invite: token first."
                  }
                >
                  {actions.busy === "join" ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Link2 className="size-3.5" aria-hidden="true" />
                  )}
                  {actions.busy === "join" ? "Dialling…" : "Join fleet"}
                </Button>
              </div>
            </form>
          </Card>
        )}

        {/* One-time credential shown after spending an invite */}
        {joinedResult && (
          <Card
            data-slot="users-joined-card"
            className="border-primary/40 bg-primary/5 space-y-3 p-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <KeyRound className="size-4" aria-hidden="true" />
                  <span>Paired with {joinedResult.viewer}</span>
                </div>
                <p className="text-muted-foreground text-xs">
                  The far side filed this machine as{" "}
                  <code className="bg-muted rounded px-1 py-0.5 font-mono">
                    {joinedResult.petname}
                  </code>
                  .
                </p>
              </div>
              <button
                type="button"
                aria-label="Dismiss pairing credential"
                onClick={() => setJoinedResult(null)}
                className="text-muted-foreground hover:text-foreground shrink-0"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-medium">
                Password for <code className="font-mono">{joinedResult.username}</code> at{" "}
                <code className="font-mono">{nodeAppHost(joinedResult.viewer)}</code>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  readOnly
                  mono
                  size="sm"
                  aria-label="One-time node password"
                  value={joinedResult.password}
                  className="flex-1"
                />
                <CopyButton value={joinedResult.password} label="Copy password" variant="outline" />
              </div>
              <p className="text-muted-foreground text-xs">
                Copy it now: it is stored nowhere on either machine — only a salted verifier is
                kept. Lose it and you re-pair, which mints a new one.
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs">
              <span className="text-muted-foreground">Control panel:</span>
              <a
                href={nodeAppUrl(joinedResult.viewer)}
                target="_blank"
                rel="noreferrer"
                className="text-primary inline-flex items-center gap-1 font-mono hover:underline"
              >
                {nodeAppUrl(joinedResult.viewer)}
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </div>
          </Card>
        )}

        {fleetQuery.isPending ? (
          <PageLoader variant="compact" label={`Loading users on ${machine}…`} />
        ) : fleetQuery.isError ? (
          <LoadProblem subject="users" machine={machine} query={fleetQuery} />
        ) : (
          <>
            <PendingNicknameBanner nodes={nodes} actions={actions} />

            {/* Reachability summary bar when a reach check has completed */}
            {reachQuery.data && reachQuery.data.nodes.length > 0 && (
              <div
                data-slot="users-reach-summary"
                className="bg-muted/30 flex flex-wrap items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs"
              >
                <span className="text-muted-foreground font-medium">Reachability:</span>
                {reachQuery.data.nodes.map((entry) => {
                  const info = reachDisplay(entry.reach);
                  return (
                    <Badge
                      key={entry.node}
                      variant={info.variant}
                      className="font-mono text-[11px]"
                    >
                      {entry.node}: {info.label}
                    </Badge>
                  );
                })}
              </div>
            )}

            {siblingsQuery.data && <SiblingsPanel state={siblingsQuery.data} actions={actions} />}

            {nodes.length === 0 ? (
              <div
                data-slot="users-empty"
                className="rounded-xl border border-dashed px-6 py-10 text-center"
              >
                <Users className="text-muted-foreground mx-auto size-8" aria-hidden="true" />
                <h3 className="mt-3 text-sm font-semibold">No paired users yet</h3>
                <p className="text-muted-foreground mx-auto mt-1 max-w-md text-sm">
                  Invite a user or device to pair with {machine} over the mesh, or join another node
                  with an invite token.
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  {!showInviteForm && (
                    <Button type="button" onClick={() => setShowInviteForm(true)}>
                      <UserPlus className="size-4" aria-hidden="true" />
                      Invite user
                    </Button>
                  )}
                  {!showJoinForm && (
                    <Button type="button" variant="outline" onClick={() => setShowJoinForm(true)}>
                      <Link2 className="size-4" aria-hidden="true" />
                      Join node
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="relative min-w-[200px] flex-1 max-w-sm">
                    <Search
                      className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                      aria-hidden="true"
                    />
                    <Input
                      data-slot="users-search"
                      aria-label="Filter users"
                      placeholder="Filter by name, key, grant, or label…"
                      className="pl-8"
                      value={queryText}
                      onChange={(event) => setQueryText(event.currentTarget.value)}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: "all", label: `All (${nodes.length})` },
                        { id: "admin", label: `Admins (${adminCount})` },
                        { id: "member", label: `Members (${memberCount})` },
                      ] as const
                    ).map((tab) => (
                      <Button
                        key={tab.id}
                        type="button"
                        size="sm"
                        variant={roleFilter === tab.id ? "secondary" : "ghost"}
                        onClick={() => setRoleFilter(tab.id)}
                      >
                        {tab.label}
                      </Button>
                    ))}
                  </div>
                </div>

                {visibleNodes.length === 0 ? (
                  <div className="text-muted-foreground rounded-xl border border-dashed p-6 text-center text-sm">
                    No users match that filter.
                  </div>
                ) : (
                  <div data-slot="users-list" className="space-y-3">
                    {visibleNodes.map((node) => {
                      const sib = siblingsQuery.data;
                      const siblingStatus:
                        "confirmed" | "incoming" | "outgoing" | "none" | undefined =
                        !sib || node.petname === sib.self_id
                          ? undefined
                          : sib.siblings.includes(node.petname)
                            ? "confirmed"
                            : sib.incoming.some((r) => r.from === node.petname)
                              ? "incoming"
                              : sib.outgoing.some((r) => r.to === node.petname)
                                ? "outgoing"
                                : "none";
                      return (
                        <UserCard
                          key={node.petname}
                          node={node}
                          aclCatalog={aclCatalogQuery.data}
                          actions={actions}
                          nowUnix={nowUnix}
                          siblingStatus={siblingStatus}
                          onRequestUnpair={(target) =>
                            setConfirmTarget({ kind: "unpair", node: target })
                          }
                        />
                      );
                    })}
                  </div>
                )}

                {/* Remote node dashboards & sources panel */}
                <Card data-slot="users-remote-sources" className="space-y-4 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Server className="text-muted-foreground size-4" aria-hidden="true" />
                      <div>
                        <h4 className="text-sm font-semibold">Remote sources & dashboards</h4>
                        <p className="text-muted-foreground text-xs">
                          Unlock paired nodes to browse their dashboards, request service grants, or
                          drop one direction of a pairing.
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={dashboardsQuery.isFetching || actions.busy !== null}
                      disabledReason={
                        actions.busy !== null
                          ? "Wait for the current fleet action to finish."
                          : "Already refreshing remote dashboards."
                      }
                      onClick={() => void dashboardsQuery.refetch()}
                    >
                      <RefreshCw
                        className={cn("size-3.5", dashboardsQuery.isFetching && "animate-spin")}
                        aria-hidden="true"
                      />
                      Refresh sources
                    </Button>
                  </div>

                  {dashboardsQuery.isPending ? (
                    <div className="text-muted-foreground flex items-center gap-2 py-4 text-xs">
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                      Checking paired remote sources…
                    </div>
                  ) : dashboardsQuery.isError ? (
                    <LoadProblem
                      subject="remote node dashboards"
                      machine={machine}
                      query={dashboardsQuery}
                    />
                  ) : remoteSources.length === 0 ? (
                    <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-4 text-center text-xs">
                      No remote sources available.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      {remoteSources.map((remote) => {
                        const fleetNode = nodeByPetname.get(remote.node);
                        const isSource = fleetNode ? fleetNode.source !== false : true;
                        const isViewer = fleetNode ? fleetNode.grants.length > 0 : false;
                        const reach = reachByNode[remote.node];
                        const reachInfo = reach ? reachDisplay(reach) : null;
                        const isUnlockOpen = unlockOpenNode === remote.node;
                        const panelHref = nodeAppUrl(remote.node);

                        return (
                          <div
                            key={remote.node}
                            data-slot="users-remote-source-row"
                            data-node={remote.node}
                            className="space-y-3 rounded-lg border p-3.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <a
                                  href={panelHref}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 font-mono text-sm font-semibold hover:underline"
                                  title={`Open ${nodeAppHost(remote.node)}`}
                                >
                                  {remote.node}
                                  <ExternalLink className="size-3" aria-hidden="true" />
                                </a>
                                <Badge variant={remote.locked ? "warning" : "success"}>
                                  {remote.locked ? "Locked" : "Unlocked"}
                                </Badge>
                                {reachInfo && (
                                  <Badge variant={reachInfo.variant}>{reachInfo.label}</Badge>
                                )}
                                {remote.me && (
                                  <span className="text-muted-foreground text-xs">
                                    as <code className="font-mono">{remote.me}</code>
                                  </span>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                {remote.locked ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    data-slot="users-source-unlock-toggle"
                                    disabled={actions.busy !== null}
                                    disabledReason="Wait for the current fleet action to finish."
                                    onClick={() => {
                                      if (isUnlockOpen) {
                                        setUnlockOpenNode(null);
                                        setUnlockPassword("");
                                        setUnlockUsername("");
                                      } else {
                                        setUnlockOpenNode(remote.node);
                                        setUnlockPassword("");
                                        setUnlockUsername("");
                                      }
                                    }}
                                  >
                                    <Unlock className="size-3.5" aria-hidden="true" />
                                    {isUnlockOpen ? "Close" : "Unlock"}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    data-slot="users-source-forget"
                                    title="Forget this node's saved password locally"
                                    disabled={actions.busy !== null}
                                    disabledReason="Wait for the current fleet action to finish."
                                    onClick={() => void actions.forgetNode(remote.node)}
                                  >
                                    {actions.busy === `forget:${remote.node}` ? (
                                      <LoaderCircle
                                        className="size-3.5 animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Lock className="size-3.5" aria-hidden="true" />
                                    )}
                                    Forget password
                                  </Button>
                                )}

                                {isSource && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    data-slot="users-source-drop"
                                    disabled={actions.busy !== null}
                                    disabledReason="Wait for the current fleet action to finish."
                                    onClick={() =>
                                      setConfirmTarget({
                                        kind: "drop-source",
                                        petname: remote.node,
                                        hasGrants: isViewer,
                                      })
                                    }
                                  >
                                    Drop source
                                  </Button>
                                )}

                                {isViewer && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    data-slot="users-viewer-drop"
                                    disabled={actions.busy !== null}
                                    disabledReason="Wait for the current fleet action to finish."
                                    onClick={() =>
                                      setConfirmTarget({
                                        kind: "drop-viewer",
                                        petname: remote.node,
                                        isSource,
                                      })
                                    }
                                  >
                                    <UserMinus className="size-3.5" aria-hidden="true" />
                                    Drop viewer
                                  </Button>
                                )}
                              </div>
                            </div>

                            {remote.error && (
                              <p
                                role="alert"
                                className="text-destructive bg-destructive/5 rounded-md px-3 py-2 text-xs"
                              >
                                {remote.error}
                              </p>
                            )}

                            {remote.locked && isUnlockOpen && (
                              <form
                                onSubmit={(event) => void handleUnlockSubmit(event, remote.node)}
                                className="bg-muted/30 space-y-3 rounded-lg border p-3"
                              >
                                <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] sm:items-end">
                                  <Field label="Username (optional)">
                                    {(control) => (
                                      <Input
                                        {...control}
                                        size="sm"
                                        mono
                                        placeholder="adi (default)"
                                        value={unlockUsername}
                                        onChange={(event) =>
                                          setUnlockUsername(event.currentTarget.value)
                                        }
                                      />
                                    )}
                                  </Field>
                                  <Field label="Node password">
                                    {(control) => (
                                      <Input
                                        {...control}
                                        data-slot="users-unlock-password"
                                        type="password"
                                        autoComplete="new-password"
                                        size="sm"
                                        placeholder="Printed once when paired"
                                        value={unlockPassword}
                                        onChange={(event) =>
                                          setUnlockPassword(event.currentTarget.value)
                                        }
                                      />
                                    )}
                                  </Field>
                                  <Button
                                    type="submit"
                                    size="sm"
                                    data-slot="users-unlock-submit"
                                    disabled={!unlockPassword || actions.busy !== null}
                                    disabledReason={
                                      actions.busy === `unlock:${remote.node}`
                                        ? "Verifying password…"
                                        : !unlockPassword
                                          ? "Enter the node password first."
                                          : "Wait for the current fleet action to finish."
                                    }
                                  >
                                    {actions.busy === `unlock:${remote.node}` && (
                                      <LoaderCircle
                                        className="size-3.5 animate-spin"
                                        aria-hidden="true"
                                      />
                                    )}
                                    Unlock
                                  </Button>
                                </div>
                                <p className="text-muted-foreground text-xs">
                                  Verified against {remote.node} and stored encrypted locally so
                                  this machine can list its dashboards.
                                </p>
                              </form>
                            )}

                            {!remote.locked && !remote.error && (
                              <>
                                {remote.dashboards.length === 0 ? (
                                  <p className="text-muted-foreground text-xs">
                                    No live dashboards reported by {remote.node}.
                                  </p>
                                ) : (
                                  <div className="divide-y rounded-md border">
                                    {remote.dashboards.map((dash) => {
                                      const allowKey = `allow:${remote.node}:${dash.service ?? ""}`;
                                      return (
                                        <div
                                          key={dash.id}
                                          data-slot="users-remote-dashboard-row"
                                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                                        >
                                          <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                              <span className="font-medium">{dash.name}</span>
                                              <Badge
                                                variant={dash.running ? "success" : "muted"}
                                                className="text-[10px]"
                                              >
                                                {dash.running ? "Running" : "Idle"}
                                              </Badge>
                                              {dash.service && (
                                                <span className="text-muted-foreground font-mono text-[11px]">
                                                  http:{dash.service}
                                                </span>
                                              )}
                                            </div>
                                            {dash.description && (
                                              <p className="text-muted-foreground mt-0.5 truncate text-[11px]">
                                                {dash.description}
                                              </p>
                                            )}
                                          </div>

                                          <div className="flex shrink-0 items-center gap-1.5">
                                            {dash.allowed && dash.url ? (
                                              <Button asChild variant="outline" size="sm">
                                                <a href={dash.url} target="_blank" rel="noreferrer">
                                                  Open
                                                  <ExternalLink
                                                    className="size-3"
                                                    aria-hidden="true"
                                                  />
                                                </a>
                                              </Button>
                                            ) : !dash.allowed && dash.service ? (
                                              <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                data-slot="users-allow-service"
                                                disabled={actions.busy !== null}
                                                disabledReason="Wait for the current fleet action to finish."
                                                onClick={() =>
                                                  void actions.allowNodeService(
                                                    remote.node,
                                                    dash.service!,
                                                  )
                                                }
                                              >
                                                {actions.busy === allowKey ? (
                                                  <LoaderCircle
                                                    className="size-3.5 animate-spin"
                                                    aria-hidden="true"
                                                  />
                                                ) : (
                                                  <ShieldCheck
                                                    className="size-3.5"
                                                    aria-hidden="true"
                                                  />
                                                )}
                                                Allow service
                                              </Button>
                                            ) : (
                                              <span className="text-muted-foreground text-[11px]">
                                                No mesh route
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>
              </div>
            )}

            <OpenInvitesList invites={openInvites} nowUnix={nowUnix} actions={actions} />
          </>
        )}
      </div>

      {confirmTarget && (
        <ConfirmDialog
          title={
            confirmTarget.kind === "unpair"
              ? `Unpair ${confirmTarget.node.petname}?`
              : confirmTarget.kind === "drop-source"
                ? `Drop ${confirmTarget.petname} as a source?`
                : `Drop viewer access for ${confirmTarget.petname}?`
          }
          confirmLabel={
            confirmTarget.kind === "unpair"
              ? "Unpair"
              : confirmTarget.kind === "drop-source"
                ? "Drop source"
                : "Drop viewer"
          }
          busy={
            confirmTarget.kind === "unpair"
              ? actions.busy === `unpair:${confirmTarget.node.petname}`
              : confirmTarget.kind === "drop-source"
                ? actions.busy === `drop-source:${confirmTarget.petname}`
                : actions.busy === `drop-viewer:${confirmTarget.petname}`
          }
          error={actions.error}
          onConfirm={() => void runConfirmedAction()}
          onClose={() => setConfirmTarget(null)}
        >
          {confirmTarget.kind === "unpair" ? (
            <p>
              <span className="text-foreground font-mono font-medium">
                {confirmTarget.node.petname}
              </span>{" "}
              will immediately lose access to {machine} and any active leases for its user will be
              revoked. You can re-pair it later with a fresh invite.
            </p>
          ) : confirmTarget.kind === "drop-source" ? (
            <p>
              This machine will stop reading{" "}
              <span className="text-foreground font-mono font-medium">{confirmTarget.petname}</span>{" "}
              and forget its saved password.
              {confirmTarget.hasGrants
                ? " Its inbound grants to this machine will remain intact."
                : " Because it holds no grants here, it will also be unpaired."}
            </p>
          ) : (
            <p>
              All grants for{" "}
              <span className="text-foreground font-mono font-medium">{confirmTarget.petname}</span>{" "}
              on {machine} will be revoked immediately.
              {confirmTarget.isSource
                ? " This machine will still keep it paired as an outbound source."
                : " Because this machine does not read it as a source, it will also be unpaired."}
            </p>
          )}
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}
