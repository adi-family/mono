import { Copy, Eye, EyeOff, LoaderCircle } from "lucide-react";

import { Badge, Button } from "@design-system/ui";

import { IS_PRIMARY_APP } from "../../../lib/app-api";
import {
  expiryText,
  projectName,
  providerLabel,
  secretId,
  type Secret,
} from "../../../lib/secrets";
import type { SettingsProject } from "../../../lib/settings-api";
import type { SecretActions } from "./useSecretActions";

export function ScopeBadge({ secret, projects }: { secret: Secret; projects: SettingsProject[] }) {
  return (
    <Badge
      data-slot="secret-scope"
      variant={secret.project ? "outline" : "secondary"}
      title={secret.project ? `Project ${secret.project}` : "Available to every run"}
    >
      {secret.project ? projectName(secret.project, projects) : "Global"}
    </Badge>
  );
}

export function OAuthBadge({ secret }: { secret: Secret }) {
  if (!secret.oauth) return null;
  const expiry = expiryText(secret.oauth.expires_at);
  return (
    <Badge
      data-slot="secret-oauth"
      variant={expiry === "expired" ? "warning" : "muted"}
      dot={expiry === "expired"}
      title="Obtained through an OAuth sign-in"
    >
      {providerLabel(secret.oauth.provider)}
      {expiry ? ` · ${expiry}` : ""}
    </Badge>
  );
}

export function RevealedValue({ value }: { value: string }) {
  return (
    <pre
      data-slot="secret-value"
      tabIndex={0}
      aria-label="Revealed value"
      className="bg-muted/50 focus-visible:ring-ring mt-2.5 max-h-60 overflow-auto rounded-md border p-2.5 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap outline-none focus-visible:ring-2"
    >
      {value || " "}
    </pre>
  );
}

/** Reveal or hide, and copy. Only in the ADI app itself: the showcase relay never carries a value out. */
export function ValueActions({ secret, actions }: { secret: Secret; actions: SecretActions }) {
  const id = secretId(secret);
  const shown = id in actions.revealed;
  const working = actions.busy === `reveal:${id}`;
  if (!IS_PRIMARY_APP) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        data-slot="secret-reveal"
        aria-pressed={shown}
        aria-label={`${shown ? "Hide" : "Reveal"} ${secret.name}`}
        onClick={() => {
          if (shown) actions.hide(id);
          else void actions.reveal(secret);
        }}
      >
        {working ? (
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
        ) : shown ? (
          <EyeOff className="size-3.5" aria-hidden="true" />
        ) : (
          <Eye className="size-3.5" aria-hidden="true" />
        )}
        {shown ? "Hide" : "Reveal"}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        data-slot="secret-copy"
        aria-label={`Copy ${secret.name}`}
        onClick={() =>
          void actions.copy(secret).then((copied) => {
            if (copied === null) return;
            if (copied) actions.announce(`Copied ${secret.name} to the clipboard.`);
            else
              actions.fail(
                `Couldn’t reach the clipboard. Reveal ${secret.name} and copy it by hand.`,
              );
          })
        }
      >
        <Copy className="size-3.5" aria-hidden="true" />
        Copy
      </Button>
    </>
  );
}
