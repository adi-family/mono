import { useState } from "react";
import { LoaderCircle, UserPlus, X } from "lucide-react";

import { Button, Card, Field, Input } from "@design-system/ui";

import type { AclCatalog } from "../../../lib/acl";
import {
  GRANT_PLACEHOLDER,
  emptyInviteDraft,
  petnameError,
  type FleetInvite,
  type InviteDraft,
} from "../../../lib/users";
import { AclEditor } from "./AclEditor";
import type { UserActions } from "./useUserActions";

export function InviteCreator({
  actions,
  aclCatalog,
  onMinted,
  onClose,
}: {
  actions: UserActions;
  aclCatalog?: AclCatalog;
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
        <div className="grid gap-4 sm:grid-cols-3">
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
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((prev) => ({ ...prev, username: value }));
                }}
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
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((prev) => ({ ...prev, petname: value }));
                }}
              />
            )}
          </Field>

          <Field
            label="HTTP Grants (optional)"
            hint="Comma- or space-separated HTTP grants. Defaults to http:app when left blank."
          >
            {(control) => (
              <Input
                {...control}
                data-slot="users-invite-grants"
                mono
                placeholder={GRANT_PLACEHOLDER}
                value={draft.grants}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((prev) => ({ ...prev, grants: value }));
                }}
              />
            )}
          </Field>
        </div>

        <div className="border-t pt-4">
          <AclEditor
            catalog={aclCatalog}
            role={draft.role}
            policy={draft.acl}
            busy={busy}
            compact
            onChange={(nextRole, nextPolicy) =>
              setDraft((prev) => ({ ...prev, role: nextRole, acl: nextPolicy }))
            }
          />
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
