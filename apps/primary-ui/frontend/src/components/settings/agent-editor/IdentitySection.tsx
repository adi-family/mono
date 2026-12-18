import { Field, Input, Select } from "@design-system/ui";

import { AgentAvatarButton } from "../../AgentAvatarPicker";
import type { AgentDraft } from "../../../lib/agents";
import { Section } from "../shared";
import { SwitchRow } from "./SwitchRow";

export function IdentitySection({
  isEditing,
  source,
  busy,
  draft,
  projectOptions,
  onUpdate,
}: {
  isEditing: boolean;
  source?: string;
  busy: boolean;
  draft: AgentDraft;
  projectOptions: Array<{ value: string; label: string }>;
  onUpdate: (patch: Partial<AgentDraft>) => void;
}) {
  return (
    <Section title="Agent">
      <div className="border-border/70 flex items-center gap-4 border-b pb-4">
        <AgentAvatarButton
          value={draft.avatar}
          source={source}
          disabled={busy}
          onChange={(avatar) => onUpdate({ avatar })}
        />
        <div className="min-w-0">
          <p className="text-sm font-medium">Avatar</p>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
            Click the avatar to pick a picture, upload a custom image, or reset to default.
          </p>
        </div>
      </div>

      <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
        <Field
          label="Name"
          hint={
            isEditing
              ? "Changing the name renames this agent in place and keeps its history."
              : "Short identifier used to address and launch this agent."
          }
        >
          {(control) => (
            <Input
              {...control}
              mono
              name="name"
              placeholder="e.g. coder"
              value={draft.name}
              onChange={(e) => onUpdate({ name: e.target.value })}
            />
          )}
        </Field>

        <Field
          label="Project"
          hint="Decides which project database, secrets, and knowledge bases this agent reaches."
        >
          {(control) => (
            <Select
              {...control}
              name="project"
              options={projectOptions}
              value={draft.project}
              onValueChange={(value) => onUpdate({ project: value })}
            />
          )}
        </Field>

        <Field
          label="Tags"
          hint="Comma-separated labels for filtering and grouping."
          className="sm:col-span-2"
        >
          {(control) => (
            <Input
              {...control}
              name="tags"
              placeholder="e.g. coding, ops"
              value={draft.tags}
              onChange={(e) => onUpdate({ tags: e.target.value })}
            />
          )}
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <SwitchRow
          label="Starred"
          hint="Pinned near the top and always shown in the Mine filter."
          checked={draft.starred}
          onCheckedChange={(checked) => onUpdate({ starred: checked })}
        />
        <SwitchRow
          label="Unattended"
          hint="Runs without a human watching; the Ask tool refuses so the agent decides and states assumptions."
          checked={draft.unattended}
          onCheckedChange={(checked) => onUpdate({ unattended: checked })}
        />
      </div>
    </Section>
  );
}
