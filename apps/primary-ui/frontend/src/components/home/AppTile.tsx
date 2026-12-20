import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";

import { Card, cn } from "@design-system/ui";

import { recordAppOpened } from "../../lib/app-context";
import type { HomeApp } from "../../lib/home-apps";

export function appInitials(name: string) {
  const words = name.trim().split(/\s+/);
  return (
    words.length > 1 ? `${words[0][0]}${words[words.length - 1][0]}` : name.slice(0, 2)
  ).toUpperCase();
}

export function AppTileIcon({
  name,
  icon: Icon,
  iconUrl,
  fallbackIconUrl,
  compact,
}: {
  name: string;
  icon: LucideIcon | null;
  iconUrl: string | null;
  fallbackIconUrl?: string | null;
  compact?: boolean;
}) {
  const [stage, setStage] = useState<0 | 1 | 2>(0);
  useEffect(() => {
    setStage(0);
  }, [iconUrl, fallbackIconUrl]);

  const activeUrl = stage === 0 ? iconUrl : stage === 1 ? (fallbackIconUrl ?? null) : null;

  if (activeUrl) {
    return (
      <img
        src={activeUrl}
        alt=""
        draggable={false}
        data-slot="home-app-icon"
        className={cn("size-full object-contain", compact ? "rounded-md" : "rounded-2xl")}
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setStage((current) => (current === 0 && fallbackIconUrl ? 1 : 2))}
      />
    );
  }
  if (Icon) {
    return <Icon className={compact ? "size-3.5" : "size-7"} aria-hidden="true" />;
  }
  return (
    <span
      className={cn(
        "font-semibold tracking-tight",
        compact ? "text-[9px] leading-none" : "text-lg",
      )}
      aria-hidden="true"
    >
      {appInitials(name)}
    </span>
  );
}

export function AppTile({
  app,
  freeform,
  dragging,
  folderPreparing,
  folderMergeTarget,
  hidden,
  overBackground,
  onClickCapture,
  onContextMenu,
}: {
  app: HomeApp;
  freeform?: boolean;
  dragging?: boolean;
  folderPreparing?: boolean;
  folderMergeTarget?: boolean;
  hidden?: boolean;
  overBackground?: boolean;
  onClickCapture?: (event: React.MouseEvent) => void;
  onContextMenu?: (event: React.MouseEvent) => void;
}) {
  const { name, description, source, href, notice, icon, iconUrl, fallbackIconUrl } = app;
  const label = `${name} · ${source || "This machine"}${notice ? ` · ${notice}` : ""}`;
  const content = (
    <Card
      className={cn(
        "group-hover:bg-muted/50 group-focus-visible:bg-muted/50 relative h-full items-center justify-center gap-1.5 rounded-xl border-transparent bg-transparent px-2 py-2 text-center shadow-none transition-all",
        freeform && "select-none",
        hidden && "opacity-50",
        overBackground && "group-hover:bg-background/45 group-focus-visible:bg-background/45",
        dragging &&
          "bg-background/95 border-border/80 shadow-xl ring-1 ring-ring/30 backdrop-blur-sm",
        folderPreparing && !folderMergeTarget && "bg-muted/50 ring-ring/40 ring-1",
        folderMergeTarget && "bg-muted/80 ring-ring scale-105 ring-2 shadow-md",
      )}
    >
      {folderMergeTarget && (
        <span
          data-slot="home-folder-create-badge"
          className="bg-foreground text-background pointer-events-none absolute -top-2.5 left-1/2 z-20 -translate-x-1/2 rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap shadow-sm"
        >
          New folder
        </span>
      )}
      {hidden && (
        <span
          data-slot="home-app-hidden-badge"
          className="bg-muted text-muted-foreground border-border pointer-events-none absolute top-1 right-1 z-20 rounded-full border px-1.5 py-0.2 text-[9px] font-medium"
        >
          Hidden
        </span>
      )}
      <span
        className={cn(
          "icon-glass bg-muted relative flex size-14 shrink-0 items-center justify-center rounded-2xl transition-transform",
          overBackground && "bg-background/85 backdrop-blur-xs",
          folderMergeTarget && "ring-ring/60 scale-95 ring-2 ring-offset-2 ring-offset-background",
        )}
      >
        <AppTileIcon name={name} icon={icon} iconUrl={iconUrl} fallbackIconUrl={fallbackIconUrl} />
      </span>
      <div className="w-full min-w-0">
        <h4
          className={cn(
            "truncate text-xs leading-4 font-normal",
            overBackground &&
              "bg-background/75 mx-auto w-fit max-w-full rounded px-1.5 py-0.5 backdrop-blur-xs",
          )}
        >
          {name}
        </h4>
        {notice && (
          <p className="text-muted-foreground mt-0.5 truncate text-[11px] leading-4">{notice}</p>
        )}
      </div>
    </Card>
  );
  const className = cn(
    "group focus-visible:ring-ring block h-full rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
    freeform && (dragging ? "cursor-grabbing" : "cursor-grab"),
  );
  const props = {
    "aria-label": label,
    title: [name, description, source || "This machine", notice].filter(Boolean).join("\n"),
    className,
    draggable: freeform ? false : undefined,
    onClickCapture,
    onContextMenu,
  };

  const onOpenApp = () => recordAppOpened(app.key);
  const onAuxOpenApp = (event: React.MouseEvent) => {
    if (event.button === 1) recordAppOpened(app.key);
  };

  if (!href) {
    return (
      <div {...props} data-slot="home-app-unavailable">
        {content}
      </div>
    );
  }
  if (href.startsWith("/")) {
    return (
      <Link
        {...props}
        data-slot="home-app-link"
        to={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onOpenApp}
        onAuxClick={onAuxOpenApp}
      >
        {content}
      </Link>
    );
  }
  return (
    <a
      {...props}
      data-slot="home-app-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onOpenApp}
      onAuxClick={onAuxOpenApp}
    >
      {content}
    </a>
  );
}
