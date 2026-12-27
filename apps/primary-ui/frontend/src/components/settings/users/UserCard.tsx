import { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  KeyRound,
  Link2,
  Plus,
  Shield,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";

import { Badge, Button, Card, Field, Input, Textarea } from "@design-system/ui";

import { normalizePolicy, type AclCatalog } from "../../../lib/acl";
import {
  GRANT_PLACEHOLDER,
  formatRelativeTime,
  normalizeRole,
  petnameError,
  shortKey,
  type FleetNode,
  type FleetRole,
} from "../../../lib/users";
import { AclEditorWithSave } from "./AclEditor";
import { CopyButton } from "./CopyButton";
import { fullDate, type UserActions } from "./useUserActions";

export function UserCard({
  node,
  aclCatalog,
  actions,
  nowUnix,
  siblingStatus,
  onRequestUnpair,
}: {
  node: FleetNode;
  aclCatalog?: AclCatalog;
  actions: UserActions;
  nowUnix: number;
  siblingStatus?: "confirmed" | "incoming" | "outgoing" | "none";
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
  const acl = normalizePolicy(node.acl);
  const aclKey = `${node.petname}:${role}:${acl.preset ?? ""}:${acl.allow.join(",")}:${acl.deny.join(",")}`;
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
            {acl.preset && acl.preset !== role && (
              <Badge data-slot="user-preset" variant="outline" dot={false}>
                preset: {acl.preset}
              </Badge>
            )}
            {(acl.allow.length > 0 || acl.deny.length > 0) && (
              <Badge
                data-slot="user-acl-summary"
                variant="outline"
                dot={false}
                className="font-mono text-[11px]"
              >
                {acl.allow.length > 0 ? `+${acl.allow.length}` : ""}
                {acl.allow.length > 0 && acl.deny.length > 0 ? " / " : ""}
                {acl.deny.length > 0 ? `-${acl.deny.length}` : ""} rules
              </Badge>
            )}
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
            {siblingStatus === "confirmed" && (
              <Badge
                data-slot="user-sibling-badge"
                variant="success"
                dot={false}
                title="Confirmed sibling account — chats and activity are shared"
              >
                Sibling (me)
              </Badge>
            )}
            {siblingStatus === "incoming" && (
              <Badge variant="warning" dot={false}>
                Wants sibling link
              </Badge>
            )}
            {siblingStatus === "outgoing" && (
              <Badge variant="outline" dot={false}>
                Sibling pending
              </Badge>
            )}
            {siblingStatus !== "confirmed" && (node.siblings?.length ?? 0) > 0 && (
              <Badge variant="outline" dot={false} className="font-mono text-[11px]">
                siblings: {node.siblings!.join(", ")}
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
          {siblingStatus === "incoming" && (
            <Button
              type="button"
              size="sm"
              disabled={actions.busy !== null}
              disabledReason="Wait for the current fleet action to finish."
              onClick={() => void actions.confirmSibling(node.petname)}
            >
              <Check className="size-3.5" aria-hidden="true" />
              Confirm sibling
            </Button>
          )}
          {siblingStatus === "none" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={actions.busy !== null}
              disabledReason="Wait for the current fleet action to finish."
              title="Request to link this machine as your sibling account"
              onClick={() => void actions.requestSibling(node.petname)}
            >
              <Link2 className="size-3.5" aria-hidden="true" />
              Link as me
            </Button>
          )}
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
          {/* Comprehensive ACL editor */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <ShieldCheck className="text-muted-foreground size-3.5" aria-hidden="true" />
              <span>Access Control (ACL)</span>
            </div>
            <AclEditorWithSave
              key={aclKey}
              catalog={aclCatalog}
              savedRole={role}
              savedPolicy={acl}
              busy={actions.busy === `acl:${node.petname}`}
              onSave={async (nextRole, nextPolicy) => {
                await actions.saveAcl(node.petname, nextPolicy, nextRole);
              }}
            />
          </div>

          {/* Add grant */}
          <form onSubmit={(event) => void submitGrant(event)} className="space-y-1.5 border-t pt-4">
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
