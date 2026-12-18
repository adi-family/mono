import { LoaderCircle } from "lucide-react";

import { Card, Select, Switch } from "@design-system/ui";

import { sweepOptions, type LlmSettings } from "../../../lib/llm-backends";
import type { LlmBackendActions } from "./useLlmBackendActions";

export function GlobalSwitchingCard({
  settings,
  actions,
}: {
  settings: LlmSettings;
  actions: LlmBackendActions;
}) {
  const saving = actions.busy === "settings";
  return (
    <section data-slot="llm-global-settings" className="mt-8 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold">Switching & recovery</h4>
        <span className="text-muted-foreground text-xs">
          Applies to every run — chats, triggers, workers
        </span>
      </div>
      <Card className="gap-0 divide-y p-0 shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="min-w-0 flex-1">
            <p id="llm-ask-on-switch-label" className="text-sm font-medium">
              Ask before every switch
            </p>
            <p
              id="llm-ask-on-switch-hint"
              className="text-muted-foreground mt-0.5 text-xs leading-relaxed"
            >
              Off by default so quota limits move down an agent’s list without interrupting the
              conversation. Broken logins and unrecognised errors always stop and ask.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {saving && (
              <LoaderCircle
                className="text-muted-foreground size-3.5 motion-safe:animate-spin"
                aria-hidden="true"
              />
            )}
            <Switch
              name="ask_on_switch"
              aria-labelledby="llm-ask-on-switch-label"
              aria-describedby="llm-ask-on-switch-hint"
              checked={settings.ask_on_switch}
              disabled={actions.busy !== null}
              onCheckedChange={(next) =>
                void actions.saveSettings({
                  ask_on_switch: next,
                  probe_every: settings.probe_every,
                })
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="min-w-0 flex-1">
            <label htmlFor="llm-probe-every" className="text-sm font-medium">
              Check held backends
            </label>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              How often the background sweep checks whether a held backend is back. Each check sends
              a small request against that subscription.
            </p>
          </div>
          <div className="w-full shrink-0 sm:w-64">
            <Select
              id="llm-probe-every"
              name="probe_every"
              aria-label="Check held backends"
              disabled={actions.busy !== null}
              options={sweepOptions(settings.probe_every)}
              value={String(settings.probe_every)}
              onValueChange={(next) => {
                const parsed = Number.parseInt(next, 10);
                if (!Number.isFinite(parsed)) return;
                void actions.saveSettings({
                  ask_on_switch: settings.ask_on_switch,
                  probe_every: parsed,
                });
              }}
            />
          </div>
        </div>
      </Card>
    </section>
  );
}
