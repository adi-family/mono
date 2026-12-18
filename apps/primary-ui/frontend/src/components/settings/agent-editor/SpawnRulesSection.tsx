import { useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Input } from "@design-system/ui";

import { agentHref, type AgentDraft, type AgentDto } from "../../../lib/agents";
import { Section } from "../shared";

export function SpawnRulesSection({
  agent,
  draft,
  busy,
  onUpdate,
  onRemoveSpawnRule,
}: {
  agent?: AgentDto;
  draft: AgentDraft;
  busy: boolean;
  onUpdate: (patch: Partial<AgentDraft>) => void;
  onRemoveSpawnRule?: (caller: string, rule: string) => Promise<void>;
}) {
  const [newSpawnRule, setNewSpawnRule] = useState("");

  const canSpawnMatches = useMemo(() => {
    const map = new Map<string, number>();
    for (const rule of agent?.can_spawn ?? []) {
      if (typeof rule.matches === "number") map.set(rule.rule, rule.matches);
    }
    return map;
  }, [agent?.can_spawn]);

  const handleAddSpawnRule = () => {
    const trimmed = newSpawnRule.trim();
    if (!trimmed) return;
    if (!draft.can_spawn.includes(trimmed)) {
      onUpdate({ can_spawn: [...draft.can_spawn, trimmed] });
    }
    setNewSpawnRule("");
  };

  return (
    <Section
      title="Launching other agents"
      hint="Exact agent names, globs (e.g. dr-*), project:<id>, or * that this agent's runs are allowed to spawn."
    >
      <div className="space-y-2">
        {draft.can_spawn.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {draft.can_spawn.map((rule) => {
              const matches = canSpawnMatches.get(rule);
              return (
                <span
                  key={rule}
                  className="inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1 font-mono text-xs"
                >
                  {rule}
                  {typeof matches === "number" && (
                    <span className="text-muted-foreground">({matches})</span>
                  )}
                  <button
                    type="button"
                    aria-label={`Remove rule ${rule}`}
                    onClick={() =>
                      onUpdate({ can_spawn: draft.can_spawn.filter((r) => r !== rule) })
                    }
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Input
            mono
            className="max-w-xs"
            placeholder="agent-name, prefix-*, project:id, or *"
            value={newSpawnRule}
            onChange={(e) => setNewSpawnRule(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddSpawnRule();
              }
            }}
          />
          <Button type="button" variant="outline" size="sm" onClick={handleAddSpawnRule}>
            <Plus className="size-3.5" aria-hidden="true" />
            Add rule
          </Button>
        </div>
      </div>

      {agent && (agent.spawned_by ?? []).length > 0 && (
        <div className="space-y-2 pt-2">
          <p className="text-xs font-medium text-muted-foreground">Can be launched by</p>
          <ul className="divide-y rounded-lg border">
            {(agent.spawned_by ?? []).map((entry) => (
              <li
                key={`${entry.caller}:${entry.via}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <span className="flex flex-wrap items-center gap-2">
                  <Link
                    to={agentHref(entry.caller)}
                    className="font-mono font-medium underline-offset-4 hover:underline"
                  >
                    {entry.caller}
                  </Link>
                  {!entry.exact && (
                    <span className="text-muted-foreground">
                      via <code className="font-mono">{entry.via}</code>
                    </span>
                  )}
                </span>
                {entry.exact && onRemoveSpawnRule && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    disabledReason="Another action is in progress"
                    onClick={() => void onRemoveSpawnRule(entry.caller, entry.via)}
                  >
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}
