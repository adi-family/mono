import { ExternalLink, X } from "lucide-react";

import { Badge, Button, Card } from "@design-system/ui";

import { MESH_CLIENT_URL, formatRemaining, type FleetInvite } from "../../../lib/users";
import { CopyButton } from "./CopyButton";

export type MintedInvite = {
  invite: FleetInvite;
  deadlineMs: number;
};

export function MintedInviteCard({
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
