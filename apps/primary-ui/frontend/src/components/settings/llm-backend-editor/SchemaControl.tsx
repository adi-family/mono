import { Field, Input, Select, Switch, Textarea } from "@design-system/ui";

import type { AgentFormField } from "../../../lib/llm-backends";

export function SchemaControl({
  field,
  value,
  onChange,
  slotPrefix,
}: {
  field: AgentFormField;
  value: string;
  onChange: (next: string) => void;
  slotPrefix: string;
}) {
  const wide = field.wide || field.type === "textarea";
  const className = wide ? "sm:col-span-2" : undefined;

  if (field.type === "checkbox") {
    const checked = value === "true";
    return (
      <div data-slot={`${slotPrefix}-${field.name}`} className="flex min-w-0 flex-col gap-1.5">
        <span className="text-sm leading-none font-medium">{field.label}</span>
        <div className="flex min-h-8 items-center gap-2.5">
          <Switch
            aria-label={field.label}
            checked={checked}
            onCheckedChange={(next) => onChange(next ? "true" : "")}
          />
          <span className="text-sm">{checked ? "On" : "Off"}</span>
        </div>
        {field.hint && (
          <p className="text-muted-foreground text-xs leading-relaxed">{field.hint}</p>
        )}
      </div>
    );
  }

  if (field.type === "select") {
    const options = field.options ?? [];
    const withCurrent =
      value && !options.some((opt) => opt.value === value)
        ? [...options, { value, label: value }]
        : options;
    return (
      <Field label={field.label} hint={field.hint || undefined} className={className}>
        {(controlProps) => (
          <Select
            {...controlProps}
            name={`${slotPrefix}_${field.name}`}
            data-field={field.name}
            options={withCurrent}
            value={value}
            onValueChange={onChange}
          />
        )}
      </Field>
    );
  }

  if (field.type === "textarea") {
    return (
      <Field label={field.label} hint={field.hint || undefined} className={className}>
        {(controlProps) => (
          <Textarea
            {...controlProps}
            mono={field.mono}
            name={`${slotPrefix}_${field.name}`}
            data-field={field.name}
            rows={3}
            placeholder={field.placeholder || undefined}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </Field>
    );
  }

  return (
    <Field label={field.label} hint={field.hint || undefined} className={className}>
      {(controlProps) => (
        <Input
          {...controlProps}
          mono={field.mono || field.numeric || field.type === "number"}
          name={`${slotPrefix}_${field.name}`}
          data-field={field.name}
          inputMode={field.numeric || field.type === "number" ? "decimal" : "text"}
          autoComplete="off"
          spellCheck={false}
          placeholder={field.placeholder || undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}
