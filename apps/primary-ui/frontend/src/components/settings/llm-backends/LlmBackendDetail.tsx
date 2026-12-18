import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ArrowLeft, Copy, LoaderCircle, RotateCcw, Trash2 } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { Badge, Button, SettingsSection } from "@design-system/ui";

import {
  displayName,
  isGroupBackend,
  llmBackendHref,
  newLlmBackendHref,
  type AgentFormSpec,
  type LlmBackendsState,
  type SaveLlmBackend,
} from "../../../lib/llm-backends";
import { ConfirmDialog } from "../ConfirmDialog";
import { LlmBackendEditor, LlmGroupEditor } from "../LlmBackendEditor";
import { Fact, LoadProblem, Messages } from "../shared";
import { LlmBackendStatusBadge } from "./LlmBackendRow";
import type { LlmBackendActions } from "./useLlmBackendActions";

export function LlmBackendDetail({
  source,
  machine,
  query,
  spec,
  id,
  creating,
  initialKind,
  cloneId,
  actions,
}: {
  source?: string;
  machine: string;
  query: UseQueryResult<LlmBackendsState>;
  spec?: AgentFormSpec | null;
  id: string | null;
  creating: boolean;
  initialKind: "single" | "group";
  cloneId: string | null;
  actions: LlmBackendActions;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const backends = query.data?.backends ?? [];
  const backend = !creating && id !== null ? backends.find((item) => item.id === id) : undefined;
  const cloneFrom = creating && cloneId ? backends.find((item) => item.id === cloneId) : undefined;
  const isGroup = backend
    ? isGroupBackend(backend)
    : cloneFrom
      ? isGroupBackend(cloneFrom)
      : initialKind === "group";

  const back = (
    <Link
      to={llmBackendHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All LLM backends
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
          LLM backends…
        </p>
      </>
    );
  }
  if (!query.data) {
    return (
      <>
        {back}
        <LoadProblem subject="LLM backends" machine={machine} query={query} />
      </>
    );
  }
  if (!creating && id !== null && !backend) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="llm-backend-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">No LLM backend named “{id}”</h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It is not defined on {machine}. It may have been deleted or renamed.
          </p>
        </div>
      </>
    );
  }

  const usedBy = backend?.used_by ?? [];
  const memberOf = backend?.member_of ?? [];

  async function handleSave(body: SaveLlmBackend, inlineSecret?: { name: string; value: string }) {
    const saved = await actions.save(body, inlineSecret);
    if (!saved) return false;
    const renamed = backend && backend.id !== body.id;
    const message = renamed
      ? `Renamed “${backend.id}” to “${body.id}” and updated references.`
      : backend
        ? `Saved “${body.id}”.`
        : `Created “${body.id}”.`;
    actions.announce(message, !backend || !!renamed);
    if (!backend || renamed) {
      navigate(llmBackendHref(body.id), { replace: true });
    }
    return true;
  }

  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-llm-backend"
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
              <LlmBackendStatusBadge backend={backend} />
            </span>
          ) : cloneFrom ? (
            `Duplicate ${cloneFrom.id}`
          ) : isGroup ? (
            "New fallback group"
          ) : (
            "New LLM backend"
          )
        }
        description={
          backend
            ? undefined
            : isGroup
              ? "Combine existing backends into an ordered failover list that agents can reuse."
              : "Choose a provider or CLI to get started quickly, then test the connection live."
        }
        actions={
          backend && (
            <>
              {backend.hold && (
                <Button
                  type="button"
                  variant="outline"
                  data-slot="llm-backend-release"
                  {...waiting}
                  onClick={() =>
                    void actions
                      .releaseHold(backend.id)
                      .then(
                        (fresh) =>
                          fresh && actions.announce(`Released the hold on “${backend.id}”.`),
                      )
                  }
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Release hold
                </Button>
              )}
              <Button asChild variant="outline" data-slot="llm-backend-duplicate">
                <Link to={newLlmBackendHref({ clone: backend.id })}>
                  <Copy className="size-3.5" aria-hidden="true" />
                  Duplicate
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                data-slot="llm-backend-delete"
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
        <Messages actions={actions} quiet={confirmDelete} slotPrefix="llm-backend" />

        {backend?.hold && (
          <div
            data-slot="llm-backend-hold-detail"
            className="bg-muted/40 mb-6 flex flex-wrap items-start justify-between gap-3 rounded-lg border p-4 text-sm"
          >
            <div className="min-w-0 space-y-1">
              <p className="font-medium">
                Held ({backend.hold.class}) — {backend.hold.describe}
              </p>
              {backend.hold.reason && (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {backend.hold.reason}
                </p>
              )}
              <p className="text-muted-foreground text-xs">
                {backend.hold.set_by
                  ? `Recorded by ${backend.hold.set_by}`
                  : "Recorded automatically"}
                {backend.hold.attempts ? ` · probed ${backend.hold.attempts}×` : ""}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              {...waiting}
              onClick={() =>
                void actions
                  .releaseHold(backend.id)
                  .then(
                    (fresh) => fresh && actions.announce(`Released the hold on “${backend.id}”.`),
                  )
              }
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Release hold
            </Button>
          </div>
        )}

        {backend && (
          <dl
            data-slot="llm-backend-facts"
            className="mb-8 grid gap-x-6 gap-y-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3"
          >
            {!isGroup && (
              <>
                <Fact label="Login credential">
                  <code className="font-mono text-xs break-all">{backend.credential || "—"}</code>
                </Fact>
                <Fact label="History replay">
                  {backend.replayable
                    ? "Supported — conversations can fail over cleanly"
                    : "Not supported (PTY keeps no transcript)"}
                </Fact>
              </>
            )}
            <Fact label="Used by agents">
              {usedBy.length > 0 ? (
                <span className="flex flex-wrap gap-1 pt-0.5">
                  {usedBy.map((agent) => (
                    <Badge key={agent} variant="secondary">
                      {agent}
                    </Badge>
                  ))}
                </span>
              ) : (
                <span className="text-muted-foreground">None yet</span>
              )}
            </Fact>
            {memberOf.length > 0 && (
              <Fact label="Member of groups">
                <span className="flex flex-wrap gap-1 pt-0.5">
                  {memberOf.map((group) => (
                    <Link
                      key={group}
                      to={llmBackendHref(group)}
                      className="font-mono text-xs underline underline-offset-4"
                    >
                      {group}
                    </Link>
                  ))}
                </span>
              </Fact>
            )}
          </dl>
        )}

        {isGroup ? (
          <LlmGroupEditor
            key={
              backend
                ? `edit-group:${backend.id}`
                : cloneFrom
                  ? `clone-group:${cloneFrom.id}`
                  : "new-group"
            }
            backends={backends}
            group={backend}
            cloneFrom={cloneFrom}
            busy={actions.busy?.startsWith("save:") ?? false}
            error={confirmDelete ? null : actions.saveError}
            onSave={(body) => handleSave(body)}
          />
        ) : (
          <LlmBackendEditor
            key={backend ? `edit:${backend.id}` : cloneFrom ? `clone:${cloneFrom.id}` : "new"}
            source={source}
            backends={backends}
            spec={spec}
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
        )}
      </SettingsSection>

      {confirmDelete && backend && (
        <ConfirmDialog
          title={`Delete ${backend.id}`}
          confirmLabel={isGroup ? "Delete group" : "Delete backend"}
          busy={actions.busy !== null}
          error={actions.error}
          onClose={() => {
            actions.clear();
            setConfirmDelete(false);
          }}
          onConfirm={async () => {
            if (!(await actions.remove(backend.id))) return;
            actions.announce(`Deleted “${backend.id}”.`, true);
            navigate(llmBackendHref(), { replace: true });
          }}
        >
          <p>
            Delete the {isGroup ? "fallback group" : "backend"}{" "}
            <code className="font-mono">{backend.id}</code> from {machine}? This cannot be undone.
          </p>
          {(usedBy.length > 0 || memberOf.length > 0) && (
            <p className="text-foreground mt-3">
              {usedBy.length > 0 && (
                <>
                  Still listed by <strong>{usedBy.join(", ")}</strong>.{" "}
                </>
              )}
              {memberOf.length > 0 && (
                <>
                  Still a member of <strong>{memberOf.join(", ")}</strong>.{" "}
                </>
              )}
              The server refuses deleting it while an agent or group still references it.
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}
