import {
  useEffect,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { EyeOff } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import type { HomeApp } from "../../lib/home-apps";
import {
  CELL_HEIGHT,
  CELL_WIDTH,
  cellToPixel,
  columnsForWidth,
  folderItemKey,
  noteSeenColumns,
  type FreeformPositions,
  type HomeFolder,
} from "../../lib/home-layout";
import { AppTile } from "./AppTile";
import { FolderTile } from "./FolderTile";
import type { DragState } from "./useHomeGridDrag";

export function HomeFreeformCanvas({
  canvasRef,
  loading,
  folders,
  desktopApps,
  appsByKey,
  hiddenSet,
  hiddenCount,
  showHidden,
  onHideHidden,
  hasBackgroundImage,
  displayPositions,
  offsetX,
  freeformHeight,
  drag,
  shouldAnimateTile,
  dropPreview,
  suppressClickKeyRef,
  onBeginDrag,
  onOpenFolder,
  onFolderContextMenu,
  onAppContextMenu,
  statusNotice,
}: {
  canvasRef: RefObject<HTMLUListElement | null>;
  loading: boolean;
  folders: HomeFolder[];
  desktopApps: HomeApp[];
  appsByKey: Map<string, HomeApp>;
  hiddenSet: Set<string>;
  hiddenCount: number;
  showHidden: boolean;
  onHideHidden: () => void;
  hasBackgroundImage: boolean;
  displayPositions: FreeformPositions;
  offsetX: number;
  freeformHeight: number;
  drag: DragState | null;
  shouldAnimateTile: boolean;
  dropPreview: { x: number; y: number } | null;
  suppressClickKeyRef: RefObject<string | null>;
  onBeginDrag: (event: ReactPointerEvent<HTMLLIElement>, itemKey: string) => void;
  onOpenFolder: (folderId: string) => void;
  onFolderContextMenu: (event: React.MouseEvent, folder: HomeFolder) => void;
  onAppContextMenu: (event: React.MouseEvent, app: HomeApp) => void;
  statusNotice: ReactNode;
}) {
  // Measured, because Home first draws with a guess at its width that can be a column too wide.
  // There are new positions whenever the number of columns changes.
  useEffect(() => {
    const width = canvasRef.current?.clientWidth;
    if (width) noteSeenColumns(columnsForWidth(width));
  }, [canvasRef, displayPositions]);

  return (
    <section aria-label="Desktop workspace" className="relative z-10 flex flex-1 flex-col">
      {showHidden && hiddenCount > 0 && (
        <div
          className="mb-2 flex items-center justify-end"
          onContextMenu={(event) => event.stopPropagation()}
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-slot="home-showing-hidden"
            className={cn(
              "text-muted-foreground hover:text-foreground h-8 gap-1.5 px-2.5 text-xs",
              hasBackgroundImage && "bg-background/75 rounded-lg shadow-xs backdrop-blur-md",
            )}
            onClick={onHideHidden}
            title="Hide hidden apps again"
          >
            <EyeOff className="size-3.5" aria-hidden="true" />
            <span>Showing {hiddenCount} hidden</span>
          </Button>
        </div>
      )}
      <div className="relative flex-1">
        {dropPreview && (
          <div
            aria-hidden="true"
            data-slot="home-drop-preview"
            className="border-ring/50 bg-muted/40 pointer-events-none absolute rounded-xl border-2 border-dashed transition-all duration-100"
            style={{
              left: dropPreview.x,
              top: dropPreview.y,
              width: CELL_WIDTH,
              height: CELL_HEIGHT,
            }}
          />
        )}
        <ul
          ref={canvasRef}
          aria-label="Applications"
          aria-busy={loading}
          data-slot="home-freeform-canvas"
          className="relative w-full"
          style={{ minHeight: freeformHeight }}
        >
          {folders.map((folder) => {
            const itemKey = folderItemKey(folder.id);
            const cell = displayPositions[itemKey] ?? { col: 0, row: 0 };
            const { x, y } = cellToPixel(cell, offsetX);
            const isDragging = drag?.key === itemKey && drag.moved;
            const left = isDragging ? drag.originX + drag.dx : x;
            const top = isDragging ? drag.originY + drag.dy : y;
            const folderApps = folder.appKeys.flatMap((key) => {
              if (!showHidden && hiddenSet.has(key)) return [];
              const match = appsByKey.get(key);
              return match ? [match] : [];
            });
            return (
              <li
                key={itemKey}
                data-col={cell.col}
                data-row={cell.row}
                data-slot="home-freeform-folder"
                onPointerDown={(event) => onBeginDrag(event, itemKey)}
                className={cn(
                  "absolute",
                  isDragging
                    ? "z-30 scale-[1.03]"
                    : shouldAnimateTile
                      ? "z-10 transition-[left,top] duration-150 ease-out"
                      : "z-10",
                )}
                style={{
                  left,
                  top,
                  width: CELL_WIDTH,
                  height: CELL_HEIGHT,
                }}
              >
                <FolderTile
                  folder={folder}
                  apps={folderApps}
                  dragging={isDragging}
                  dropTarget={drag?.hoverFolderId === folder.id}
                  overBackground={hasBackgroundImage}
                  onOpen={() => onOpenFolder(folder.id)}
                  onContextMenu={(event) => onFolderContextMenu(event, folder)}
                  onClickCapture={(event) => {
                    if (suppressClickKeyRef.current === itemKey) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                />
              </li>
            );
          })}
          {desktopApps.map((app) => {
            const cell = displayPositions[app.key] ?? { col: 0, row: 0 };
            const { x, y } = cellToPixel(cell, offsetX);
            const isDragging = drag?.key === app.key && drag.moved;
            const left = isDragging ? drag.originX + drag.dx : x;
            const top = isDragging ? drag.originY + drag.dy : y;
            const isHidden = hiddenSet.has(app.key);
            return (
              <li
                key={app.key}
                data-source={app.source}
                data-col={cell.col}
                data-row={cell.row}
                data-hidden={isHidden ? "true" : undefined}
                data-slot="home-freeform-item"
                onPointerDown={(event) => onBeginDrag(event, app.key)}
                className={cn(
                  "absolute",
                  isDragging
                    ? "z-30 scale-[1.03]"
                    : shouldAnimateTile
                      ? "z-10 transition-[left,top] duration-150 ease-out"
                      : "z-10",
                )}
                style={{
                  left,
                  top,
                  width: CELL_WIDTH,
                  height: CELL_HEIGHT,
                }}
              >
                <AppTile
                  app={app}
                  freeform
                  dragging={isDragging}
                  hidden={isHidden}
                  overBackground={hasBackgroundImage}
                  folderPreparing={drag?.dwellAppKey === app.key}
                  folderMergeTarget={drag?.mergeAppKey === app.key}
                  onContextMenu={(event) => onAppContextMenu(event, app)}
                  onClickCapture={(event) => {
                    if (suppressClickKeyRef.current === app.key) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                />
              </li>
            );
          })}
        </ul>
      </div>
      {statusNotice}
    </section>
  );
}
