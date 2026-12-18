import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import {
  CELL_HEIGHT,
  CELL_WIDTH,
  cellToPixel,
  folderIdFromKey,
  isFolderItemKey,
  pixelToCell,
  shiftItemsForTarget,
  type FreeformPositions,
  type GridCell,
  type HomeMode,
} from "../../lib/home-layout";

export type DragState = {
  key: string;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
  dx: number;
  dy: number;
  moved: boolean;
  targetCell: GridCell;
  hoverFolderId: string | null;
  dwellAppKey: string | null;
  mergeAppKey: string | null;
  previewPositions: FreeformPositions;
};

const DRAG_THRESHOLD_PX = 6;
const LONG_HOVER_FOLDER_MS = 450;
const CENTER_ZONE_RATIO = 0.58;

export function useHomeGridDrag({
  mode,
  resolvedPositions,
  columns,
  offsetX,
  onClearContextMenu,
  onAddAppToFolder,
  onCreateFolderFromApps,
  onMoveItemToCell,
}: {
  mode: HomeMode;
  resolvedPositions: FreeformPositions;
  columns: number;
  offsetX: number;
  onClearContextMenu: () => void;
  onAddAppToFolder: (folderId: string, appKey: string) => void;
  onCreateFolderFromApps: (targetAppKey: string, draggedAppKey: string, cell: GridCell) => void;
  onMoveItemToCell: (itemKey: string, col: number, row: number) => void;
}) {
  const [animateDrop, setAnimateDrop] = useState(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const suppressClickKeyRef = useRef<string | null>(null);

  function findItemAtCell(cell: GridCell, excludeKey: string): string | null {
    for (const [itemKey, pos] of Object.entries(resolvedPositions)) {
      if (itemKey === excludeKey) continue;
      if (pos.col === cell.col && pos.row === cell.row) {
        return itemKey;
      }
    }
    return null;
  }

  function beginDrag(event: ReactPointerEvent<HTMLLIElement>, itemKey: string) {
    if (mode !== "freeform" || event.button !== 0) return;
    onClearContextMenu();
    const cell = resolvedPositions[itemKey];
    if (!cell) return;
    const { x, y } = cellToPixel(cell, offsetX);
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const draggingFolder = isFolderItemKey(itemKey);
    let moved = false;
    let latestTarget = cell;
    let latestHoverFolderId: string | null = null;
    let currentDwellKey: string | null = null;
    let currentMergeKey: string | null = null;
    let dwellTimer: number | null = null;

    const clearDwell = () => {
      if (dwellTimer !== null) {
        window.clearTimeout(dwellTimer);
        dwellTimer = null;
      }
      currentDwellKey = null;
      currentMergeKey = null;
    };

    const handleMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      moved = true;

      const dragX = x + dx;
      const dragY = y + dy;
      latestTarget = pixelToCell(dragX, dragY, columns, offsetX);
      const targetPixel = cellToPixel(latestTarget, offsetX);
      const relX = Math.abs(dragX - targetPixel.x) / (CELL_WIDTH / 2);
      const relY = Math.abs(dragY - targetPixel.y) / (CELL_HEIGHT / 2);
      const inCenterZone = relX <= CENTER_ZONE_RATIO && relY <= CENTER_ZONE_RATIO;
      const occupantKey = findItemAtCell(latestTarget, itemKey);

      let previewPositions: FreeformPositions = resolvedPositions;

      if (!draggingFolder && occupantKey && isFolderItemKey(occupantKey) && inCenterZone) {
        clearDwell();
        latestHoverFolderId = folderIdFromKey(occupantKey);
      } else if (!draggingFolder && occupantKey && !isFolderItemKey(occupantKey) && inCenterZone) {
        latestHoverFolderId = null;
        if (currentDwellKey !== occupantKey) {
          clearDwell();
          currentDwellKey = occupantKey;
          const hoveredApp = occupantKey;
          dwellTimer = window.setTimeout(() => {
            dwellTimer = null;
            if (currentDwellKey !== hoveredApp) return;
            currentMergeKey = hoveredApp;
            setDrag((prev) =>
              prev && prev.key === itemKey && prev.dwellAppKey === hoveredApp
                ? { ...prev, mergeAppKey: hoveredApp }
                : prev,
            );
          }, LONG_HOVER_FOLDER_MS);
        }
      } else {
        clearDwell();
        latestHoverFolderId = null;
        previewPositions = shiftItemsForTarget(
          resolvedPositions,
          itemKey,
          latestTarget.col,
          latestTarget.row,
          columns,
        );
      }

      setDrag({
        key: itemKey,
        startClientX,
        startClientY,
        originX: x,
        originY: y,
        dx,
        dy,
        moved: true,
        targetCell: latestTarget,
        hoverFolderId: latestHoverFolderId,
        dwellAppKey: currentDwellKey,
        mergeAppKey: currentMergeKey,
        previewPositions,
      });
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      const mergeTarget = currentMergeKey;
      clearDwell();
      setDrag(null);
      if (moved) {
        suppressClickKeyRef.current = itemKey;
        window.setTimeout(() => {
          if (suppressClickKeyRef.current === itemKey) suppressClickKeyRef.current = null;
        }, 0);
        if (commit) {
          setAnimateDrop(true);
          window.setTimeout(() => setAnimateDrop(false), 180);
          if (latestHoverFolderId && !draggingFolder) {
            onAddAppToFolder(latestHoverFolderId, itemKey);
          } else if (mergeTarget && !draggingFolder) {
            onCreateFolderFromApps(mergeTarget, itemKey, latestTarget);
          } else {
            onMoveItemToCell(itemKey, latestTarget.col, latestTarget.row);
          }
        }
      }
    };

    const handleUp = () => finish(true);
    const handleCancel = () => finish(false);

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
  }

  const shouldAnimateTile = Boolean(drag?.moved || animateDrop);
  const dropPreview =
    drag?.moved && !drag.hoverFolderId && !drag.dwellAppKey
      ? cellToPixel(drag.targetCell, offsetX)
      : null;

  return {
    drag,
    shouldAnimateTile,
    dropPreview,
    suppressClickKeyRef,
    beginDrag,
  };
}
