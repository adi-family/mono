import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

import {
  displayName,
  embeddingBackendHref,
  type EmbeddingBackend,
} from "../../../lib/embedding-backends";
import { StatusBadge, UsedByMeta } from "../shared";

export function EmbeddingBackendStatusBadge({ backend }: { backend: EmbeddingBackend }) {
  if (backend.available) {
    return (
      <StatusBadge slot="embedding-backend-status" status="available" variant="success">
        Available
      </StatusBadge>
    );
  }
  return (
    <StatusBadge
      slot="embedding-backend-status"
      status="unavailable"
      variant="destructive"
      title="Rebuild this binary with the `candle` feature to build this runtime."
    >
      Unavailable in this binary
    </StatusBadge>
  );
}

export function EmbeddingBackendRow({ backend }: { backend: EmbeddingBackend }) {
  const label = displayName(backend);
  const hasSeparateLabel = !!backend.label?.trim();
  const usedBy = backend.used_by ?? [];
  const fallbacks = backend.fallbacks ?? [];

  return (
    <li
      data-slot="embedding-backend-row"
      data-backend={backend.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Link
            to={embeddingBackendHref(backend.id)}
            className="focus-visible:ring-ring rounded-sm text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {label}
          </Link>
          {hasSeparateLabel && (
            <Link
              to={embeddingBackendHref(backend.id)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm font-mono text-xs underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {backend.id}
            </Link>
          )}
          <EmbeddingBackendStatusBadge backend={backend} />
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <code className="font-mono">{backend.runtime}</code>
          {backend.model && <code className="text-foreground font-mono">{backend.model}</code>}
          {backend.dimensions > 0 && (
            <span className="font-mono tabular-nums">{backend.dimensions}d</span>
          )}
          {backend.base_url && (
            <code className="font-mono" title={backend.base_url}>
              {backend.base_url}
            </code>
          )}
          {fallbacks.length > 0 && (
            <span>
              Fallbacks: <code className="font-mono">{fallbacks.join(" → ")}</code>
            </span>
          )}
          <UsedByMeta usedBy={usedBy} />
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2.5 max-sm:w-[calc(100%+0.625rem)]">
        <Button asChild variant="ghost" size="sm">
          <Link to={embeddingBackendHref(backend.id)} aria-label={`Edit ${backend.id}`}>
            Edit
          </Link>
        </Button>
      </div>
    </li>
  );
}
