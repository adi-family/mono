import { useState, type ComponentProps, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { Badge, Button, cn } from "@design-system/ui";

import { NotificationPopover } from "../../NotificationPopover";
import { ConfirmDialog } from "../ConfirmDialog";
import type { FileEditor } from "../useProjectFileEditor";

export interface LoadProblemQuery {
  error: unknown;
  refetch: () => Promise<unknown>;
}

export type LoadProblemProps = {
  /** Query (or compatible error/refetch handle) whose error and retry action are shown. */
  query: LoadProblemQuery;
} & (
  | {
      /** Full heading text (e.g. `Couldn’t detect installed software on ${machine}.`). */
      title: string;
      subject?: never;
      machine?: never;
    }
  | {
      /** Resource label interpolated into `Couldn’t load the ${subject} on ${machine}.`. */
      subject: string;
      /** Machine display name interpolated into the default heading. */
      machine: string;
      title?: never;
    }
);

export function LoadProblem(props: LoadProblemProps) {
  const { query } = props;
  const heading =
    props.title !== undefined
      ? props.title
      : `Couldn’t load the ${props.subject} on ${props.machine}.`;

  return (
    <div role="alert" className="rounded-xl border p-6">
      <p>{heading}</p>
      <p className="text-muted-foreground mt-1 text-sm">
        {query.error instanceof Error ? query.error.message : "The request failed."}
      </p>
      <Button variant="outline" className="mt-4" onClick={() => void query.refetch()}>
        Try again
      </Button>
    </div>
  );
}

export interface ActionMessagesState {
  notice: string | null;
  error: string | null;
  saveError?: string | null;
  /**
   * Forgets the message that was dismissed or has hidden itself. If it were kept, the same message
   * would not be shown the next time. When both can be there at once, the other one has to stay.
   */
  clear: (message: "notice" | "error") => void;
}

export interface MessagesProps {
  /** Action state containing `notice`, `error`, and optional `saveError` (which suppresses the banner error so the form can display it). */
  actions: ActionMessagesState;
  /** Suppresses the error popover (e.g. while an inline editor or confirmation dialog handles it). */
  quiet?: boolean;
  /** Prefix for `data-slot` attributes: `${slotPrefix}-notice` and `${slotPrefix}-error`. */
  slotPrefix: string;
}

/** The result of the last action as a floating notification popover. A refused save is left to the form that sent it. */
export function Messages({ actions, quiet = false, slotPrefix }: MessagesProps) {
  const error = quiet || actions.saveError ? null : actions.error;
  return (
    <NotificationPopover
      notice={actions.notice}
      error={error}
      noticeSlot={`${slotPrefix}-notice`}
      errorSlot={`${slotPrefix}-error`}
      onDismissNotice={() => actions.clear("notice")}
      onDismissError={() => actions.clear("error")}
    />
  );
}

export interface LeaveFileDialogProps {
  editor: FileEditor;
  /** What the page calls the open file. */
  name: string;
}

/** Asks before an editor drops text that is not saved, or not yet. */
export function LeaveFileDialog({ editor, name }: LeaveFileDialogProps) {
  const { file, leaving } = editor;
  if (!file || !leaving) return null;
  const verb = leaving.to?.path === file.path ? "Reload" : "Leave";
  // Not what was typed during the save: that is lost even if the save succeeds.
  const beingSaved = file.sent === file.buffer;
  return (
    <ConfirmDialog
      title={`${verb} “${name}” ${beingSaved ? "before it is saved" : "without saving"}?`}
      confirmLabel={beingSaved ? `${verb} anyway` : "Discard changes"}
      busy={false}
      onConfirm={editor.discard}
      onClose={editor.stay}
    >
      {beingSaved ? "If the save fails, your" : "Your"} changes to this file will be lost.
    </ConfirmDialog>
  );
}

export interface SectionProps {
  title: string;
  hint?: ReactNode;
  children: ReactNode;
}

export function Section({ title, hint, children }: SectionProps) {
  return (
    <fieldset className="min-w-0 space-y-4">
      <div>
        <legend className="text-sm font-medium">{title}</legend>
        {hint && <p className="text-muted-foreground mt-1 text-xs leading-relaxed">{hint}</p>}
      </div>
      {children}
    </fieldset>
  );
}

export interface DisclosureProps {
  title: string;
  summary?: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  defaultOpen?: boolean;
  slot?: string;
  contentClassName?: string;
  children: ReactNode;
}

export function Disclosure({
  title,
  summary,
  hint,
  icon,
  defaultOpen = false,
  slot,
  contentClassName,
  children,
}: DisclosureProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div data-slot={slot} className="rounded-lg border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="hover:bg-accent/50 focus-visible:ring-ring flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-4 py-3 text-left transition-colors outline-none focus-visible:ring-2"
      >
        <span className="flex min-w-0 shrink-0 items-center gap-2">
          {open ? (
            <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          )}
          {icon}
          <span className="text-sm font-medium">{title}</span>
        </span>
        {summary && (
          <span className="text-muted-foreground min-w-0 truncate text-right text-xs">
            {summary}
          </span>
        )}
      </button>
      {open && (
        <div className={cn("space-y-4 border-t px-4 py-4", contentClassName)}>
          {hint && <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>}
          {children}
        </div>
      )}
    </div>
  );
}

export interface StatusBadgeProps {
  /** Machine-readable status value set on `data-status`. */
  status: string;
  /** Optional `data-slot` attribute (e.g. `"trigger-status"`, `"llm-backend-status"`). */
  slot?: string;
  /** Visual Badge variant. */
  variant: ComponentProps<typeof Badge>["variant"];
  /** Optional hover tooltip. */
  title?: string;
  children: ReactNode;
}

export function StatusBadge({ status, slot, variant, title, children }: StatusBadgeProps) {
  return (
    <Badge data-slot={slot} data-status={status} variant={variant} title={title}>
      {children}
    </Badge>
  );
}

export interface FactProps {
  label: string;
  children: ReactNode;
}

export function Fact({ label, children }: FactProps) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 text-sm wrap-break-word">{children}</dd>
    </div>
  );
}

export interface TestVerdictResult {
  verdict: string;
  message?: string | null;
  elapsed_ms: number;
}

export interface TestVerdictBannerProps {
  /** Result object containing `verdict`, optional `message`, and `elapsed_ms`. */
  result: TestVerdictResult;
  /** `data-slot` attribute (e.g. `"embedding-backend-test-result"`, `"llm-backend-test-result"`). */
  slot: string;
  /** Fallback message when `result.message` is empty and `verdict === "ok"`. */
  okFallback?: string;
  /** Fallback message when `result.message` is empty and `verdict !== "ok"`. */
  errorFallback?: string;
  /** Optional extra metadata rendered right before the elapsed time (e.g. dimensions). */
  meta?: ReactNode;
}

export function TestVerdictBanner({
  result,
  slot,
  okFallback = "Backend answered.",
  errorFallback = "Request failed.",
  meta,
}: TestVerdictBannerProps) {
  const variant =
    result.verdict === "ok"
      ? "success"
      : result.verdict === "rate_limited"
        ? "warning"
        : "destructive";
  const label =
    result.verdict === "ok"
      ? "Working"
      : result.verdict === "rate_limited"
        ? "Rate limited"
        : "Failed";

  return (
    <div
      role="status"
      data-slot={slot}
      data-verdict={result.verdict}
      className="bg-muted/40 flex flex-wrap items-start gap-3 rounded-lg border px-3.5 py-3 text-sm"
    >
      <Badge variant={variant}>{label}</Badge>
      <span className="min-w-0 flex-1 leading-relaxed break-words">
        {result.message || (result.verdict === "ok" ? okFallback : errorFallback)}
      </span>
      <span className="text-muted-foreground flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
        {meta}
        <span>{result.elapsed_ms} ms</span>
      </span>
    </div>
  );
}

export interface UsedByMetaProps {
  usedBy: string[];
  /** When set and `usedBy.length > maxVisible`, truncates to the first `maxVisible` items plus ` +N`, with the full list in `title`. */
  maxVisible?: number;
}

export function UsedByMeta({ usedBy, maxVisible }: UsedByMetaProps) {
  if (usedBy.length === 0) return <span>Unused</span>;
  const full = usedBy.join(", ");
  const truncated = maxVisible !== undefined && usedBy.length > maxVisible;
  const display = truncated
    ? `${usedBy.slice(0, maxVisible).join(", ")} +${usedBy.length - maxVisible}`
    : full;

  return (
    <span title={maxVisible !== undefined ? full : undefined}>
      Used by <span className="text-foreground">{display}</span>
    </span>
  );
}
