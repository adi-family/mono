import { Switch } from "@design-system/ui";

export function SwitchRow({
  label,
  hint,
  checked,
  onCheckedChange,
  slot,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  slot?: string;
}) {
  return (
    <div
      data-slot={slot}
      className="flex items-start justify-between gap-4 rounded-lg border px-3.5 py-2.5"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {hint && <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{hint}</p>}
      </div>
      <Switch checked={checked} onCheckedChange={onCheckedChange} aria-label={label} />
    </div>
  );
}
