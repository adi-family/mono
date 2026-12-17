import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Select,
  SettingsSection,
  Textarea,
  cn,
} from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { copyText } from "../../lib/copy-text";
import { useSettingsSource } from "../../lib/settings-source";
import {
  GRANT_PLACEHOLDER,
  MESH_CLIENT_URL,
  buildInviteRequest,
  emptyInviteDraft,
  filterUsers,
  formatRelativeTime,
  formatRemaining,
  loadUserInvites,
  loadUsers,
  normalizeRole,
  petnameError,
  settingsRequest,
  shortKey,
  userInvitesKey,
  usersKey,
  type FleetInvite,
  type FleetInvites,
  type FleetNode,
  type FleetPendingInvite,
  type FleetRole,
  type FleetState,
  type InviteDraft,
  type RoleFilter,
} from "../../lib/users";
import { ConfirmDialog } from "./ConfirmDialog";

const description =
  "Paired users and devices that can reach this machine over the mesh, their roles, access grants, standing instructions, and open invites.";

const roleOptions = [
  { value: "member", label: "Member (restricted)" },
  { value: "admin", label: "Admin (full access)" },
] as const;

type MintedInvite = {
  invite: FleetInvite;
  deadlineMs: number;
};

function fullDate(unixSeconds: number) {
  return new Date(unixSeconds * 1000).toLocaleString();
}

function useUserActions(source?: string) {
  const cache = useQueryClient();
  const fleetKey = usersKey(source);
  const invitesKey = userInvitesKey(source);
  const pending = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function writeFleet(
    label: string,
    path: string,
    body: unknown,
    message?: string,
  ): Promise<FleetState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const state = await settingsRequest<FleetState>(source, path, body);
      await cache.cancelQueries({ queryKey: fleetKey });
      cache.setQueryData(fleetKey, state);
      if (message) setNotice(message);
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function mintInvite(draft: InviteDraft): Promise<FleetInvite | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy("invite");
    setError(null);
    setNotice(null);
    try {
      const invite = await settingsRequest<FleetInvite>(
        source,
        "/fleet/invite",
        buildInviteRequest(draft),
      );
      await cache.invalidateQueries({ queryKey: invitesKey });
      return invite;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not mint an invite.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function cancelInvite(nonce: string): Promise<FleetInvites | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(`cancel:${nonce}`);
    setError(null);
    setNotice(null);
    try {
      const invites = await settingsRequest<FleetInvites>(source, "/fleet/invites/cancel", {
        nonce,
      });
      await cache.cancelQueries({ queryKey: invitesKey });
      cache.setQueryData(invitesKey, invites);
      setNotice("Invite cancelled.");
      return invites;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cancel the invite.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return {
    busy,
    error,
    notice,
    clear: () => {
      setError(null);
      setNotice(null);
    },
    mintInvite,
    cancelInvite,
    addGrant: (petname: string, grant: string) =>
      writeFleet(
        `grant:${petname}`,
        "/fleet/grants/add",
        { petname, grant },
        `Granted ${grant} to ${petname}.`,
      ),
    removeGrant: (petname: string, grant: string) =>
      writeFleet(
        `revoke:${petname}:${grant}`,
        "/fleet/grants/remove",
        { petname, grant },
        `Revoked ${grant} from ${petname}.`,
      ),
    saveInstructions: (petname: string, instructions: string) =>
      writeFleet(
        `instructions:${petname}`,
        "/fleet/instructions",
        { petname, instructions },
        instructions.trim()
          ? `Saved standing instructions for ${petname}.`
          : `Cleared standing instructions for ${petname}.`,
      ),
    rename: (petname: string, to: string) =>
      writeFleet(
        `rename:${petname}`,
        "/fleet/rename",
        { petname, to },
        `Renamed ${petname} to ${to}.`,
      ),
    unpair: (petname: string) =>
      writeFleet(`unpair:${petname}`, "/fleet/unpair", { petname }, `Unpaired ${petname}.`),
    acceptNickname: (petname: string) =>
      writeFleet(
        `nick-accept:${petname}`,
        "/fleet/nickname/accept",
        { petname },
        `Accepted nickname update for ${petname}.`,
      ),
    dismissNickname: (petname: string) =>
      writeFleet(
        `nick-dismiss:${petname}`,
        "/fleet/nickname/dismiss",
        { petname },
        `Dismissed nickname update for ${petname}.`,
      ),
  };
}
type UserActions = ReturnType<typeof useUserActions>;

function CopyButton({
  value,
  label = "Copy",
  copiedLabel = "Copied",
  variant = "ghost",
  size = "sm",
}: {
  value: string;
  label?: string;
  copiedLabel?: string;
  variant?: "ghost" | "outline";
  size?: "sm" | "default";
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      onClick={() => {
        void copyText(value).then(() => setCopied(true));
      }}
    >
      {copied ? (
        <Check className="size-3.5" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      {copied ? copiedLabel : label}
    </Button>
  );
}

function LoadProblem({ machine, query }: { machine: string; query: UseQueryResult<FleetState> }) {
  return (
    <div role="alert" className="rounded-xl border p-6">
      <p>Couldn’t load the users on {machine}.</p>
      <p className="text-muted-foreground mt-1 text-sm">
        {query.error instanceof Error ? query.error.message : "The request failed."}
      </p>
      <Button variant="outline" className="mt-4" onClick={() => void query.refetch()}>
        Try again
      </Button>
    </div>
  );
}

function MintedInviteCard({
  minted,
  nowMs,
  onDismiss,
}: {
  minted: MintedInvite;
  nowMs: number;
  onDismiss: () => void;
}) {
  const remainingSecs = Math.max(0, Math.ceil((minted.deadlineMs - nowMs) / 1000));
  const nowUnix = Math.floor(nowMs / 1000);
  const cliCommand = `adi-mono mesh join ${minted.invite.token}`;
  const qrSrc = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(minted.invite.svg)}`;

  return (
    <Card data-slot="users-minted-invite" className="border-primary/30 bg-primary/[0.02] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">Single-use invite ready</h3>
            <Badge variant="warning">
              Expires in {formatRemaining(nowUnix + remainingSecs, nowUnix)}
            </Badge>
          </div>
          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
            Anyone holding this token can pair before it expires. It is shown once and clears
            automatically when it expires or when you leave this page.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          aria-label="Dismiss invite"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      <div className="mt-4 flex flex-col gap-5 sm:flex-row sm:items-start">
        <div className="shrink-0 self-start overflow-hidden rounded-lg border bg-white p-2">
          <img src={qrSrc} alt="Pairing QR code" className="size-40 block" />
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-xs font-medium">Invite token</span>
              <CopyButton value={minted.invite.token} label="Copy token" variant="outline" />
            </div>
            <code
              data-slot="users-minted-token"
              className="bg-muted block break-all rounded-md border px-2.5 py-2 font-mono text-xs"
            >
              {minted.invite.token}
            </code>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-xs font-medium">CLI command</span>
              <CopyButton value={cliCommand} label="Copy command" variant="outline" />
            </div>
            <code className="bg-muted block break-all rounded-md border px-2.5 py-2 font-mono text-xs">
              {cliCommand}
            </code>
          </div>

          <p className="text-muted-foreground text-xs leading-relaxed">
            Scanning from a phone or browser? Open{" "}
            <a
              href={MESH_CLIENT_URL}
              target="_blank"
              rel="noreferrer"
              className="text-foreground inline-flex items-center gap-1 underline underline-offset-4"
            >
              {MESH_CLIENT_URL}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>{" "}
            first, then scan this QR code or paste the token.
          </p>
        </div>
      </div>
    </Card>
  );
}

function InviteCreator({
  actions,
  onMinted,
  onClose,
}: {
  actions: UserActions;
  onMinted: (invite: FleetInvite) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<InviteDraft>(emptyInviteDraft);
  const nameProblem = petnameError(draft.petname);
  const busy = actions.busy === "invite";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (nameProblem) return;
    const invite = await actions.mintInvite(draft);
    if (invite) {
      onMinted(invite);
      setDraft(emptyInviteDraft);
      onClose();
    }
  }

  return (
    <Card data-slot="users-invite-form" className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">Invite a user or device</h3>
          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
            Mint a single-use pairing code valid for 10 minutes. Role and labels apply when a new
            device pairs for the first time.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          aria-label="Close invite form"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Role"
            hint="Members can chat and use granted endpoints; admins can also manage system, secrets, and users."
          >
            {(control) => (
              <Select
                {...control}
                data-slot="users-invite-role"
                options={roleOptions}
                value={draft.role}
                onValueChange={(value) =>
                  setDraft((prev) => ({ ...prev, role: value === "admin" ? "admin" : "member" }))
                }
              />
            )}
          </Field>

          <Field
            label="Username (optional)"
            hint="Basic-auth username for this user's credential. Leave blank for the default."
          >
            {(control) => (
              <Input
                {...control}
                data-slot="users-invite-username"
                mono
                placeholder="alice"
                value={draft.username}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, username: event.currentTarget.value }))
                }
              />
            )}
          </Field>

          <Field
            label="Petname (optional)"
            hint="Pin the local node name instead of letting the joining device suggest one."
            error={nameProblem ?? undefined}
          >
            {(control) => (
              <Input
                {...control}
                data-slot="users-invite-petname"
                mono
                placeholder="alice-laptop"
                value={draft.petname}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, petname: event.currentTarget.value }))
                }
              />
            )}
          </Field>

          <Field
            label="Grants (optional)"
            hint="Comma- or space-separated HTTP grants. Defaults to http:app when left blank."
          >
            {(control) => (
              <Input
                {...control}
                data-slot="users-invite-grants"
                mono
                placeholder={GRANT_PLACEHOLDER}
                value={draft.grants}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, grants: event.currentTarget.value }))
                }
              />
            )}
          </Field>
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={busy}
            disabledReason="Wait for the invite request to finish."
          >
            Cancel
          </Button>
          <Button
            type="submit"
            data-slot="users-invite-submit"
            disabled={busy || Boolean(nameProblem)}
            disabledReason={nameProblem ?? "Creating invite…"}
          >
            {busy ? (
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <UserPlus className="size-4" aria-hidden="true" />
            )}
            {busy ? "Creating…" : "Create invite"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PendingNicknameBanner({ nodes, actions }: { nodes: FleetNode[]; actions: UserActions }) {
  const pending = nodes.filter((node) => node.pending_nickname);
  if (pending.length === 0) return null;

  return (
    <Card
      data-slot="users-pending-nicknames"
      className="border-amber-500/40 bg-amber-500/[0.04] p-4"
    >
      <h3 className="text-sm font-semibold">Pending nickname changes</h3>
      <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
        These paired devices announced a different nickname. Accept to update the displayed nickname
        or dismiss to keep the current one.
      </p>
      <ul className="mt-3 divide-y rounded-lg border bg-background">
        {pending.map((node) => {
          const busy =
            actions.busy === `nick-accept:${node.petname}` ||
            actions.busy === `nick-dismiss:${node.petname}`;
          return (
            <li
              key={node.petname}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
            >
              <div className="min-w-0">
                <span className="font-mono font-medium">{node.petname}</span>
                <span className="text-muted-foreground mx-1.5">·</span>
                <span className="text-muted-foreground">
                  {node.nickname || "unnamed"} →{" "}
                  <strong className="text-foreground font-medium">{node.pending_nickname}</strong>
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  disabledReason="Updating nickname…"
                  onClick={() => void actions.dismissNickname(node.petname)}
                >
                  Dismiss
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  disabledReason="Updating nickname…"
                  onClick={() => void actions.acceptNickname(node.petname)}
                >
                  Accept
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function UserCard({
  node,
  actions,
  nowUnix,
  onRequestUnpair,
}: {
  node: FleetNode;
  actions: UserActions;
  nowUnix: number;
  onRequestUnpair: (node: FleetNode) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [grantInput, setGrantInput] = useState("");
  const [instructions, setInstructions] = useState(node.agent_instructions ?? "");
  const [renameTo, setRenameTo] = useState(node.petname);

  useEffect(() => {
    setInstructions(node.agent_instructions ?? "");
  }, [node.agent_instructions, node.petname]);

  useEffect(() => {
    setRenameTo(node.petname);
  }, [node.petname]);

  const role: FleetRole = normalizeRole(node.role);
  const labels = Object.entries(node.labels ?? {});
  const renameProblem = renameTo.trim() !== node.petname ? petnameError(renameTo) : null;
  const instructionsDirty = instructions !== (node.agent_instructions ?? "");
  const canRename =
    renameTo.trim().length > 0 && renameTo.trim() !== node.petname && !renameProblem;

  async function submitGrant(event: React.FormEvent) {
    event.preventDefault();
    const grant = grantInput.trim();
    if (!grant) return;
    const updated = await actions.addGrant(node.petname, grant);
    if (updated) setGrantInput("");
  }

  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    if (!canRename) return;
    await actions.rename(node.petname, renameTo.trim());
  }

  return (
    <Card data-slot="user-row" data-user={node.petname} className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span data-slot="user-petname" className="font-mono text-sm font-semibold">
              {node.petname}
            </span>
            {node.nickname && node.nickname !== node.petname && (
              <span className="text-muted-foreground text-xs">{node.nickname}</span>
            )}
            <Badge
              data-slot="user-role"
              variant={role === "admin" ? "default" : "secondary"}
              dot={false}
            >
              {role === "admin" && <Shield className="size-3" aria-hidden="true" />}
              {role}
            </Badge>
            <Badge
              data-slot="user-activity"
              variant={node.active ? "success" : "muted"}
              title={node.last_seen ? `Last seen ${fullDate(node.last_seen)}` : "Never seen"}
            >
              {node.active ? "Active" : `Seen ${formatRelativeTime(node.last_seen, nowUnix)}`}
            </Badge>
            {!node.has_password && (
              <Badge variant="warning" title="No Basic-auth password is set for this node">
                No password
              </Badge>
            )}
          </div>

          <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="inline-flex items-center gap-1 font-mono" title={node.key}>
              <KeyRound className="size-3" aria-hidden="true" />
              {shortKey(node.key)}
            </span>
            <span title={fullDate(node.paired_at)}>
              Paired {formatRelativeTime(node.paired_at, nowUnix)}
            </span>
            {node.agent_instructions && (
              <span className="text-foreground/80">Has standing instructions</span>
            )}
          </div>

          {labels.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {labels.map(([k, v]) => (
                <Badge key={k} variant="outline" dot={false} className="font-mono text-[11px]">
                  {k}={v}
                </Badge>
              ))}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <CopyButton value={node.key} label="Copy key" />
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="user-manage-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            Manage
            {expanded ? (
              <ChevronUp className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>

      {/* Grants bar */}
      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-3">
        <span className="text-muted-foreground mr-1 text-xs font-medium">Grants:</span>
        {node.grants.length > 0 ? (
          node.grants.map((grant) => {
            const revoking = actions.busy === `revoke:${node.petname}:${grant}`;
            return (
              <span
                key={grant}
                data-slot="user-grant"
                className="bg-muted inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs"
              >
                {grant}
                <button
                  type="button"
                  disabled={revoking}
                  aria-label={`Revoke ${grant} from ${node.petname}`}
                  onClick={() => void actions.removeGrant(node.petname, grant)}
                  className="text-muted-foreground hover:text-destructive rounded p-0.5 transition-colors disabled:opacity-50"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            );
          })
        ) : (
          <span className="text-muted-foreground text-xs italic">none (all access denied)</span>
        )}
      </div>

      {expanded && (
        <div data-slot="user-details" className="mt-4 space-y-5 border-t pt-4">
          {/* Add grant */}
          <form onSubmit={(event) => void submitGrant(event)} className="space-y-1.5">
            <label htmlFor={`grant-${node.petname}`} className="text-xs font-medium">
              Add grant
            </label>
            <div className="flex flex-wrap gap-2">
              <Input
                id={`grant-${node.petname}`}
                data-slot="user-grant-input"
                mono
                size="sm"
                className="max-w-xs"
                placeholder={GRANT_PLACEHOLDER}
                value={grantInput}
                onChange={(event) => setGrantInput(event.currentTarget.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                data-slot="user-grant-add"
                disabled={!grantInput.trim() || actions.busy === `grant:${node.petname}`}
                disabledReason={
                  actions.busy === `grant:${node.petname}`
                    ? "Adding grant…"
                    : "Enter a grant such as http:app first."
                }
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Add grant
              </Button>
            </div>
          </form>

          {/* Standing agent instructions */}
          <div className="space-y-2">
            <Field
              label="Standing agent instructions"
              hint="Spliced into the system prompt of new agent conversations opened by this user. Existing conversations are unaffected."
            >
              {(control) => (
                <Textarea
                  {...control}
                  data-slot="user-instructions-input"
                  rows={3}
                  placeholder="Optional instructions for conversations started by this user…"
                  value={instructions}
                  onChange={(event) => setInstructions(event.currentTarget.value)}
                />
              )}
            </Field>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                data-slot="user-instructions-save"
                disabled={!instructionsDirty || actions.busy === `instructions:${node.petname}`}
                disabledReason={
                  actions.busy === `instructions:${node.petname}`
                    ? "Saving instructions…"
                    : "Edit the instructions before saving."
                }
                onClick={() => void actions.saveInstructions(node.petname, instructions)}
              >
                {actions.busy === `instructions:${node.petname}` ? "Saving…" : "Save instructions"}
              </Button>
              {instructionsDirty && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setInstructions(node.agent_instructions ?? "")}
                >
                  Reset
                </Button>
              )}
            </div>
          </div>

          {/* Local rename & Unpair */}
          <div className="flex flex-wrap items-end justify-between gap-4 border-t pt-4">
            <form
              onSubmit={(event) => void submitRename(event)}
              className="flex flex-wrap items-end gap-2"
            >
              <Field label="Local petname" error={renameProblem ?? undefined} className="w-52">
                {(control) => (
                  <Input
                    {...control}
                    data-slot="user-rename-input"
                    mono
                    size="sm"
                    value={renameTo}
                    onChange={(event) => setRenameTo(event.currentTarget.value)}
                  />
                )}
              </Field>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                data-slot="user-rename-submit"
                disabled={!canRename || actions.busy === `rename:${node.petname}`}
                disabledReason={
                  renameProblem ??
                  (actions.busy === `rename:${node.petname}`
                    ? "Renaming…"
                    : "Enter a different petname to rename.")
                }
              >
                Rename
              </Button>
            </form>

            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-slot="user-unpair"
              disabled={actions.busy === `unpair:${node.petname}`}
              disabledReason="Unpairing…"
              onClick={() => onRequestUnpair(node)}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              Unpair
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

function OpenInvitesList({
  invites,
  nowUnix,
  actions,
}: {
  invites: FleetPendingInvite[];
  nowUnix: number;
  actions: UserActions;
}) {
  if (invites.length === 0) return null;

  return (
    <div data-slot="users-open-invites" className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Open invites ({invites.length})</h3>
      </div>
      <div className="space-y-2">
        {invites.map((invite) => {
          const cancelling = actions.busy === `cancel:${invite.nonce}`;
          const target = invite.petname || invite.username || "Any device";
          const role = invite.role ? normalizeRole(invite.role) : "admin";
          return (
            <Card
              key={invite.nonce}
              data-slot="users-open-invite-row"
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-medium">{target}</span>
                  {invite.petname && invite.username && (
                    <span className="text-muted-foreground font-mono text-xs">
                      user: {invite.username}
                    </span>
                  )}
                  <Badge variant={role === "admin" ? "default" : "secondary"} dot={false}>
                    {role}
                  </Badge>
                  <Badge variant="warning">
                    Expires in {formatRemaining(invite.expires, nowUnix)}
                  </Badge>
                </div>
                {invite.grants && invite.grants.length > 0 && (
                  <div className="text-muted-foreground font-mono text-xs">
                    Grants: {invite.grants.join(", ")}
                  </div>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-slot="users-invite-cancel"
                disabled={cancelling}
                disabledReason="Cancelling invite…"
                onClick={() => void actions.cancelInvite(invite.nonce)}
              >
                {cancelling ? "Cancelling…" : "Cancel invite"}
              </Button>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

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
          <LoadProblem machine={machine} query={fleetQuery} />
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
