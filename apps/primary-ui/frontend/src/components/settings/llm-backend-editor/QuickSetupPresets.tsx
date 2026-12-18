import { Button, cn } from "@design-system/ui";

import { BACKEND_SETUP_PRESETS, type BackendSetupPreset } from "../../../lib/llm-backends";
import { Section } from "../shared";

export function QuickSetupPresets({
  activePreset,
  onPickPreset,
}: {
  activePreset: string | null;
  onPickPreset: (preset: BackendSetupPreset) => void;
}) {
  const subscriptionPresets = BACKEND_SETUP_PRESETS.filter(
    (item) => item.category === "subscription",
  );
  const apiPresets = BACKEND_SETUP_PRESETS.filter((item) => item.category === "api");
  const selectedPreset = BACKEND_SETUP_PRESETS.find((item) => item.id === activePreset);

  return (
    <Section
      title="Quick setup"
      hint="Choose a provider or CLI to prefill the runtime, model, context window and failover rules. Everything stays editable below."
    >
      <div data-slot="llm-backend-presets" className="space-y-3">
        <div>
          <p className="text-muted-foreground mb-1.5 text-xs">Subscriptions & local CLIs</p>
          <div className="flex flex-wrap gap-1.5">
            {subscriptionPresets.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                variant="outline"
                size="sm"
                data-preset={preset.id}
                title={preset.blurb}
                aria-pressed={activePreset === preset.id}
                className={cn(
                  activePreset === preset.id &&
                    "bg-accent text-accent-foreground border-foreground/30",
                )}
                onClick={() => onPickPreset(preset)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
        <div>
          <p className="text-muted-foreground mb-1.5 text-xs">Direct APIs & local models</p>
          <div className="flex flex-wrap gap-1.5">
            {apiPresets.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                variant="outline"
                size="sm"
                data-preset={preset.id}
                title={preset.blurb}
                aria-pressed={activePreset === preset.id}
                className={cn(
                  activePreset === preset.id &&
                    "bg-accent text-accent-foreground border-foreground/30",
                )}
                onClick={() => onPickPreset(preset)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
        {selectedPreset && (
          <p
            data-slot="llm-backend-preset-blurb"
            className="text-muted-foreground text-xs leading-relaxed"
          >
            {selectedPreset.blurb}
          </p>
        )}
      </div>
    </Section>
  );
}
