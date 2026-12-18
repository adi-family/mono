import { Plus, Sparkles, Trash2 } from "lucide-react";
import type { UseFormGetValues, UseFormSetValue } from "react-hook-form";

import { Button, Field, Input, Select } from "@design-system/ui";

import {
  HOLD_SCOPES,
  LIMIT_CLASSES,
  RESUME_POLICIES,
  STANDARD_API_RULES,
  STANDARD_CLAUDE_RULES,
  defaultRule,
  type LlmBackendDraft,
} from "../../../lib/llm-backends";
import { Disclosure } from "../shared";

export function FailoverRulesDisclosure({
  rules,
  getValues,
  setValue,
}: {
  rules: LlmBackendDraft["rules"];
  getValues: UseFormGetValues<LlmBackendDraft>;
  setValue: UseFormSetValue<LlmBackendDraft>;
}) {
  return (
    <Disclosure
      slot="llm-rules-section"
      title="Failover & limit rules"
      summary={
        rules.length > 0
          ? `${rules.length} ${rules.length === 1 ? "rule" : "rules"}`
          : "None (stops & asks on error)"
      }
      hint="Rules match error text from a failed turn, first match winning. Only quota and rate move a conversation down an agent's fallback list automatically."
      defaultOpen={false}
      contentClassName="space-y-5"
    >
      {rules.length === 0 ? (
        <p className="text-muted-foreground text-xs leading-relaxed">
          No rules yet — every error reads as <code className="font-mono">unknown</code>, which
          stops and asks instead of switching automatically.
        </p>
      ) : (
        <div className="space-y-3">
          {rules.map((rule, index) => (
            <div
              key={index}
              data-slot="llm-rule-row"
              className="bg-muted/25 space-y-3 rounded-lg border p-3"
            >
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <Field label="Matches (regex)">
                    {(controlProps) => (
                      <Input
                        {...controlProps}
                        mono
                        size="sm"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="(?i)usage limit reached|rate.?limit"
                        value={rule.match}
                        onChange={(event) => {
                          const next = [...getValues("rules")];
                          next[index] = { ...next[index], match: event.target.value };
                          setValue("rules", next, { shouldDirty: true });
                        }}
                      />
                    )}
                  </Field>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="mt-5 shrink-0"
                  aria-label={`Remove rule ${index + 1}`}
                  onClick={() =>
                    setValue(
                      "rules",
                      getValues("rules").filter((_, idx) => idx !== index),
                      { shouldDirty: true },
                    )
                  }
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Means">
                  {(controlProps) => (
                    <Select
                      {...controlProps}
                      size="sm"
                      options={LIMIT_CLASSES.map((item) => ({
                        value: item.value,
                        label: item.label,
                      }))}
                      value={rule.class}
                      onValueChange={(nextVal) => {
                        const next = [...getValues("rules")];
                        next[index] = { ...next[index], class: nextVal };
                        setValue("rules", next, { shouldDirty: true });
                      }}
                    />
                  )}
                </Field>
                <Field label="Holds">
                  {(controlProps) => (
                    <Select
                      {...controlProps}
                      size="sm"
                      options={HOLD_SCOPES.map((item) => ({
                        value: item.value,
                        label: item.label,
                      }))}
                      value={rule.scope}
                      onValueChange={(nextVal) => {
                        const next = [...getValues("rules")];
                        next[index] = { ...next[index], scope: nextVal };
                        setValue("rules", next, { shouldDirty: true });
                      }}
                    />
                  )}
                </Field>
                <Field label="Waits">
                  {(controlProps) => (
                    <Select
                      {...controlProps}
                      size="sm"
                      options={RESUME_POLICIES.map((item) => ({
                        value: item.value,
                        label: item.label,
                      }))}
                      value={rule.resume}
                      onValueChange={(nextVal) => {
                        const next = [...getValues("rules")];
                        next[index] = { ...next[index], resume: nextVal };
                        setValue("rules", next, { shouldDirty: true });
                      }}
                    />
                  )}
                </Field>
                <Field label="Fallback wait">
                  {(controlProps) => (
                    <Input
                      {...controlProps}
                      mono
                      size="sm"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="4h"
                      value={rule.fixed ?? ""}
                      onChange={(event) => {
                        const next = [...getValues("rules")];
                        next[index] = {
                          ...next[index],
                          fixed: event.target.value || null,
                        };
                        setValue("rules", next, { shouldDirty: true });
                      }}
                    />
                  )}
                </Field>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="llm-rule-add"
          onClick={() =>
            setValue("rules", [...getValues("rules"), defaultRule()], {
              shouldDirty: true,
            })
          }
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Add rule
        </Button>
        {rules.length === 0 && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="llm-rules-preset-api"
              onClick={() =>
                setValue(
                  "rules",
                  STANDARD_API_RULES.map((rule) => ({ ...rule })),
                  { shouldDirty: true },
                )
              }
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              Standard API rules
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="llm-rules-preset-claude"
              onClick={() =>
                setValue(
                  "rules",
                  STANDARD_CLAUDE_RULES.map((rule) => ({ ...rule })),
                  { shouldDirty: true },
                )
              }
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              Standard Claude rules
            </Button>
          </>
        )}
      </div>
    </Disclosure>
  );
}
