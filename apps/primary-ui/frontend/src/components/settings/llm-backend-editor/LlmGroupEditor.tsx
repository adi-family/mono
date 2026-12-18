import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, LoaderCircle, Plus, X } from "lucide-react";
import { useForm, type ResolverResult } from "react-hook-form";
import { Link } from "react-router-dom";

import { Badge, Button, Field, Input, Select } from "@design-system/ui";

import {
  cloneDraft,
  draftOf,
  draftProblem,
  emptyDraft,
  llmBackendHref,
  moveMember,
  saveBody,
  type LlmBackend,
  type LlmBackendDraft,
  type SaveLlmBackend,
} from "../../../lib/llm-backends";
import { Section } from "../shared";

/**
 * Dedicated create / edit form for a fallback group: an ordered list of other backends tried
 * best-first. Keeps group configuration completely separate from single-backend setup.
 */
export function LlmGroupEditor({
  backends,
  group,
  cloneFrom,
  busy,
  error,
  onSave,
}: {
  backends: LlmBackend[];
  /** The group being edited; absent when creating a new one. */
  group?: LlmBackend;
  /** Optional existing group to duplicate. */
  cloneFrom?: LlmBackend;
  busy: boolean;
  error: string | null;
  onSave: (body: SaveLlmBackend) => Promise<boolean>;
}) {
  const existingIds = backends.map((item) => item.id);
  const [defaultValues] = useState<LlmBackendDraft>(() => {
    if (group) return draftOf(group);
    if (cloneFrom) return cloneDraft(cloneFrom, existingIds);
    return { ...emptyDraft, kind: "group" };
  });
  const [memberPick, setMemberPick] = useState("");

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    clearErrors,
    formState: { errors },
  } = useForm<LlmBackendDraft>({
    defaultValues,
    mode: "onSubmit",
    reValidateMode: "onSubmit",
    resolver: (values): ResolverResult<LlmBackendDraft> => {
      const found = draftProblem(values, null, {
        editingId: group?.id,
        existingIds,
      });
      if (found) {
        return {
          values: {},
          errors: { root: { validate: { type: "validate", message: found } } },
        };
      }
      return { values, errors: {} };
    },
  });

  const draft = watch();
  const problem = errors.root?.validate?.message ?? null;

  useEffect(() => {
    const subscription = watch(() => {
      clearErrors("root");
    });
    return () => subscription.unsubscribe();
  }, [watch, clearErrors]);

  const availableMembers = backends.filter(
    (item) => item.id !== draft.id.trim() && !draft.members.includes(item.id),
  );
  const selectedMember = availableMembers.some((item) => item.id === memberPick)
    ? memberPick
    : (availableMembers[0]?.id ?? "");

  const currentBody = saveBody(draft, null, group?.id);
  const initialBody = group ? saveBody(draftOf(group), null, group.id) : null;
  const changed = !group || JSON.stringify(currentBody) !== JSON.stringify(initialBody);

  return (
    <form
      data-slot="llm-backend-form"
      data-kind="group"
      aria-busy={busy}
      noValidate
      className="space-y-8"
      onSubmit={handleSubmit(async (values) => {
        await onSave(saveBody(values, null, group?.id));
      })}
    >
      <Section title="Identity">
        <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
          <Field
            label="Name"
            hint={
              group
                ? "Filename in llm/backends/. Renaming re-points every agent and group that lists it."
                : "Short identifier agents list it by (letters, digits, '.', '-' or '_')."
            }
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                mono
                required
                autoComplete="off"
                spellCheck={false}
                placeholder="coding-chain"
                {...register("id")}
              />
            )}
          </Field>
          <Field label="Display label" hint="Optional human-friendly name shown in lists.">
            {(controlProps) => (
              <Input
                {...controlProps}
                autoComplete="off"
                placeholder="Coding failover"
                {...register("label")}
              />
            )}
          </Field>
        </div>
      </Section>

      <Section
        title="Members"
        hint="Tried in order, best first — the same order an agent's own list uses. A member may itself be a group, as long as it does not loop back here."
      >
        {draft.members.length > 0 ? (
          <ol data-slot="llm-group-members" className="divide-y rounded-lg border">
            {draft.members.map((memberId, index) => {
              const known = backends.find((item) => item.id === memberId);
              const first = index === 0;
              const last = index === draft.members.length - 1;
              return (
                <li
                  key={`${memberId}-${index}`}
                  data-member={memberId}
                  className="flex items-center gap-3 px-3.5 py-2.5 text-sm"
                >
                  <span className="text-muted-foreground w-5 shrink-0 font-mono text-xs tabular-nums">
                    {index + 1}.
                  </span>
                  <div className="min-w-0 flex-1">
                    {known ? (
                      <Link
                        to={llmBackendHref(memberId)}
                        className="focus-visible:ring-ring rounded-sm font-mono font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                      >
                        {memberId}
                      </Link>
                    ) : (
                      <span className="font-mono font-medium">{memberId}</span>
                    )}
                    {known ? (
                      <span className="text-muted-foreground ml-2 text-xs">
                        {known.kind === "group"
                          ? `group of ${known.members?.length ?? 0}`
                          : [known.runtime, known.model].filter(Boolean).join(" · ")}
                      </span>
                    ) : (
                      <Badge variant="warning" className="ml-2">
                        Not found — skipped
                      </Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Move ${memberId} up`}
                      disabled={first}
                      disabledReason="Already first in the group."
                      onClick={() =>
                        setValue("members", moveMember(draft.members, index, index - 1), {
                          shouldDirty: true,
                        })
                      }
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Move ${memberId} down`}
                      disabled={last}
                      disabledReason="Already last in the group."
                      onClick={() =>
                        setValue("members", moveMember(draft.members, index, index + 1), {
                          shouldDirty: true,
                        })
                      }
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${memberId}`}
                      onClick={() =>
                        setValue(
                          "members",
                          draft.members.filter((_, idx) => idx !== index),
                          { shouldDirty: true },
                        )
                      }
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <p
            data-slot="llm-group-empty"
            className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm"
          >
            No members yet — add at least one backend below.
          </p>
        )}

        {availableMembers.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-52 flex-1 sm:max-w-sm">
              <Select
                aria-label="Member backend to add"
                options={availableMembers.map((item) => ({
                  value: item.id,
                  label: item.label ? `${item.id} — ${item.label}` : item.id,
                }))}
                value={selectedMember}
                onValueChange={setMemberPick}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-slot="llm-group-add"
              onClick={() => {
                if (!selectedMember || draft.members.includes(selectedMember)) return;
                setValue("members", [...draft.members, selectedMember], { shouldDirty: true });
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add member
            </Button>
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">
            {backends.length === 0
              ? "Add an LLM backend first, then combine them into a fallback group."
              : "Every other registered backend is already in this group."}
          </p>
        )}
      </Section>

      <div className="flex flex-wrap items-center gap-3 border-t pt-5">
        <Button
          type="submit"
          data-slot="llm-backend-save"
          disabled={busy || !changed}
          disabledReason={busy ? "Saving group…" : "There are no changes to save."}
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : group ? "Save changes" : "Create group"}
        </Button>
        <Button asChild variant="ghost">
          <Link to={llmBackendHref()}>{group && !changed ? "Back to backends" : "Cancel"}</Link>
        </Button>
        {(problem ?? error) && (
          <p
            role="alert"
            data-slot="llm-backend-form-error"
            className="text-destructive min-w-0 basis-full text-sm sm:basis-auto"
          >
            {problem ?? error}
          </p>
        )}
      </div>
    </form>
  );
}
