import { Field, Textarea } from "@design-system/ui";

import type { AgentDraft } from "../../../lib/agents";
import { Disclosure } from "../shared";

export function RunEnvironmentSection({
  draft,
  onUpdate,
}: {
  draft: AgentDraft;
  onUpdate: (patch: Partial<AgentDraft>) => void;
}) {
  const hasEnvValues = Boolean(
    draft.preludeText.trim() || draft.pathText.trim() || draft.envText.trim(),
  );

  return (
    <Disclosure
      title="Run environment"
      summary={hasEnvValues ? "Configured" : "Optional"}
      hint="Commands run before the opening message, extra PATH directories, and literal environment variables."
      defaultOpen={hasEnvValues}
    >
      <Field
        label="Prelude commands"
        hint="Shell commands run in order before the agent's first turn (one per line)."
      >
        {(control) => (
          <Textarea
            {...control}
            rows={3}
            className="font-mono text-xs"
            placeholder="git status --short"
            value={draft.preludeText}
            onChange={(e) => onUpdate({ preludeText: e.target.value })}
          />
        )}
      </Field>
      <Field
        label="Extra PATH directories"
        hint="Prepended to PATH ahead of the machine default (one per line; ~ and $HOME expand)."
      >
        {(control) => (
          <Textarea
            {...control}
            rows={2}
            className="font-mono text-xs"
            placeholder="~/.bun/bin"
            value={draft.pathText}
            onChange={(e) => onUpdate({ pathText: e.target.value })}
          />
        )}
      </Field>
      <Field label="Environment variables" hint="One KEY=VALUE per line. PATH is managed above.">
        {(control) => (
          <Textarea
            {...control}
            rows={3}
            className="font-mono text-xs"
            placeholder="RUST_LOG=info"
            value={draft.envText}
            onChange={(e) => onUpdate({ envText: e.target.value })}
          />
        )}
      </Field>
    </Disclosure>
  );
}
