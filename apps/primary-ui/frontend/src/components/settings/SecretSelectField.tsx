import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronsUpDown,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Plus,
  Search,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Input, cn } from "@design-system/ui";

import { secretNameProblem, type Secret } from "../../lib/secrets";

export type SecretFieldFeedback = { tone: "ok" | "err"; text: string };

type SecretModalOption = {
  name: string;
  description: string | null;
  stored: boolean;
  isDefault: boolean;
};

function matchesSecretQuery(option: SecretModalOption, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [option.name, option.description ?? "", option.isDefault ? "default" : ""]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

function SecretPickerModal({
  title,
  slotPrefix,
  secrets,
  currentName,
  suggestedName,
  emptyOptionLabel,
  emptyOptionDescription,
  onSelect,
  onClose,
}: {
  title: string;
  slotPrefix: string;
  secrets: readonly Secret[];
  currentName: string;
  suggestedName?: string;
  emptyOptionLabel?: string;
  emptyOptionDescription?: string;
  onSelect: (nextName: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    searchRef.current?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const options = useMemo<SecretModalOption[]>(() => {
    const globalSecrets = [...secrets]
      .filter((item) => !item.project)
      .sort((a, b) => a.name.localeCompare(b.name));
    const storedMap = new Map(globalSecrets.map((item) => [item.name, item]));
    const suggested = suggestedName?.trim() || "";
    const list: SecretModalOption[] = [];

    if (suggested) {
      const existing = storedMap.get(suggested);
      list.push({
        name: suggested,
        description: existing?.description?.trim() || null,
        stored: Boolean(existing),
        isDefault: true,
      });
    }

    for (const item of globalSecrets) {
      if (item.name === suggested) continue;
      list.push({
        name: item.name,
        description: item.description?.trim() || null,
        stored: true,
        isDefault: false,
      });
    }

    const trimmedCurrent = currentName.trim();
    if (trimmedCurrent && !list.some((item) => item.name === trimmedCurrent)) {
      list.unshift({
        name: trimmedCurrent,
        description: null,
        stored: false,
        isDefault: false,
      });
    }

    return list;
  }, [secrets, currentName, suggestedName]);

  const visibleOptions = useMemo(
    () => options.filter((option) => matchesSecretQuery(option, query)),
    [options, query],
  );

  const trimmedQuery = query.trim();
  const showEmptyOption = useMemo(() => {
    if (!emptyOptionLabel) return false;
    const words = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return true;
    const haystack = [emptyOptionLabel, emptyOptionDescription ?? "", "default", "automatic"]
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  }, [emptyOptionLabel, emptyOptionDescription, trimmedQuery]);
  const hasExactMatch =
    trimmedQuery.length > 0 && options.some((option) => option.name === trimmedQuery);
  const customProblem = trimmedQuery ? secretNameProblem(trimmedQuery) : null;
  const canUseCustom = trimmedQuery.length > 0 && !hasExactMatch && !customProblem;

  function handleSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (hasExactMatch) {
      onSelect(trimmedQuery);
      onClose();
      return;
    }
    if (visibleOptions.length === 1 && !canUseCustom) {
      onSelect(visibleOptions[0].name);
      onClose();
      return;
    }
    if (canUseCustom) {
      onSelect(trimmedQuery);
      onClose();
    }
  }

  return (
    <dialog
      ref={dialogRef}
      data-slot={`${slotPrefix}-dialog`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 flex max-h-[85dvh] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border p-0 shadow-xl backdrop:bg-black/50"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">{title}</h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Search Global Secrets or type a custom secret name.
          </p>
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      {/* Search / custom name input */}
      <div className="space-y-2 border-b px-5 py-3">
        <div className="relative">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
            aria-hidden="true"
          />
          <Input
            ref={searchRef}
            type="search"
            mono
            data-slot={`${slotPrefix}-search`}
            aria-label="Search secrets or enter a custom secret name"
            className="pl-9"
            placeholder={
              suggestedName
                ? `Search secrets or type a custom name (e.g. ${suggestedName})…`
                : "Search secrets or type a custom name…"
            }
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
        </div>
        {trimmedQuery && !hasExactMatch && customProblem && visibleOptions.length === 0 && (
          <p role="alert" className="text-destructive text-xs">
            {customProblem}
          </p>
        )}
      </div>

      {/* Scrollable options list */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <ul className="space-y-1.5" role="listbox" aria-label={title}>
          {showEmptyOption && emptyOptionLabel && (
            <li>
              <button
                type="button"
                role="option"
                aria-selected={!currentName.trim()}
                data-secret-option=""
                onClick={() => {
                  onSelect("");
                  onClose();
                }}
                className={cn(
                  "flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors",
                  !currentName.trim()
                    ? "border-primary/50 bg-primary/5"
                    : "border-transparent hover:border-border hover:bg-muted/40",
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                    !currentName.trim()
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-muted-foreground/40",
                  )}
                  aria-hidden="true"
                >
                  {!currentName.trim() && <Check className="size-3" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium">{emptyOptionLabel}</span>
                    <Badge variant="muted">Default</Badge>
                  </span>
                  {emptyOptionDescription && (
                    <span className="text-muted-foreground mt-1 block text-xs leading-relaxed">
                      {emptyOptionDescription}
                    </span>
                  )}
                </span>
              </button>
            </li>
          )}

          {canUseCustom && (
            <li>
              <button
                type="button"
                data-slot={`${slotPrefix}-use-custom`}
                onClick={() => {
                  onSelect(trimmedQuery);
                  onClose();
                }}
                className="border-primary/40 bg-primary/5 hover:bg-primary/10 flex w-full cursor-pointer items-center gap-3 rounded-lg border border-dashed px-3.5 py-2.5 text-left transition-colors"
              >
                <span
                  className="bg-primary/15 text-primary flex size-5 shrink-0 items-center justify-center rounded-md"
                  aria-hidden="true"
                >
                  <Plus className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium">Use custom name</span>
                    <code className="font-mono text-xs font-semibold break-all">
                      {trimmedQuery}
                    </code>
                    <Badge variant="warning">not in Secrets yet</Badge>
                  </span>
                </span>
              </button>
            </li>
          )}

          {visibleOptions.map((option) => {
            const selected = currentName.trim() === option.name;
            return (
              <li key={option.name}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-secret-option={option.name}
                  onClick={() => {
                    onSelect(option.name);
                    onClose();
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors",
                    selected
                      ? "border-primary/50 bg-primary/5"
                      : "border-transparent hover:border-border hover:bg-muted/40",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/40",
                    )}
                    aria-hidden="true"
                  >
                    {selected && <Check className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-medium break-all">{option.name}</span>
                      {option.isDefault && <Badge variant="muted">Default</Badge>}
                      {option.stored ? (
                        <Badge variant="success">Stored</Badge>
                      ) : (
                        <Badge variant="warning">not in Secrets yet</Badge>
                      )}
                    </span>
                    {option.description && (
                      <span className="text-muted-foreground mt-1 block text-xs leading-relaxed">
                        {option.description}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}

          {!showEmptyOption && !canUseCustom && visibleOptions.length === 0 && (
            <li className="text-muted-foreground py-8 text-center text-sm">
              No matching secrets. Type a valid environment variable name to use a custom secret.
            </li>
          )}
        </ul>
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-3 border-t px-5 py-3">
        <div>
          {currentName.trim() && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onSelect("");
                onClose();
              }}
            >
              {emptyOptionLabel ? `Reset to ${emptyOptionLabel}` : "Clear selection"}
            </Button>
          )}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    </dialog>
  );
}

export function SecretSelectField({
  label = "API key secret",
  fieldName = "secretName",
  inlineFieldName = "inlineSecretValue",
  slotPrefix = "secret",
  saveButtonSlot = "save-secret-now",
  secrets,
  value,
  onChange,
  suggestedName,
  emptyOptionLabel,
  emptyOptionDescription,
  valueLabel = "API key",
  inlineValue,
  onInlineValueChange,
  valuePlaceholder = "Paste secret value…",
  onSaveInlineSecret,
  savingSecret = false,
  feedback = null,
  className,
}: {
  label?: string;
  fieldName?: string;
  inlineFieldName?: string;
  slotPrefix?: string;
  saveButtonSlot?: string;
  secrets: readonly Secret[];
  value: string;
  onChange: (nextName: string) => void;
  suggestedName?: string;
  emptyOptionLabel?: string;
  emptyOptionDescription?: string;
  valueLabel?: string;
  inlineValue: string;
  onInlineValueChange: (nextValue: string) => void;
  valuePlaceholder?: string;
  onSaveInlineSecret: () => void | Promise<void>;
  savingSecret?: boolean;
  feedback?: SecretFieldFeedback | null;
  className?: string;
}) {
  const triggerId = useId();
  const [modalOpen, setModalOpen] = useState(false);
  const [showValue, setShowValue] = useState(false);

  const secretName = value.trim();
  const globalSecrets = secrets.filter((item) => !item.project);
  const isStored = !!secretName && globalSecrets.some((item) => item.name === secretName);
  const nameProblem = secretName ? secretNameProblem(secretName) : null;

  return (
    <div
      data-slot={`${slotPrefix}-helper`}
      className={cn("bg-muted/30 space-y-3 rounded-lg border px-4 py-3.5", className)}
    >
      <input type="hidden" name={fieldName} value={value} />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <KeyRound className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <label htmlFor={triggerId} className="font-medium">
            {label}
          </label>
          {secretName ? (
            isStored ? (
              <Badge variant="success" data-slot={`${slotPrefix}-status`}>
                {secretName} stored in Secrets
              </Badge>
            ) : (
              <Badge variant="warning" data-slot={`${slotPrefix}-status`}>
                {secretName} not in Secrets yet
              </Badge>
            )
          ) : emptyOptionLabel ? (
            <Badge variant="muted" data-slot={`${slotPrefix}-status`}>
              {emptyOptionLabel}
            </Badge>
          ) : (
            <span className="text-muted-foreground text-xs">
              Select a Global Secret or enter a custom name.
            </span>
          )}
        </div>
        <Link
          to="/settings/secrets"
          className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-4"
        >
          Manage Secrets
        </Link>
      </div>

      <button
        id={triggerId}
        type="button"
        data-slot={`${slotPrefix}-trigger`}
        aria-haspopup="dialog"
        aria-expanded={modalOpen}
        onClick={() => setModalOpen(true)}
        className="border-input bg-background hover:bg-accent/40 focus-visible:ring-ring flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-3 text-sm transition-colors outline-none focus-visible:ring-2"
      >
        <span className="min-w-0 truncate text-left">
          {secretName ? (
            <span className="font-mono text-xs font-medium">{secretName}</span>
          ) : emptyOptionLabel ? (
            <span className="text-xs font-medium">{emptyOptionLabel}</span>
          ) : (
            <span className="text-muted-foreground text-xs">Select secret…</span>
          )}
        </span>
        <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </button>

      {nameProblem && (
        <p role="alert" className="text-destructive text-xs">
          {nameProblem}
        </p>
      )}

      {secretName && !isStored && !nameProblem && (
        <div className="space-y-2">
          <p className="text-muted-foreground text-xs leading-relaxed">
            Paste the {valueLabel === "API key" ? "key" : valueLabel.toLowerCase()} here to store it
            encrypted as <code className="font-mono">{secretName}</code> in Global Secrets.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-52 flex-1">
              <Input
                mono
                name={inlineFieldName}
                type={showValue ? "text" : "password"}
                aria-label={`${valueLabel} value for ${secretName}`}
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                placeholder={valuePlaceholder}
                value={inlineValue}
                onChange={(event) => onInlineValueChange(event.target.value)}
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={showValue ? `Hide ${valueLabel}` : `Show ${valueLabel}`}
              aria-pressed={showValue}
              onClick={() => setShowValue((current) => !current)}
            >
              {showValue ? (
                <EyeOff className="size-4" aria-hidden="true" />
              ) : (
                <Eye className="size-4" aria-hidden="true" />
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-slot={saveButtonSlot}
              disabled={savingSecret || !inlineValue}
              disabledReason={
                savingSecret
                  ? "Storing secret…"
                  : `Paste ${valueLabel === "API key" ? "an API key" : `an ${valueLabel.toLowerCase()}`} to store it in Secrets.`
              }
              onClick={() => void onSaveInlineSecret()}
            >
              {savingSecret && (
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              )}
              Save to Secrets
            </Button>
          </div>
        </div>
      )}

      {feedback && (
        <p
          role={feedback.tone === "err" ? "alert" : "status"}
          className={cn(
            "text-xs",
            feedback.tone === "err" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {feedback.text}
        </p>
      )}

      {modalOpen && (
        <SecretPickerModal
          title={`Select ${label.toLowerCase()}`}
          slotPrefix={slotPrefix}
          secrets={secrets}
          currentName={value}
          suggestedName={suggestedName}
          emptyOptionLabel={emptyOptionLabel}
          emptyOptionDescription={emptyOptionDescription}
          onSelect={onChange}
          onClose={() => setModalOpen(false)}
        />
      )}
    </div>
  );
}
