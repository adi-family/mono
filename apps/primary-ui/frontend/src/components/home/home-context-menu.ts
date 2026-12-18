import type { MouseEvent as ReactMouseEvent } from "react";

import type { FreeformContextTarget } from "../FreeformContextMenu";
import type { HomeApp } from "../../lib/home-apps";
import {
  CELL_HEIGHT,
  CELL_WIDTH,
  pixelToCell,
  shortcutIdFromKey,
  type CustomAppNames,
  type CustomShortcut,
  type GridCell,
  type HomeFolder,
} from "../../lib/home-layout";

export function buildBackgroundContextTarget(
  event: ReactMouseEvent,
  canvasEl: HTMLElement | null,
  columns: number,
  offsetX: number,
): FreeformContextTarget {
  let cell: GridCell = { col: 0, row: 0 };
  const rect = canvasEl?.getBoundingClientRect();
  if (rect) {
    cell = pixelToCell(
      event.clientX - rect.left - CELL_WIDTH / 2,
      event.clientY - rect.top - CELL_HEIGHT / 2,
      columns,
      offsetX,
    );
  }
  return {
    kind: "background",
    cell,
    x: event.clientX,
    y: event.clientY,
  };
}

export function buildAppContextTarget(
  event: ReactMouseEvent,
  app: HomeApp,
  options: {
    originalNamesByKey: Map<string, string>;
    customNames: CustomAppNames;
    hiddenSet: Set<string>;
    shortcutsById: Map<string, CustomShortcut>;
    folderId?: string;
  },
): FreeformContextTarget {
  const shortcutId = shortcutIdFromKey(app.key);
  return {
    kind: "app",
    app,
    originalName: options.originalNamesByKey.get(app.key) ?? app.name,
    customName: options.customNames[app.key],
    hidden: options.hiddenSet.has(app.key),
    folderId: options.folderId,
    shortcut: shortcutId ? options.shortcutsById.get(shortcutId) : undefined,
    x: event.clientX,
    y: event.clientY,
  };
}

export function buildFolderContextTarget(
  event: ReactMouseEvent,
  folder: HomeFolder,
): FreeformContextTarget {
  return {
    kind: "folder",
    folder,
    x: event.clientX,
    y: event.clientY,
  };
}
