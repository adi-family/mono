import { AlertTriangle } from "lucide-react";

import type { LlmBackendsState } from "../../../lib/llm-backends";

export function WarningsCard({ state }: { state: LlmBackendsState }) {
  const dangling = state.dangling ?? [];
  const contextWarnings = state.context_warnings ?? [];
  if (dangling.length === 0 && contextWarnings.length === 0) return null;

  return (
    <div
      role="status"
      data-slot="llm-backend-warnings"
      className="bg-muted/40 mb-5 space-y-2.5 rounded-lg border p-4 text-sm"
    >
      <div className="flex items-center gap-2 font-medium">
        <AlertTriangle className="size-4 shrink-0 text-[var(--warning)]" aria-hidden="true" />
        <span>Worth knowing</span>
        <span className="text-muted-foreground text-xs font-normal">
          Neither of these stops anything running
        </span>
      </div>
      {dangling.length > 0 && (
        <ul className="text-muted-foreground space-y-1 text-xs leading-relaxed">
          {dangling.map((item, index) => (
            <li key={`dangling-${index}`}>
              <span className="text-foreground font-medium">{item.agent}</span> lists{" "}
              <code className="font-mono">{item.backend}</code>, which is not registered — that row
              is skipped.
            </li>
          ))}
        </ul>
      )}
      {contextWarnings.length > 0 && (
        <ul className="text-muted-foreground space-y-1 text-xs leading-relaxed">
          {contextWarnings.map((item, index) => (
            <li key={`ctx-${index}`}>
              <span className="text-foreground font-medium">{item.agent}</span> {item.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
