import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, LockKeyhole, Network } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import { useAnalyticsSource } from "../lib/analytics-source";
import { useChatFleet } from "../lib/app-chat-selection";
import { hasSource, selectedSources, sourceName } from "../lib/app-chat-sources";
import { useEventsSource } from "../lib/events-source";
import { useFilesSource } from "../lib/files-source";
import { useKnowledgeSources } from "../lib/knowledge-source";
import { useDropLinkedMachine } from "../lib/linked-machine";
import { useMarketplaceSource } from "../lib/marketplace-source";
import { useSettingsSource } from "../lib/settings-source";
import { useTasksSources } from "../lib/tasks-source";
import { useIsMobile } from "../lib/use-is-mobile";

const menuItemClass =
  "focus:bg-accent hover:bg-accent flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50 disabled:hover:bg-transparent";

/** What the machine choice drives on the current page. The chat list merges sessions from any
 * number of machines, and Home lists the apps of that same set; a marketplace, with its sources
 * and installs, is one machine's at a time, and so are a machine's settings. */
export type NodeSelection = {
  heading: string;
  label: string;
  multiple: boolean;
  /** The page shows the machine that `node` in its address names, so a pick has to take it out. A
   * chat's `node` says whose conversation is open instead, and stays. */
  followsAddress?: boolean;
  chosen: (string | undefined)[];
  isChosen: (source?: string) => boolean;
  choose: (source?: string) => void;
};

function matchesRoute(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function singleMachineSelection(
  heading: string,
  label: string,
  source: string | undefined,
  choose: (source?: string) => void,
  followsAddress?: boolean,
): NodeSelection {
  return {
    heading,
    label,
    multiple: false,
    followsAddress,
    chosen: [source],
    isChosen: (candidate) => candidate === source,
    choose,
  };
}

function multiMachineSelection(
  heading: string,
  label: string,
  sources: Parameters<typeof selectedSources>[0],
  toggle: (source?: string) => void,
): NodeSelection {
  return {
    heading,
    label,
    multiple: true,
    chosen: selectedSources(sources),
    isChosen: (source) => hasSource(sources, source),
    choose: toggle,
  };
}

function useSelection(pathname: string): NodeSelection {
  const { sources, toggleSource } = useChatFleet();
  const [analyticsSource, setAnalyticsSource] = useAnalyticsSource();
  const [eventsSource, setEventsSource] = useEventsSource();
  const [filesSource, setFilesSource] = useFilesSource();
  const [knowledgeSources, { toggle: toggleKnowledgeSource }] = useKnowledgeSources();
  const [marketplaceSource, setMarketplaceSource] = useMarketplaceSource();
  const [settingsSource, setSettingsSource] = useSettingsSource();
  const [tasksSources, { toggle: toggleTasksSource }] = useTasksSources();

  const singleRoutes: ReadonlyArray<{
    prefix: string;
    heading: string;
    label: string;
    source: string | undefined;
    choose: (source?: string) => void;
    followsAddress?: boolean;
  }> = [
    {
      prefix: "/analytics",
      heading: "Analytics on",
      label: "Analytics machine",
      source: analyticsSource,
      choose: setAnalyticsSource,
    },
    {
      prefix: "/live-graph",
      heading: "Live graph on",
      label: "Live graph machine",
      source: analyticsSource,
      choose: setAnalyticsSource,
    },
    {
      prefix: "/events",
      heading: "Event logs from",
      label: "Event log machine",
      source: eventsSource,
      choose: setEventsSource,
    },
    {
      prefix: "/files",
      heading: "Files on",
      label: "Files machine",
      source: filesSource,
      choose: setFilesSource,
      followsAddress: true,
    },
    {
      prefix: "/settings",
      heading: "Settings of",
      label: "Settings machine",
      source: settingsSource,
      choose: setSettingsSource,
    },
    {
      prefix: "/marketplace",
      heading: "Marketplace on",
      label: "Marketplace machine",
      source: marketplaceSource,
      choose: setMarketplaceSource,
    },
  ];

  const matched = singleRoutes.find((route) => matchesRoute(pathname, route.prefix));
  if (matched) {
    return singleMachineSelection(
      matched.heading,
      matched.label,
      matched.source,
      matched.choose,
      matched.followsAddress,
    );
  }

  if (matchesRoute(pathname, "/tasks")) {
    return multiMachineSelection("Tasks from", "Task sources", tasksSources, toggleTasksSource);
  }

  if (matchesRoute(pathname, "/knowledge")) {
    return multiMachineSelection(
      "Knowledge from",
      "Knowledge sources",
      knowledgeSources,
      toggleKnowledgeSource,
    );
  }

  return multiMachineSelection(
    pathname === "/" ? "Apps and sessions from" : "Sessions from",
    "Conversation sources",
    sources,
    toggleSource,
  );
}

function NodeSelectorMenu({
  anchor,
  selection,
  onClose,
  owner,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  selection: NodeSelection;
  onClose: (restoreFocus?: boolean) => void;
  owner?: string;
}) {
  const { fleetNodes, fleetLoading, fleetError } = useChatFleet();
  const dropLinkedMachine = useDropLinkedMachine();
  const element = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const role = selection.multiple ? "menuitemcheckbox" : "menuitemradio";
  const onlyLocal = selection.multiple && selection.isChosen() && selection.chosen.length === 1;
  // Chosen machines remain listed, and removable, if the fleet is offline or they were unpaired.
  const stored = selection.chosen.filter(
    (source): source is string => !!source && !fleetNodes.some((node) => node.node === source),
  );
  const pick = (source?: string) => {
    selection.choose(source);
    if (selection.followsAddress) dropLinkedMachine();
    if (!selection.multiple) onClose();
  };

  useLayoutEffect(() => {
    const bounds = anchor.current?.getBoundingClientRect();
    if (bounds) {
      const height = element.current?.getBoundingClientRect().height ?? 0;
      setPosition({
        left: Math.max(8, Math.min(bounds.left, window.innerWidth - 248)),
        top: Math.max(8, Math.min(bounds.bottom + 5, window.innerHeight - height - 8)),
      });
    }
    const selected =
      element.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
      element.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)');
    selected?.focus();
  }, [anchor]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !element.current?.contains(event.target) &&
        !anchor.current?.contains(event.target)
      )
        onClose(false);
    };
    const reposition = () => onClose(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={element}
      data-slot="node-selector-menu"
      data-node-selector-owner={owner}
      role="menu"
      aria-label={selection.label}
      className="bg-popover text-popover-foreground border-border fixed z-50 max-h-[70svh] w-60 overflow-y-auto rounded-md border p-1 shadow-md"
      style={position}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const items = [
            ...(element.current?.querySelectorAll<HTMLElement>(
              '[role^="menuitem"]:not(:disabled)',
            ) ?? []),
          ];
          const current = items.indexOf(document.activeElement as HTMLElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        } else if (event.key === "Tab") onClose();
      }}
    >
      <p className="text-muted-foreground px-2 py-1.5 text-[11px] font-medium">
        {selection.heading}
      </p>
      <button
        type="button"
        role={role}
        aria-checked={selection.isChosen()}
        title={onlyLocal ? "Keep at least one source selected." : undefined}
        className={menuItemClass}
        onClick={() => pick()}
      >
        <Check
          aria-hidden="true"
          className={cn("size-3.5 shrink-0", !selection.isChosen() && "invisible")}
        />
        This machine
      </button>
      {fleetNodes.map((node) => {
        const selected = selection.isChosen(node.node);
        return (
          <button
            key={node.node}
            type="button"
            role={role}
            aria-checked={selected}
            disabled={node.locked && !selected}
            title={
              node.locked && !selected ? "Unlock this source on the Fleet page first." : undefined
            }
            className={menuItemClass}
            onClick={() => pick(node.node)}
          >
            <Check
              aria-hidden="true"
              className={cn("size-3.5 shrink-0", !selected && "invisible")}
            />
            <span className="min-w-0 flex-1 truncate">{node.node}</span>
            {node.locked && (
              <LockKeyhole aria-hidden="true" className="text-muted-foreground size-3 shrink-0" />
            )}
          </button>
        );
      })}
      {stored.map((source) => (
        <button
          key={source}
          type="button"
          role={role}
          aria-checked="true"
          className={menuItemClass}
          onClick={() => pick(source)}
        >
          <Check aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{source}</span>
        </button>
      ))}
      {fleetLoading && (
        <p role="status" className="text-muted-foreground px-2 py-2 text-xs">
          Loading sources…
        </p>
      )}
      {fleetError && (
        <p role="alert" className="text-muted-foreground px-2 py-2 text-xs leading-relaxed">
          {fleetError}
        </p>
      )}
      {!fleetLoading && !fleetError && fleetNodes.length === 0 && (
        <p className="text-muted-foreground px-2 py-2 text-xs leading-relaxed">
          No paired nodes yet.
        </p>
      )}
      <div role="separator" className="bg-border my-1 h-px" />
      <Link
        role="menuitem"
        to="/settings/users"
        onClick={() => onClose(false)}
        className={menuItemClass}
      >
        Manage sources in Users &amp; Fleet
      </Link>
    </div>,
    document.body,
  );
}

/** Which machine the page is looking at — in every page's topbar, since it decides what the
 * page shows: whose sessions the chat lists, whose apps Home lists, whose marketplace is being
 * browsed. The topbar is hidden below the mobile breakpoint on the chat page (see index.css), so
 * `hideOnMobile` drops that copy there and `mobileOnly` renders the same control inside the chat
 * sidebar's own header. */
export const NodeSelector = memo(function NodeSelector({
  pathname = "/chats",
  mobileOnly = false,
  hideOnMobile = false,
  selection: override,
  owner,
}: {
  pathname?: string;
  mobileOnly?: boolean;
  hideOnMobile?: boolean;
  selection?: NodeSelection;
  owner?: string;
}) {
  const isMobile = useIsMobile();
  const pageSelection = useSelection(pathname);
  const selection = override ?? pageSelection;
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  // App Center manages machine filtering inline on /apps and scopes /apps/:appId to the app's own node.
  if (!override && matchesRoute(pathname, "/apps")) return null;
  if (mobileOnly ? !isMobile : isMobile && hideOnMobile) return null;

  const names = selection.chosen.map(sourceName);
  const count = names.length;
  const shared = {
    ref: anchor,
    "data-slot": "node-selector",
    "aria-label": selection.label,
    title: `${selection.heading} ${names.join(", ")}`,
    "aria-haspopup": "menu" as const,
    "aria-expanded": open,
    onClick: () => setOpen((current) => !current),
  };

  return (
    <>
      {mobileOnly ? (
        <Button
          {...shared}
          variant="ghost"
          size="icon"
          className={cn(
            "size-7 shrink-0",
            count > 1 && "w-auto min-w-7 gap-1 px-1.5",
            count > 1 || !selection.isChosen() ? "text-foreground" : "text-muted-foreground",
          )}
        >
          <Network aria-hidden="true" className="size-3.5" />
          {count > 1 && <span className="text-[10px]">{count}</span>}
        </Button>
      ) : (
        <Button
          {...shared}
          variant="ghost"
          size="sm"
          className="border-border bg-card/70 hover:border-foreground/25 hover:bg-card h-7 shrink-0 gap-1.5 rounded-md border px-2.5 text-xs"
        >
          <span aria-hidden="true" className="bg-success size-1.5 shrink-0 rounded-full" />
          <Network
            aria-hidden="true"
            strokeWidth={1.5}
            className="text-muted-foreground size-3.5"
          />
          <span className="max-w-32 truncate">{count === 1 ? names[0] : `${count} machines`}</span>
        </Button>
      )}
      {open && (
        <NodeSelectorMenu
          anchor={anchor}
          selection={selection}
          owner={owner}
          onClose={(restoreFocus = true) => {
            if (restoreFocus) anchor.current?.focus();
            setOpen(false);
          }}
        />
      )}
    </>
  );
});
