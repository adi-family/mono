import { Folder } from "lucide-react";

import { Card, cn } from "@design-system/ui";

import type { HomeApp } from "../../lib/home-apps";
import type { HomeFolder } from "../../lib/home-layout";
import { AppTileIcon } from "./AppTile";

export function FolderTile({
  folder,
  apps,
  dragging,
  dropTarget,
  overBackground,
  onOpen,
  onClickCapture,
  onContextMenu,
}: {
  folder: HomeFolder;
  apps: HomeApp[];
  dragging?: boolean;
  dropTarget?: boolean;
  overBackground?: boolean;
  onOpen: () => void;
  onClickCapture?: (event: React.MouseEvent) => void;
  onContextMenu?: (event: React.MouseEvent) => void;
}) {
  const previewApps = apps.slice(0, 4);
  const countLabel =
    apps.length === 0 ? "Empty" : `${apps.length} ${apps.length === 1 ? "app" : "apps"}`;

  return (
    <button
      type="button"
      data-slot="home-folder-tile"
      data-folder-id={folder.id}
      aria-label={`${folder.name} folder · ${countLabel}`}
      title={`${folder.name}\n${countLabel}`}
      draggable={false}
      onClick={onOpen}
      onClickCapture={onClickCapture}
      onContextMenu={onContextMenu}
      className={cn(
        "group focus-visible:ring-ring block h-full w-full rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        dragging ? "cursor-grabbing" : "cursor-grab",
      )}
    >
      <Card
        className={cn(
          "group-hover:bg-muted/50 group-focus-visible:bg-muted/50 h-full items-center justify-center gap-1.5 rounded-xl border-transparent bg-transparent px-2 py-2 text-center shadow-none transition-all select-none",
          overBackground && "group-hover:bg-background/45 group-focus-visible:bg-background/45",
          dragging &&
            "bg-background/95 border-border/80 shadow-xl ring-1 ring-ring/30 backdrop-blur-sm",
          dropTarget && "bg-muted/70 ring-ring scale-105 ring-2",
        )}
      >
        <span
          className={cn(
            "icon-glass bg-muted/80 border-border/60 relative flex size-14 shrink-0 items-center justify-center rounded-2xl border p-1.5",
            overBackground && "bg-background/85 backdrop-blur-xs",
          )}
        >
          {previewApps.length > 0 ? (
            <span className="grid size-full grid-cols-2 grid-rows-2 gap-1">
              {previewApps.map((app) => (
                <span
                  key={app.key}
                  className="icon-glass icon-glass-sm bg-background/90 flex items-center justify-center overflow-hidden rounded-md"
                >
                  <AppTileIcon
                    name={app.name}
                    icon={app.icon}
                    iconUrl={app.iconUrl}
                    fallbackIconUrl={app.fallbackIconUrl}
                    compact
                  />
                </span>
              ))}
            </span>
          ) : (
            <Folder className="text-muted-foreground size-7" aria-hidden="true" />
          )}
        </span>
        <div className="w-full min-w-0">
          <h4
            className={cn(
              "truncate text-xs leading-4 font-normal",
              overBackground &&
                "bg-background/75 mx-auto w-fit max-w-full rounded px-1.5 py-0.5 backdrop-blur-xs",
            )}
          >
            {folder.name}
          </h4>
        </div>
      </Card>
    </button>
  );
}
