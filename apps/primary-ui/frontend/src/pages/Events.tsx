import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  LoaderCircle,
  RefreshCw,
  ScrollText,
  Search,
  X,
} from "lucide-react";

import { Button, Card, Input, cn } from "@design-system/ui";

import { conversationAge } from "../lib/app-chat-sidebar";
import { sourceName } from "../lib/app-chat-sources";
import {
  machineLog,
  markEventsSeen,
  mergeDiagnostics,
  queryDiagnostics,
  useEventLog,
  type AppEvent,
  type AppEventLevel,
  type DiagnosticRecord,
} from "../lib/event-log";
import { useEventsSource } from "../lib/events-source";

const PAGE_SIZE = 100;

type SortColumn = "time" | "level" | "source" | "area";

const LEVELS: readonly { value: AppEventLevel | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "error", label: "Errors" },
  { value: "warning", label: "Warnings" },
  { value: "info", label: "Info" },
];

const LEVEL_RANK: Record<AppEventLevel, number> = {
  error: 3,
  warning: 2,
  info: 1,
};

const LEVEL_META: Record<
  AppEventLevel,
  { short: string; dotClass: string; textClass: string; rowClass: string }
> = {
  error: {
    short: "ERR",
    dotClass: "bg-destructive",
    textClass: "text-destructive",
    rowClass: "bg-destructive/[0.04]",
  },
  warning: {
    short: "WARN",
    dotClass: "bg-warning",
    textClass: "text-warning",
    rowClass: "",
  },
  info: {
    short: "INFO",
    dotClass: "bg-muted-foreground/60",
    textClass: "text-muted-foreground",
    rowClass: "",
  },
};

function formatCompactTime(ts: number, now: number): string {
  const date = new Date(ts);
  const current = new Date(now);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  const s = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  if (sameDay) return `${h}:${m}:${s}.${ms}`;
  const mon = date.toLocaleString("en-US", { month: "short" });
  const day = String(date.getDate()).padStart(2, "0");
  return `${mon} ${day} ${h}:${m}:${s}`;
}

function SortHeader({
  label,
  column,
  active,
  desc,
  onSort,
  className,
}: {
  label: string;
  column: SortColumn;
  active: boolean;
  desc: boolean;
  onSort: (column: SortColumn) => void;
  className?: string;
}) {
  return (
    <th
      scope="col"
      aria-sort={active ? (desc ? "descending" : "ascending") : "none"}
      className={cn(
        "text-muted-foreground px-2.5 py-2 text-left text-[11px] font-medium tracking-wider uppercase select-none",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        className={cn(
          "flex items-center gap-1 uppercase tracking-wider transition-colors hover:text-foreground [cursor:pointer]",
          active && "text-foreground",
        )}
      >
        <span>{label}</span>
        {active &&
          (desc ? (
            <ArrowDown className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <ArrowUp className="size-3 shrink-0" aria-hidden="true" />
          ))}
      </button>
    </th>
  );
}

function CopyEventButton({ event }: { event: AppEvent }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const payload = JSON.stringify(
      {
        timestamp: new Date(event.lastSeen).toISOString(),
        level: event.level,
        machine: event.machine ?? "this-machine",
        source: event.source ?? "browser",
        area: event.area,
        message: event.message,
        count: event.count,
        ...(event.context !== undefined ? { context: event.context } : {}),
      },
      null,
      2,
    );
    void navigator.clipboard?.writeText(payload).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-6 px-2 text-[11px]"
      onClick={handleCopy}
    >
      {copied ? (
        <Check className="size-3" aria-hidden="true" />
      ) : (
        <Copy className="size-3" aria-hidden="true" />
      )}
      {copied ? "Copied" : "Copy JSON"}
    </Button>
  );
}

function EventTableRow({
  event,
  isNew,
  now,
  expanded,
  onToggle,
}: {
  event: AppEvent;
  isNew: boolean;
  now: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const meta = LEVEL_META[event.level];
  const when = new Date(event.lastSeen);
  const sourceLabel = event.source ?? "Browser";
  const machineLabel = event.machine ?? "This machine";

  return (
    <Fragment>
      <tr
        data-slot="event-log-item"
        data-level={event.level}
        data-expanded={expanded ? "true" : undefined}
        onClick={onToggle}
        className={cn(
          "hover:bg-accent/45 cursor-pointer align-middle transition-colors",
          meta.rowClass,
          expanded && "bg-accent/55",
        )}
      >
        <td className="w-7 py-1.5 pr-0 pl-2.5">
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse event details" : "Expand event details"}
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className="text-muted-foreground hover:text-foreground inline-flex size-5 items-center justify-center rounded-sm"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden="true" />
            )}
          </button>
        </td>
        <td className="w-[136px] px-2.5 py-1.5 font-mono text-[11.5px] whitespace-nowrap tabular-nums">
          <time
            dateTime={when.toISOString()}
            title={`${when.toLocaleString()} (${conversationAge(event.lastSeen, now) ?? "just now"})`}
            className="text-muted-foreground"
          >
            {formatCompactTime(event.lastSeen, now)}
          </time>
        </td>
        <td className="w-[74px] px-2.5 py-1.5 whitespace-nowrap">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 font-mono text-[11px] font-medium tracking-wide",
              meta.textClass,
            )}
          >
            <span
              aria-hidden="true"
              className={cn("size-1.5 shrink-0 rounded-full", meta.dotClass)}
            />
            {meta.short}
          </span>
        </td>
        <td
          title={sourceLabel}
          className="text-muted-foreground w-[112px] max-w-[112px] truncate px-2.5 py-1.5 font-mono text-[11.5px]"
        >
          {sourceLabel}
        </td>
        <td
          title={event.area}
          className="text-muted-foreground w-[196px] max-w-[196px] truncate px-2.5 py-1.5 font-mono text-[11.5px]"
        >
          {event.area}
        </td>
        <td className="min-w-0 px-2.5 py-1.5 pr-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="sr-only">
              {machineLabel} · {sourceLabel} · {event.area}
            </span>
            <span className="text-foreground min-w-0 flex-1 truncate font-mono text-xs">
              {event.message}
            </span>
            {event.context != null && !expanded && (
              <span className="text-muted-foreground/70 bg-muted hidden shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] sm:inline">
                JSON
              </span>
            )}
            {event.count > 1 && (
              <span
                title={`Repeated ${event.count} times since ${new Date(event.firstSeen).toLocaleString()}`}
                className="bg-secondary text-secondary-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums"
              >
                ×{event.count}
              </span>
            )}
            {isNew && (
              <span
                data-slot="event-log-new"
                className="border-border bg-muted/60 text-foreground shrink-0 rounded border px-1.5 py-0 font-mono text-[10px] font-medium"
              >
                New
              </span>
            )}
          </div>
        </td>
      </tr>
      {expanded && (
        <tr data-slot="event-log-detail" className="bg-muted/25">
          <td colSpan={6} className="px-4 py-3 sm:px-5">
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <p className="text-foreground min-w-0 flex-1 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere">
                  {event.message}
                </p>
                <CopyEventButton event={event} />
              </div>

              <dl className="border-border/70 grid grid-cols-2 gap-x-6 gap-y-1.5 border-t pt-2.5 text-xs sm:grid-cols-3 lg:grid-cols-6">
                <div>
                  <dt className="text-muted-foreground text-[10.5px] uppercase tracking-wider">
                    Timestamp
                  </dt>
                  <dd className="font-mono text-[11.5px] tabular-nums">{when.toLocaleString()}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-[10.5px] uppercase tracking-wider">
                    Age
                  </dt>
                  <dd className="text-[11.5px]">
                    {conversationAge(event.lastSeen, now) ?? "Just now"}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-[10.5px] uppercase tracking-wider">
                    Machine
                  </dt>
                  <dd className="font-mono text-[11.5px]">{machineLabel}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-[10.5px] uppercase tracking-wider">
                    Source
                  </dt>
                  <dd className="font-mono text-[11.5px]">{sourceLabel}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-[10.5px] uppercase tracking-wider">
                    Area
                  </dt>
                  <dd className="font-mono text-[11.5px] break-all">{event.area}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground text-[10.5px] uppercase tracking-wider">
                    Occurrences
                  </dt>
                  <dd className="font-mono text-[11.5px] tabular-nums">
                    {event.count}
                    {event.count > 1 && (
                      <span className="text-muted-foreground">
                        {" "}
                        (since {new Date(event.firstSeen).toLocaleTimeString()})
                      </span>
                    )}
                  </dd>
                </div>
              </dl>

              {event.context != null && (
                <div>
                  <p className="text-muted-foreground mb-1 text-[10.5px] font-medium uppercase tracking-wider">
                    Context payload
                  </p>
                  <pre className="bg-background text-foreground max-h-72 overflow-auto rounded-lg border p-3 font-mono text-[11.5px] leading-5 whitespace-pre-wrap wrap-anywhere">
                    {JSON.stringify(event.context, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function EventsView({ source }: { source?: string }) {
  const log = machineLog(useEventLog(), source);
  const machineLabel = sourceName(source);
  const [seenBefore, setSeenBefore] = useState(log.seenAt);
  const [now, setNow] = useState(Date.now);
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState<AppEventLevel | "">("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [sortColumn, setSortColumn] = useState<SortColumn>("time");
  const [sortDesc, setSortDesc] = useState(true);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [records, setRecords] = useState<DiagnosticRecord[] | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(false);
  const [revision, setRevision] = useState(0);
  const queryVersion = useRef(0);

  useEffect(() => {
    document.title = "Event log — ADI";
  }, []);

  // Opening the page marks the log read, while keeping a snapshot of `seenAt` so entries that
  // arrived since the last look stay highlighted as New during this visit; leaving marks read again.
  const initialSeenAt = log.seenAt;
  useEffect(() => {
    setSeenBefore(initialSeenAt);
    markEventsSeen(source);
    return () => markEventsSeen(source);
    // Depends on `source` alone: snapshot is taken when entering or switching machines.
  }, [source]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const version = ++queryVersion.current;
    setRecords(null);
    setLoading(true);
    setError("");
    const timer = window.setTimeout(() => {
      void queryDiagnostics(
        {
          search: search || undefined,
          level: level || undefined,
          source: sourceFilter || undefined,
          limit: PAGE_SIZE,
        },
        source,
      )
        .then((rows) => {
          if (version !== queryVersion.current) return;
          setRecords(rows);
          setMore(rows.length === PAGE_SIZE);
        })
        .catch((reason: unknown) => {
          if (version === queryVersion.current) {
            setError(reason instanceof Error ? reason.message : "Could not load stored logs.");
          }
        })
        .finally(() => {
          if (version === queryVersion.current) setLoading(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      queryVersion.current++;
    };
  }, [search, level, sourceFilter, revision, source]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const allMerged = useMemo(() => {
    const cached =
      !search && !level && !sourceFilter
        ? log.events
        : log.events.filter((e) => !e.id.startsWith("stored:"));
    return records === null
      ? log.events
      : mergeDiagnostics({ ...log, events: cached }, records, source).events;
  }, [log, records, search, level, sourceFilter, source]);

  const availableSources = useMemo(() => {
    const set = new Set<string>();
    for (const event of allMerged) {
      if (event.source) set.add(event.source);
    }
    if (sourceFilter) set.add(sourceFilter);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [allMerged, sourceFilter]);

  const events = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = allMerged.filter(
      (event) =>
        (!level || event.level === level) &&
        (!sourceFilter || (event.source ?? "") === sourceFilter) &&
        (!needle ||
          `${event.message} ${event.area} ${event.source ?? ""} ${JSON.stringify(event.context ?? "")}`
            .toLowerCase()
            .includes(needle)),
    );
    const dir = sortDesc ? -1 : 1;
    return [...filtered].sort((a, b) => {
      let cmp = 0;
      switch (sortColumn) {
        case "time":
          cmp = a.lastSeen - b.lastSeen;
          break;
        case "level":
          cmp = LEVEL_RANK[a.level] - LEVEL_RANK[b.level];
          break;
        case "source":
          cmp = (a.source ?? "Browser").localeCompare(b.source ?? "Browser");
          break;
        case "area":
          cmp = a.area.localeCompare(b.area);
          break;
      }
      return cmp !== 0 ? cmp * dir : b.lastSeen - a.lastSeen;
    });
  }, [allMerged, level, sourceFilter, search, sortColumn, sortDesc]);

  const counts = useMemo(() => {
    let errorCount = 0;
    let warningCount = 0;
    let infoCount = 0;
    for (const event of events) {
      if (event.level === "error") errorCount++;
      else if (event.level === "warning") warningCount++;
      else infoCount++;
    }
    return { errorCount, warningCount, infoCount };
  }, [events]);

  const handleSort = (column: SortColumn) => {
    if (column === sortColumn) {
      setSortDesc((d) => !d);
    } else {
      setSortColumn(column);
      setSortDesc(column === "time" || column === "level");
    }
  };

  const toggleRow = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const loadMore = async () => {
    const before = records?.at(-1)?.id;
    if (!before) return;
    const version = queryVersion.current;
    setLoading(true);
    try {
      const rows = await queryDiagnostics(
        {
          before,
          search: search || undefined,
          level: level || undefined,
          source: sourceFilter || undefined,
          limit: PAGE_SIZE,
        },
        source,
      );
      if (version !== queryVersion.current) return;
      setRecords((old) => [...(old ?? []), ...rows]);
      setMore(rows.length === PAGE_SIZE);
      setError("");
    } catch (reason) {
      if (version === queryVersion.current) setError(String(reason));
    } finally {
      if (version === queryVersion.current) setLoading(false);
    }
  };

  const hasFilters = Boolean(search || level || sourceFilter);

  return (
    <main
      data-slot="event-log"
      aria-label="Event log"
      className="mx-auto w-full max-w-[1600px] space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-xl font-semibold tracking-tight">Event log</h1>
          <p className="text-muted-foreground text-xs">
            <span className="text-foreground font-medium">{machineLabel}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          <span className="text-muted-foreground hidden items-center gap-3 pr-1 sm:inline-flex">
            <span className="inline-flex items-center gap-1.5">
              <span className="bg-destructive size-1.5 rounded-full" aria-hidden="true" />
              <span className="text-foreground font-medium">{counts.errorCount}</span> err
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="bg-warning size-1.5 rounded-full" aria-hidden="true" />
              <span className="text-foreground font-medium">{counts.warningCount}</span> warn
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="bg-muted-foreground/60 size-1.5 rounded-full" aria-hidden="true" />
              <span className="text-foreground font-medium">{counts.infoCount}</span> info
            </span>
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            disabledReason="Refreshing logs"
            onClick={() => setRevision((v) => v + 1)}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <p
          role="alert"
          className="border-destructive/30 bg-destructive/10 text-destructive rounded-lg border px-3.5 py-2 text-xs"
        >
          {error} Showing available cached entries.
        </p>
      )}

      <Card className="gap-0 overflow-hidden p-0">
        {/* Compact analytical toolbar */}
        <div className="bg-muted/20 flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="radiogroup"
              aria-label="Log severity"
              className="bg-muted inline-flex items-center rounded-md p-0.5 text-xs"
            >
              {LEVELS.map((opt) => {
                const active = level === opt.value;
                return (
                  <button
                    key={opt.label}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setLevel(opt.value)}
                    className={cn(
                      "cursor-pointer rounded px-2 py-0.5 transition-colors",
                      active
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {availableSources.length > 0 && (
              <select
                aria-label="Filter by source"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-7 rounded-md border px-2 font-mono text-xs outline-none focus-visible:ring-[3px]"
              >
                <option value="">All sources</option>
                {availableSources.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>
            )}

            {hasFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setLevel("");
                  setSourceFilter("");
                }}
                className="text-muted-foreground hover:text-foreground cursor-pointer px-1.5 text-xs underline underline-offset-4"
              >
                Reset
              </button>
            )}
          </div>

          <div className="relative w-full max-w-sm min-w-[200px] flex-1 sm:flex-initial">
            <Search
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
              aria-hidden="true"
            />
            <Input
              aria-label="Search stored logs"
              placeholder="Filter messages, areas, context…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              size="sm"
              className="pr-7 pl-8 font-mono text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch("")}
                className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer p-0.5"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Analytical log table */}
        {loading && events.length === 0 ? (
          <div
            role="status"
            className="text-muted-foreground flex items-center justify-center gap-2 px-6 py-12 text-xs"
          >
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Loading logs…
          </div>
        ) : events.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <ScrollText
              className="text-muted-foreground mx-auto mb-2.5 size-5"
              aria-hidden="true"
            />
            <p className="text-sm font-medium">Nothing to report</p>
            <p className="text-muted-foreground mx-auto mt-1 max-w-md text-xs leading-relaxed">
              No matching entries. Process and browser diagnostics are stored on the selected
              machine for up to 30 days.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table aria-label="Events" className="w-full table-fixed border-collapse text-left">
              <thead className="bg-muted/40 border-b">
                <tr>
                  <th scope="col" className="w-7 py-2 pr-0 pl-2.5">
                    <span className="sr-only">Expand</span>
                  </th>
                  <SortHeader
                    label="Time"
                    column="time"
                    active={sortColumn === "time"}
                    desc={sortDesc}
                    onSort={handleSort}
                    className="w-[136px]"
                  />
                  <SortHeader
                    label="Level"
                    column="level"
                    active={sortColumn === "level"}
                    desc={sortDesc}
                    onSort={handleSort}
                    className="w-[74px]"
                  />
                  <SortHeader
                    label="Source"
                    column="source"
                    active={sortColumn === "source"}
                    desc={sortDesc}
                    onSort={handleSort}
                    className="w-[112px]"
                  />
                  <SortHeader
                    label="Area"
                    column="area"
                    active={sortColumn === "area"}
                    desc={sortDesc}
                    onSort={handleSort}
                    className="w-[196px]"
                  />
                  <th
                    scope="col"
                    className="text-muted-foreground px-2.5 py-2 pr-3 text-left text-[11px] font-medium tracking-wider uppercase select-none"
                  >
                    Message
                  </th>
                </tr>
              </thead>
              <tbody className="divide-border/60 divide-y">
                {events.map((event) => (
                  <EventTableRow
                    key={event.id}
                    event={event}
                    isNew={event.lastSeen > seenBefore}
                    now={now}
                    expanded={expandedIds.has(event.id)}
                    onToggle={() => toggleRow(event.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Compact footer */}
        <div className="text-muted-foreground bg-muted/20 flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-xs">
          <span className="flex items-center gap-2 tabular-nums">
            <span>
              {events.length} {events.length === 1 ? "row" : "rows"}
              {expandedIds.size > 0 && ` · ${expandedIds.size} expanded`}
            </span>
            {loading && events.length > 0 && (
              <span role="status" className="inline-flex items-center gap-1">
                <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                Updating…
              </span>
            )}
          </span>
          <div className="flex items-center gap-2">
            {expandedIds.size > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-xs"
                onClick={() => setExpandedIds(new Set())}
              >
                Collapse all
              </Button>
            )}
            {more && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                disabled={loading}
                disabledReason="Loading logs"
                onClick={() => void loadMore()}
              >
                Load older
              </Button>
            )}
          </div>
        </div>
      </Card>
    </main>
  );
}

export function Events() {
  const [source] = useEventsSource();
  return <EventsView key={source ?? ""} source={source} />;
}
