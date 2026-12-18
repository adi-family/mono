import { Field, Input, Select, Textarea, cn } from "@design-system/ui";

import { hasToolToken, toggleToolToken, type AgentFormField } from "../../../lib/agents";
import { SwitchRow } from "./SwitchRow";

export function SchemaFieldControl({
  field,
  value,
  onChange,
}: {
  field: AgentFormField;
  value: string;
  onChange: (value: string) => void;
}) {
  if (field.type === "checkbox") {
    return (
      <div className={field.wide ? "sm:col-span-2" : undefined}>
        <SwitchRow
          label={field.label}
          hint={field.hint}
          checked={value === "true"}
          onCheckedChange={(checked) => onChange(checked ? "true" : "")}
        />
      </div>
    );
  }

  if (field.type === "select") {
    const options = [
      ...(field.required ? [] : [{ value: "", label: field.placeholder || "Default" }]),
      ...(field.options ?? []).map((opt) => ({ value: opt.value, label: opt.label })),
    ];
    return (
      <Field
        label={field.label}
        hint={field.hint || undefined}
        className={field.wide ? "sm:col-span-2" : undefined}
      >
        {(control) => (
          <Select
            {...control}
            name={field.name}
            options={options}
            value={value}
            onValueChange={onChange}
          />
        )}
      </Field>
    );
  }

  if (field.type === "textarea") {
    return (
      <Field label={field.label} hint={field.hint || undefined} className="sm:col-span-2">
        {(control) => (
          <Textarea
            {...control}
            name={field.name}
            rows={4}
            className={field.mono ? "font-mono text-xs" : undefined}
            placeholder={field.placeholder || undefined}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </Field>
    );
  }

  if (field.type === "tool_picker") {
    const options = field.options ?? [];
    return (
      <Field label={field.label} hint={field.hint || undefined} className="sm:col-span-2">
        {(control) => (
          <div className="space-y-2">
            {options.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {options.map((opt) => {
                  const active = hasToolToken(value, opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange(toggleToolToken(value, opt.value))}
                      className={cn(
                        "rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                        active
                          ? "border-primary bg-primary/10 text-foreground font-medium"
                          : "border-border text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
            <Input
              {...control}
              mono
              name={field.name}
              placeholder={field.placeholder || "e.g. Bash Read Edit"}
              value={value}
              onChange={(event) => onChange(event.target.value)}
            />
          </div>
        )}
      </Field>
    );
  }

  return (
    <Field
      label={field.label}
      hint={field.hint || undefined}
      className={field.wide ? "sm:col-span-2" : undefined}
    >
      {(control) => (
        <Input
          {...control}
          mono={field.mono}
          name={field.name}
          type={field.type === "number" || field.numeric ? "number" : "text"}
          placeholder={field.placeholder || undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}
