import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  Brain,
  Crop,
  Database,
  Download,
  FolderGit2,
  FolderOpen,
  Gauge,
  GitBranch,
  Home,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  ListTree,
  MessageSquare,
  MessageSquarePlus,
  Moon,
  Network,
  Package,
  Plug,
  ScrollText,
  Search,
  Server,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Store,
  Sun,
  UserCircle,
  Users,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import { cn } from "@design-system/ui";

import { useChatSelection } from "../lib/app-chat-selection";
import { startElementCapture } from "../lib/element-capture";
import { useExpertMode } from "../lib/expert-mode";
import { useFocusTrap } from "../lib/focus";
import { getLocalApps, savedLocalApps } from "../lib/home-apps";
import { usePwaInstall } from "../lib/pwa";
import { useTheme } from "../lib/theme";

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  keywords?: string;
  run: () => void;
}

export function CommandPalette() {
  const navigate = useNavigate();
  const { newConversation } = useChatSelection();
  const expertMode = useExpertMode();
  const { preference: themePref, setPreference: setThemePref } = useTheme();
  const pwa = usePwaInstall();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const [saved] = useState(() => savedLocalApps());
  const localAppsQuery = useQuery({
    queryKey: ["home-apps", "local"],
    queryFn: ({ signal }) => getLocalApps(signal),
    enabled: open,
    staleTime: 30_000,
    retry: false,
    initialData: saved?.data,
    initialDataUpdatedAt: saved?.savedAt,
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.code === "KeyK"
      ) {
        // Don't hijack Cmd+K when an editable page-local input already handled it or inside Monaco/CodeEditor.
        const target = event.target;
        if (target instanceof Element && target.closest("[data-cmdk-ignore]")) return;
        event.preventDefault();
        setOpen((prev) => {
          if (!prev) {
            setQuery("");
            setCursor(0);
          }
          return !prev;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const dialogRef = useRef<HTMLDivElement>(null);
  const skipRestoreFocusRef = useRef(false);

  useFocusTrap(dialogRef, open, {
    initialFocusRef: inputRef,
    shouldRestoreFocus: () => !skipRestoreFocusRef.current,
  });

  useEffect(() => {
    if (open) skipRestoreFocusRef.current = false;
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const go = (to: string) => {
      skipRestoreFocusRef.current = true;
      setOpen(false);
      navigate(to);
    };

    const list: PaletteItem[] = [
      {
        id: "action:new-chat",
        group: "Actions",
        label: "New chat",
        hint: "Start a fresh conversation with an agent",
        icon: MessageSquarePlus,
        keywords: "conversation talk message",
        run: () => {
          skipRestoreFocusRef.current = true;
          setOpen(false);
          newConversation();
        },
      },
      {
        id: "action:capture-element",
        group: "Actions",
        label: "Capture element screenshot",
        hint: "Select an element or drag an area, create a task or send to chat (⇧⌘E)",
        icon: Crop,
        keywords: "screenshot capture element crop snap copy image chat task",
        run: () => {
          setOpen(false);
          requestAnimationFrame(() => void startElementCapture("element"));
        },
      },
      {
        id: "action:capture-area",
        group: "Actions",
        label: "Capture area screenshot",
        hint: "Drag to select any portion of the page, create a task or send to chat",
        icon: Crop,
        keywords: "screenshot capture area region portion selection drag crop snap",
        run: () => {
          setOpen(false);
          requestAnimationFrame(() => void startElementCapture("area"));
        },
      },
      {
        id: "nav:home",
        group: "Navigate",
        label: "Home",
        hint: "Desktop apps and shortcuts",
        icon: Home,
        run: () => go("/"),
      },
      {
        id: "nav:chats",
        group: "Navigate",
        label: "Chats",
        hint: "Agent conversations and rooms",
        icon: MessageSquare,
        run: () => go("/chats"),
      },
      {
        id: "nav:apps",
        group: "Navigate",
        label: "App Center",
        hint: "Manage, create, archive, and transfer dashboards",
        icon: LayoutGrid,
        keywords: "dashboards",
        run: () => go("/apps"),
      },
      {
        id: "nav:tasks",
        group: "Navigate",
        label: "Tasks",
        hint: "Task tree and kanban board across projects",
        icon: ListTree,
        run: () => go("/tasks"),
      },
      {
        id: "nav:knowledge",
        group: "Navigate",
        label: "Knowledge",
        hint: "Notes searched by meaning and similarity map",
        icon: BookOpen,
        run: () => go("/knowledge"),
      },
      {
        id: "nav:files",
        group: "Navigate",
        label: "Files",
        hint: "Browse and edit ADI store files",
        icon: FolderOpen,
        run: () => go("/files"),
      },
      {
        id: "nav:analytics",
        group: "Navigate",
        label: "Analytics",
        hint: "Agent runs, token usage, and weekly timeline",
        icon: BarChart3,
        run: () => go("/analytics"),
      },
      {
        id: "nav:live-graph",
        group: "Navigate",
        label: "Live graph",
        hint: "Who started what: conversation causality canvas",
        icon: Share2,
        keywords: "causality graph tree agents",
        run: () => go("/live-graph"),
      },
      {
        id: "nav:events",
        group: "Navigate",
        label: "Event log",
        hint: "Diagnostics and browser/process log",
        icon: ScrollText,
        run: () => go("/events"),
      },
      {
        id: "nav:marketplace",
        group: "Navigate",
        label: "Marketplace",
        hint: "Discover and install ADI apps and bundles",
        icon: Store,
        run: () => go("/marketplace"),
      },
      {
        id: "nav:setup",
        group: "Navigate",
        label: "Setup wizard",
        hint: "Guided setup or reconfigure default adi-agent",
        icon: Sparkles,
        keywords: "onboarding meta reconfigure",
        run: () => go("/setup"),
      },
      // Settings sections
      {
        id: "settings:projects",
        group: "Settings",
        label: "Projects & Workspaces",
        hint: "Projects, subprojects, hooks, and workspace terminals",
        icon: FolderGit2,
        run: () => go("/settings/projects"),
      },
      {
        id: "settings:agents",
        group: "Settings",
        label: "Agents",
        hint: "Agent definitions, simulator, run limits, spawn rules",
        icon: Bot,
        run: () => go("/settings/agents"),
      },
      {
        id: "settings:triggers",
        group: "Settings",
        label: "Triggers",
        hint: "Webhooks, event triggers, background processes",
        icon: Zap,
        run: () => go("/settings/triggers"),
      },
      {
        id: "settings:workflows",
        group: "Settings",
        label: "Workflows",
        hint: "TypeScript workflows: schemas, source, runs, rewind",
        icon: Workflow,
        run: () => go("/settings/workflows"),
      },
      {
        id: "settings:tools",
        group: "Settings",
        label: "Tools (CLIs)",
        hint: "User CLI scripts agents can run",
        icon: Wrench,
        run: () => go("/settings/tools"),
      },
      {
        id: "settings:secrets",
        group: "Settings",
        label: "Secrets",
        hint: "Encrypted keys, API keys, and OAuth tokens",
        icon: KeyRound,
        run: () => go("/settings/secrets"),
      },
      {
        id: "settings:database",
        group: "Settings",
        label: "Database",
        hint: "Shared SQLite store tables, schemas, and SQL console",
        icon: Database,
        keywords: "sql sqlite",
        run: () => go("/settings/database"),
      },
      {
        id: "settings:llm-backends",
        group: "Settings",
        label: "LLM backends",
        hint: "Model providers, API keys, and fallback groups",
        icon: Brain,
        run: () => go("/settings/llm-backends"),
      },
      {
        id: "settings:embedding-backends",
        group: "Settings",
        label: "Embedding backends",
        hint: "Vector models for indexer, knowledge, and facts",
        icon: Layers,
        run: () => go("/settings/embedding-backends"),
      },
      {
        id: "settings:hive",
        group: "Settings",
        label: "Hive",
        hint: "Supervised services and .adi routing",
        icon: Server,
        run: () => go("/settings/hive"),
      },
      {
        id: "settings:ports",
        group: "Settings",
        label: "Ports manager",
        hint: "Reserved leases and live listening ports",
        icon: GitBranch,
        run: () => go("/settings/ports"),
      },
      {
        id: "settings:mesh",
        group: "Settings",
        label: "Mesh",
        hint: "Iroh mesh daemon, peers, allowed ports, forwards",
        icon: Network,
        run: () => go("/settings/mesh"),
      },
      {
        id: "settings:users",
        group: "Settings",
        label: "Users & Fleet",
        hint: "Paired devices, invites, join node, grants, unlock",
        icon: Users,
        keywords: "fleet pair device",
        run: () => go("/settings/users"),
      },
      {
        id: "settings:profile",
        group: "Settings",
        label: "Profile",
        hint: "Custom avatar, display name, and @username on this server",
        icon: UserCircle,
        keywords: "avatar username display name personalisation profile me",
        run: () => go("/settings/profile"),
      },
      {
        id: "settings:software",
        group: "Settings",
        label: "Installed software",
        hint: "Detected runtimes and CLI tools",
        icon: Package,
        run: () => go("/settings/software"),
      },
      {
        id: "settings:mcp-access",
        group: "Settings",
        label: "ChatGPT & MCP",
        hint: "External MCP client access grants",
        icon: Plug,
        run: () => go("/settings/mcp-access"),
      },
      {
        id: "settings:notifications",
        group: "Settings",
        label: "Notifications",
        hint: "Tagged in chats, started by me alerts, desktop & chime",
        icon: Bell,
        keywords: "alerts inbox mentions chime desktop dnd mute",
        run: () => go("/settings/notifications"),
      },
      {
        id: "settings:preferences",
        group: "Settings",
        label: "Preferences",
        hint: "Theme and chat timeline compaction",
        icon: SlidersHorizontal,
        run: () => go("/settings/preferences"),
      },
      {
        id: "settings:home",
        group: "Settings",
        label: "Home desktop",
        hint: "Wallpaper, icon order, and custom shortcuts",
        icon: LayoutDashboard,
        run: () => go("/settings/home"),
      },
      {
        id: "settings:usage-events",
        group: "Settings",
        label: "Usage events",
        hint: "Toggle ADI telemetry and install ID",
        icon: Activity,
        keywords: "telemetry privacy",
        run: () => go("/settings/usage-events"),
      },
      {
        id: "settings:control-panel",
        group: "Settings",
        label: "Control panel",
        hint: "System services, power, restart, updates, diagnostics",
        icon: Gauge,
        keywords: "system restart diagnose update",
        run: () => go("/settings/control-panel"),
      },
    ];

    if (themePref !== "light") {
      list.push({
        id: "theme:light",
        group: "Appearance",
        label: "Switch to Light theme",
        hint: "Appearance",
        icon: Sun,
        run: () => {
          setThemePref("light");
          setOpen(false);
        },
      });
    }
    if (themePref !== "dark") {
      list.push({
        id: "theme:dark",
        group: "Appearance",
        label: "Switch to Dark theme",
        hint: "Appearance",
        icon: Moon,
        run: () => {
          setThemePref("dark");
          setOpen(false);
        },
      });
    }
    list.push({
      id: "preferences:expert-mode",
      group: "Appearance",
      label: expertMode.enabled ? "Disable Expert mode" : "Enable Expert mode",
      hint: expertMode.enabled ? "Hide advanced controls" : "Show advanced controls",
      icon: SlidersHorizontal,
      keywords: "expert mode advanced developer timeline",
      run: () => {
        expertMode.toggle();
        setOpen(false);
      },
    });
    if (pwa.canInstall) {
      list.push({
        id: "system:install-pwa",
        group: "System",
        label: "Install ADI as an app",
        hint: "Run ADI in its own desktop window",
        icon: Download,
        run: () => {
          setOpen(false);
          void pwa.install();
        },
      });
    }

    for (const app of localAppsQuery.data ?? []) {
      list.push({
        id: `app:${app.key}`,
        group: "Apps",
        label: app.name,
        hint: app.host || app.description || app.id,
        icon: LayoutGrid,
        run: () => {
          if (app.href?.startsWith("/")) {
            skipRestoreFocusRef.current = true;
            setOpen(false);
            navigate(app.href);
          } else if (app.href) {
            setOpen(false);
            window.open(app.href, "_blank", "noopener,noreferrer");
          } else {
            skipRestoreFocusRef.current = true;
            setOpen(false);
            navigate(`/apps/${encodeURIComponent(app.id)}`);
          }
        },
      });
    }

    return list;
  }, [navigate, newConversation, expertMode, themePref, setThemePref, pwa, localAppsQuery.data]);

  const filtered = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return items;
    return items.filter((item) => {
      const hay = `${item.label} ${item.hint} ${item.group} ${item.keywords ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [items, query]);

  const clampedCursor = filtered.length > 0 ? Math.min(cursor, filtered.length - 1) : 0;

  if (!open) return null;

  return createPortal(
    <div
      data-slot="command-palette-backdrop"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-4 pt-[12vh] backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-slot="command-palette"
        className="bg-popover text-popover-foreground flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border shadow-2xl"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setOpen(false);
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            setCursor((c) => (filtered.length ? (c + 1) % filtered.length : 0));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setCursor((c) => (filtered.length ? (c - 1 + filtered.length) % filtered.length : 0));
          } else if (event.key === "Enter") {
            event.preventDefault();
            filtered[clampedCursor]?.run();
          }
        }}
      >
        <div className="flex items-center gap-2.5 border-b px-3.5 py-2.5">
          <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            placeholder="Jump to a page, setting, or app…"
            aria-label="Search commands"
            className="placeholder:text-muted-foreground w-full bg-transparent text-sm outline-none"
          />
          <kbd className="text-muted-foreground bg-muted hidden rounded px-1.5 py-0.5 font-mono text-[10px] sm:inline">
            ESC
          </kbd>
        </div>

        <div className="overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <p className="text-muted-foreground px-3 py-8 text-center text-sm">
              No matching pages or commands.
            </p>
          ) : (
            <ul role="listbox" aria-label="Commands" className="space-y-0.5">
              {filtered.map((item, idx) => {
                const Icon = item.icon;
                const active = idx === clampedCursor;
                return (
                  <li key={item.id} role="option" aria-selected={active}>
                    <button
                      type="button"
                      onMouseEnter={() => setCursor(idx)}
                      onClick={() => item.run()}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
                        active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                      )}
                    >
                      <Icon className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                      <span className="font-medium">{item.label}</span>
                      <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
                        {item.hint}
                      </span>
                      <span className="text-muted-foreground/70 shrink-0 text-[10px] font-medium uppercase">
                        {item.group}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
