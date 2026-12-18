import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LoaderCircle, RefreshCw, Search, UserPlus, Users, X } from "lucide-react";

import { Button, Input, SettingsSection, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  filterUsers,
  loadUserInvites,
  loadUsers,
  normalizeRole,
  userInvitesKey,
  usersKey,
  type FleetNode,
  type RoleFilter,
} from "../../lib/users";
import { ConfirmDialog } from "./ConfirmDialog";
import { LoadProblem } from "./shared";
import { InviteCreator } from "./users/InviteCreator";
import { MintedInviteCard, type MintedInvite } from "./users/MintedInviteCard";
import { OpenInvitesList } from "./users/OpenInvitesList";
import { PendingNicknameBanner } from "./users/PendingNicknameBanner";
import { UserCard } from "./users/UserCard";
import { useUserActions } from "./users/useUserActions";

const description =
  "Paired users and devices that can reach this machine over the mesh, their roles, access grants, standing instructions, and open invites.";

export function UsersSettings() {
  const [source] = useSettingsSource();
  const machine = source ? sourceName(source) : "this machine";
  const actions = useUserActions(source);

  const [queryText, setQueryText] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [showInviteForm, setShowInviteForm] = useState(false);
  const [minted, setMinted] = useState<MintedInvite | null>(null);
  const [unpairTarget, setUnpairTarget] = useState<FleetNode | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fleetQuery = useQuery({
    queryKey: usersKey(source),
    queryFn: loadUsers(source),
  });

  const invitesQuery = useQuery({
    queryKey: userInvitesKey(source),
    queryFn: loadUserInvites(source),
  });

  // Drop bearer invite when switching machines.
  useEffect(() => {
    setMinted(null);
    setShowInviteForm(false);
    setUnpairTarget(null);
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

  const nodes = fleetQuery.data?.nodes ?? [];
  const openInvites = invitesQuery.data?.invites ?? [];
  const visibleNodes = filterUsers(nodes, queryText, roleFilter);
  const adminCount = nodes.filter((n) => normalizeRole(n.role) === "admin").length;
  const memberCount = nodes.length - adminCount;
  const nowUnix = Math.floor(nowMs / 1000);

  async function confirmUnpair() {
    if (!unpairTarget) return;
    const updated = await actions.unpair(unpairTarget.petname);
    if (updated) setUnpairTarget(null);
  }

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
            disabled={fleetQuery.isFetching || invitesQuery.isFetching}
            disabledReason="Already refreshing users."
            onClick={() => {
              void fleetQuery.refetch();
              void invitesQuery.refetch();
            }}
          >
            <RefreshCw
              className={cn(
                "size-3.5",
                (fleetQuery.isFetching || invitesQuery.isFetching) && "animate-spin",
              )}
              aria-hidden="true"
            />
            Refresh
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
        {actions.error && (
          <div
            role="alert"
            data-slot="users-error"
            className="border-destructive/40 bg-destructive/5 text-destructive flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <span>{actions.error}</span>
            <button
              type="button"
              onClick={actions.clear}
              aria-label="Dismiss error"
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {actions.notice && (
          <div
            role="status"
            data-slot="users-notice"
            className="bg-muted/60 flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <span>{actions.notice}</span>
            <button
              type="button"
              onClick={actions.clear}
              aria-label="Dismiss notice"
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {minted && (
          <MintedInviteCard minted={minted} nowMs={nowMs} onDismiss={() => setMinted(null)} />
        )}

        {showInviteForm && (
          <InviteCreator
            actions={actions}
            onMinted={(invite) =>
              setMinted({
                invite,
                deadlineMs: Date.now() + invite.ttl_secs * 1000,
              })
            }
            onClose={() => setShowInviteForm(false)}
          />
        )}

        {fleetQuery.isPending ? (
          <div className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Loading users on {machine}…
          </div>
        ) : fleetQuery.isError ? (
          <LoadProblem subject="users" machine={machine} query={fleetQuery} />
        ) : (
          <>
            <PendingNicknameBanner nodes={nodes} actions={actions} />

            {nodes.length === 0 ? (
              <div
                data-slot="users-empty"
                className="rounded-xl border border-dashed px-6 py-10 text-center"
              >
                <Users className="text-muted-foreground mx-auto size-8" aria-hidden="true" />
                <h3 className="mt-3 text-sm font-semibold">No paired users yet</h3>
                <p className="text-muted-foreground mx-auto mt-1 max-w-md text-sm">
                  Invite a user or device to pair with {machine} over the mesh and control their
                  role and grants here.
                </p>
                {!showInviteForm && (
                  <Button type="button" className="mt-4" onClick={() => setShowInviteForm(true)}>
                    <UserPlus className="size-4" aria-hidden="true" />
                    Invite user
                  </Button>
                )}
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
                    {visibleNodes.map((node) => (
                      <UserCard
                        key={node.petname}
                        node={node}
                        actions={actions}
                        nowUnix={nowUnix}
                        onRequestUnpair={setUnpairTarget}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            <OpenInvitesList invites={openInvites} nowUnix={nowUnix} actions={actions} />
          </>
        )}
      </div>

      {unpairTarget && (
        <ConfirmDialog
          title={`Unpair ${unpairTarget.petname}?`}
          confirmLabel="Unpair"
          busy={actions.busy === `unpair:${unpairTarget.petname}`}
          error={actions.error}
          onConfirm={() => void confirmUnpair()}
          onClose={() => setUnpairTarget(null)}
        >
          <p>
            <span className="text-foreground font-mono font-medium">{unpairTarget.petname}</span>{" "}
            will immediately lose access to {machine} and any active leases for its user will be
            revoked. You can re-pair it later with a fresh invite.
          </p>
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}
