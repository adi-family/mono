import { LoaderCircle, RotateCcw } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

import {
  displayName,
  formatTokens,
  isGroupBackend,
  llmBackendHref,
  shortCredential,
  type LlmBackend,
} from "../../../lib/llm-backends";
import { StatusBadge, UsedByMeta } from "../shared";
import type { LlmBackendActions } from "./useLlmBackendActions";

export function LlmBackendStatusBadge({ backend }: { backend: LlmBackend }) {
  if (isGroupBackend(backend)) {
    const count = backend.members?.length ?? 0;
    return (
      <StatusBadge slot="llm-backend-status" status="group" variant="secondary">
        {count} {count === 1 ? "member" : "members"}
      </StatusBadge>
    );
  }
  if (backend.hold) {
    const title =
      backend.hold.reason ||
      (backend.hold.set_by ? `Recorded by ${backend.hold.set_by}` : undefined);
    return (
      <StatusBadge slot="llm-backend-status" status="limited" variant="destructive" title={title}>
        {backend.hold.describe || "Limited"}
        {backend.hold.attempts ? ` · probed ${backend.hold.attempts}×` : ""}
      </StatusBadge>
    );
  }
  return (
    <StatusBadge slot="llm-backend-status" status="available" variant="success">
      Available
    </StatusBadge>
  );
}

export function LlmBackendRow({
  backend,
  actions,
}: {
  backend: LlmBackend;
  actions: LlmBackendActions;
}) {
  const label = displayName(backend);
  const hasSeparateLabel = !!backend.label?.trim();
  const contextText = formatTokens(backend.context_tokens ?? 0);
  const usedBy = backend.used_by ?? [];
  const releasing = actions.busy === `release:${backend.id}`;

  return (
    <li
      data-slot="llm-backend-row"
      data-backend={backend.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Link
            to={llmBackendHref(backend.id)}
            className="focus-visible:ring-ring rounded-sm text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {label}
          </Link>
          {hasSeparateLabel && (
            <Link
              to={llmBackendHref(backend.id)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm font-mono text-xs underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {backend.id}
            </Link>
          )}
          <LlmBackendStatusBadge backend={backend} />
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {backend.runtime && <code className="font-mono">{backend.runtime}</code>}
          {backend.model && <code className="text-foreground font-mono">{backend.model}</code>}
          {contextText && <span className="tabular-nums">{contextText} context</span>}
          {backend.credential && (
            <code className="font-mono" title={backend.credential}>
              {shortCredential(backend.credential)}
            </code>
          )}
          <UsedByMeta usedBy={usedBy} maxVisible={2} />
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2.5 max-sm:w-[calc(100%+0.625rem)]">
        {backend.hold && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="llm-backend-release"
            disabled={actions.busy !== null}
            disabledReason="Wait for the current action to finish."
            onClick={() =>
              void actions
                .releaseHold(backend.id)
                .then((fresh) => fresh && actions.announce(`Released the hold on “${backend.id}”.`))
            }
          >
            {releasing ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcw className="size-3.5" aria-hidden="true" />
            )}
            Release hold
          </Button>
        )}
        <Button asChild variant="ghost" size="sm">
          <Link to={llmBackendHref(backend.id)} aria-label={`Edit ${backend.id}`}>
            Edit
          </Link>
        </Button>
      </div>
    </li>
  );
}
