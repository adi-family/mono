import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ArrowLeft, Copy, LoaderCircle, Trash2 } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { Badge, Button, SettingsSection } from "@design-system/ui";

import {
  displayName,
  embeddingBackendHref,
  newEmbeddingBackendHref,
  type EmbeddingBackendsState,
  type SaveEmbeddingBackend,
} from "../../../lib/embedding-backends";
import { ConfirmDialog } from "../ConfirmDialog";
import { EmbeddingBackendEditor } from "../EmbeddingBackendEditor";
import { Fact, LoadProblem, Messages } from "../shared";
import { EmbeddingBackendStatusBadge } from "./EmbeddingBackendRow";
import type { EmbeddingBackendActions } from "./useEmbeddingBackendActions";

export function EmbeddingBackendDetail({
  source,
  machine,
  query,
  id,
  creating,
  cloneId,
  actions,
}: {
  source?: string;
  machine: string;
  query: UseQueryResult<EmbeddingBackendsState>;
  id: string | null;
  creating: boolean;
  cloneId: string | null;
  actions: EmbeddingBackendActions;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const backends = query.data?.backends ?? [];
  const backend = !creating && id !== null ? backends.find((item) => item.id === id) : undefined;
  const cloneFrom = creating && cloneId ? backends.find((item) => item.id === cloneId) : undefined;

  const back = (
    <Link
      to={embeddingBackendHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All embedding backends
    </Link>
  );
  const waiting = {
    disabled: actions.busy !== null,
    disabledReason: "Wait for the current action to finish.",
  };

  if (query.isPending) {
    return (
      <>
        {back}
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          embedding backends…
        </p>
      </>
    );
  }
  if (!query.data) {
    return (
      <>
        {back}
        <LoadProblem subject="embedding backends" machine={machine} query={query} />
      </>
    );
  }
  if (!creating && id !== null && !backend) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="embedding-backend-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">No embedding backend named “{id}”</h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It is not defined on {machine}. It may have been deleted.
          </p>
        </div>
      </>
    );
  }

  const usedBy = backend?.used_by ?? [];

  async function handleSave(
    body: SaveEmbeddingBackend,
    inlineSecret?: { name: string; value: string },
  ) {
    const saved = await actions.save(body, inlineSecret);
    if (!saved) return false;
    const message = backend ? `Saved “${body.id}”.` : `Created “${body.id}”.`;
    actions.announce(message, !backend);
    if (!backend) {
      navigate(embeddingBackendHref(body.id), { replace: true });
    }
    return true;
  }

  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-embedding-backend"
        data-backend={backend?.id}
        title={
          backend ? (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="break-all">{displayName(backend)}</span>
              {backend.label?.trim() && (
                <code className="text-muted-foreground font-mono text-sm font-normal">
                  {backend.id}
                </code>
              )}
              <EmbeddingBackendStatusBadge backend={backend} />
            </span>
          ) : cloneFrom ? (
            `Duplicate ${cloneFrom.id}`
          ) : (
            "New embedding backend"
          )
        }
        description={
          backend
            ? undefined
            : "Pick a runtime, configure its model and vector dimensions, and test it live."
        }
        actions={
          backend && (
            <>
              <Button asChild variant="outline" data-slot="embedding-backend-duplicate">
                <Link to={newEmbeddingBackendHref({ clone: backend.id })}>
                  <Copy className="size-3.5" aria-hidden="true" />
                  Duplicate
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                data-slot="embedding-backend-delete"
                aria-label={`Delete ${backend.id}`}
                {...waiting}
                onClick={() => {
                  actions.clear();
                  setConfirmDelete(true);
                }}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Delete…
              </Button>
            </>
          )
        }
      >
        <Messages actions={actions} quiet={confirmDelete} slotPrefix="embedding-backend" />

        {backend && (
          <dl
            data-slot="embedding-backend-facts"
            className="mb-8 grid gap-x-6 gap-y-4 rounded-lg border p-4 sm:grid-cols-3"
          >
            <Fact label="Runtime">
              <code className="font-mono text-xs">{backend.runtime}</code>
            </Fact>
            <Fact label="Model & width">
              <code className="font-mono text-xs break-all">
                {backend.model || "—"}
                {backend.dimensions > 0 ? ` (${backend.dimensions}d)` : ""}
              </code>
            </Fact>
            <Fact label="Assigned consumers">
              {usedBy.length > 0 ? (
                <span className="flex flex-wrap gap-1 pt-0.5">
                  {usedBy.map((consumer) => (
                    <Badge key={consumer} variant="secondary">
                      {consumer}
                    </Badge>
                  ))}
                </span>
              ) : (
                <span className="text-muted-foreground">None</span>
              )}
            </Fact>
          </dl>
        )}

        <EmbeddingBackendEditor
          key={backend ? `edit:${backend.id}` : cloneFrom ? `clone:${cloneFrom.id}` : "new"}
          source={source}
          backends={backends}
          backend={backend}
          cloneFrom={cloneFrom}
          busy={actions.busy?.startsWith("save:") ?? false}
          testing={actions.testing}
          error={confirmDelete ? null : actions.saveError}
          testResult={actions.testResult}
          onSave={handleSave}
          onTest={actions.test}
          onClearTest={actions.clearTest}
        />
      </SettingsSection>

      {confirmDelete && backend && (
        <ConfirmDialog
          title={`Delete ${backend.id}`}
          confirmLabel="Delete backend"
          busy={actions.busy !== null}
          error={actions.error}
          onClose={() => {
            actions.clear();
            setConfirmDelete(false);
          }}
          onConfirm={async () => {
            if (!(await actions.remove(backend.id))) return;
            actions.announce(`Deleted “${backend.id}”.`, true);
            navigate(embeddingBackendHref(), { replace: true });
          }}
        >
          <p>
            Delete the embedding backend <code className="font-mono">{backend.id}</code> from{" "}
            {machine}? This cannot be undone.
          </p>
          {usedBy.length > 0 && (
            <p className="text-foreground mt-3">
              Still assigned to <strong>{usedBy.join(", ")}</strong>. The server refuses deleting it
              until those consumers point at another backend or are unassigned.
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}
