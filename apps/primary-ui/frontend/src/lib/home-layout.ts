import { browserStorage } from "./saved-results";

export type HomeMode = "freeform" | "strict";

export type GridCell = {
  col: number;
  row: number;
};

export type FreeformPositions = Record<string, GridCell>;

export type HomeFolder = {
  id: string;
  name: string;
  appKeys: string[];
};

export const HOME_MODE_KEY = "adi.home-mode.v1";
export const HOME_LAYOUT_KEY = "adi.home-layout.v1";
export const HOME_FOLDERS_KEY = "adi.home-folders.v1";

export const FOLDER_KEY_PREFIX = "folder:";
export const folderItemKey = (id: string) => `${FOLDER_KEY_PREFIX}${id}`;
export const isFolderItemKey = (key: string) => key.startsWith(FOLDER_KEY_PREFIX);
export const folderIdFromKey = (key: string) =>
  isFolderItemKey(key) ? key.slice(FOLDER_KEY_PREFIX.length) : null;

export const CELL_WIDTH = 108;
export const CELL_HEIGHT = 96;
export const CELL_GAP = 8;
export const CANVAS_PADDING = 8;

const cellKey = (col: number, row: number) => `${col},${row}`;
const cellIndex = (cell: GridCell, columns: number) => cell.row * columns + cell.col;
const indexToCell = (index: number, columns: number): GridCell => ({
  col: index % columns,
  row: Math.floor(index / columns),
});

export function readHomeMode(storage: Storage | undefined = browserStorage()): HomeMode {
  try {
    return storage?.getItem(HOME_MODE_KEY) === "strict" ? "strict" : "freeform";
  } catch {
    return "freeform";
  }
}

export function writeHomeMode(mode: HomeMode, storage: Storage | undefined = browserStorage()) {
  try {
    storage?.setItem(HOME_MODE_KEY, mode);
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

function isValidCell(value: unknown): value is GridCell {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.col === "number" &&
    Number.isInteger(candidate.col) &&
    candidate.col >= 0 &&
    typeof candidate.row === "number" &&
    Number.isInteger(candidate.row) &&
    candidate.row >= 0
  );
}

export function readFreeformPositions(
  storage: Storage | undefined = browserStorage(),
): FreeformPositions {
  try {
    const raw = storage?.getItem(HOME_LAYOUT_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: FreeformPositions = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidCell(value)) {
        result[key] = { col: value.col, row: value.row };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeFreeformPositions(
  positions: FreeformPositions,
  storage: Storage | undefined = browserStorage(),
) {
  try {
    if (Object.keys(positions).length === 0) {
      storage?.removeItem(HOME_LAYOUT_KEY);
    } else {
      storage?.setItem(HOME_LAYOUT_KEY, JSON.stringify(positions));
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function columnsForWidth(width: number): number {
  const usable = Math.max(0, width - CANVAS_PADDING * 2 + CELL_GAP);
  return Math.max(2, Math.floor(usable / (CELL_WIDTH + CELL_GAP)));
}

function nextFreeCell(occupied: Set<string>, columns: number, startRow = 0): GridCell {
  for (let row = Math.max(0, startRow); ; row++) {
    for (let col = 0; col < columns; col++) {
      if (!occupied.has(cellKey(col, row))) {
        return { col, row };
      }
    }
  }
}

/**
 * Resolves a unique grid cell for every visible app key.
 * Saved positions are honored (clamped into available columns if the viewport narrowed);
 * newly discovered apps fill the first open slots from top-left.
 */
export function resolvePositions(
  keys: readonly string[],
  saved: FreeformPositions,
  columns: number,
): FreeformPositions {
  const cols = Math.max(2, columns);
  const resolved: FreeformPositions = {};
  const occupied = new Set<string>();
  const unplaced: string[] = [];

  for (const key of keys) {
    const pos = saved[key];
    if (!pos) {
      unplaced.push(key);
      continue;
    }
    const clampedCol = Math.min(pos.col, cols - 1);
    const preferredKey = cellKey(clampedCol, pos.row);
    if (!occupied.has(preferredKey)) {
      resolved[key] = { col: clampedCol, row: pos.row };
      occupied.add(preferredKey);
    } else {
      const fallback = nextFreeCell(occupied, cols, pos.row);
      resolved[key] = fallback;
      occupied.add(cellKey(fallback.col, fallback.row));
    }
  }

  for (const key of unplaced) {
    const slot = nextFreeCell(occupied, cols);
    resolved[key] = slot;
    occupied.add(cellKey(slot.col, slot.row));
  }

  return resolved;
}

/**
 * iOS-style live reflow: moves `draggedKey` to `(targetCol, targetRow)` and smoothly shifts
 * any contiguous chain of occupying items toward the nearest free slot (preferring the
 * direction of `draggedKey`'s vacated origin cell). Empty target cells leave all other items
 * untouched so freeform gaps are preserved.
 */
export function shiftItemsForTarget(
  resolved: FreeformPositions,
  draggedKey: string,
  targetCol: number,
  targetRow: number,
  columns: number,
): FreeformPositions {
  const cols = Math.max(2, columns);
  const col = Math.max(0, Math.min(cols - 1, Math.round(targetCol)));
  const row = Math.max(0, Math.round(targetRow));
  const origin = resolved[draggedKey];
  if (!origin) return resolved;
  if (origin.col === col && origin.row === row) return resolved;

  const byIndex = new Map<number, string>();
  for (const [key, pos] of Object.entries(resolved)) {
    if (key === draggedKey) continue;
    byIndex.set(cellIndex(pos, cols), key);
  }

  const originIdx = cellIndex(origin, cols);
  const targetIdx = cellIndex({ col, row }, cols);

  if (!byIndex.has(targetIdx)) {
    return { ...resolved, [draggedKey]: { col, row } };
  }

  const findEmpty = (from: number, step: -1 | 1): number | null => {
    for (let idx = from + step; idx >= 0; idx += step) {
      if (!byIndex.has(idx)) return idx;
    }
    return null;
  };

  const preferredStep: -1 | 1 = originIdx < targetIdx ? -1 : 1;
  let step: -1 | 1 = preferredStep;
  let emptyIdx = findEmpty(targetIdx, step);
  if (emptyIdx === null) {
    step = preferredStep === -1 ? 1 : -1;
    emptyIdx = findEmpty(targetIdx, step);
  }

  const next: FreeformPositions = { ...resolved };
  if (emptyIdx !== null) {
    // Walk backward from the empty slot to targetIdx, shifting each item 1 slot toward emptyIdx.
    for (let idx = emptyIdx; idx !== targetIdx; idx -= step) {
      const prevIdx = idx - step;
      const movingKey = byIndex.get(prevIdx);
      if (movingKey) {
        next[movingKey] = indexToCell(idx, cols);
      }
    }
  }
  next[draggedKey] = { col, row };
  return next;
}

/**
 * Moves `draggedKey` to `(targetCol, targetRow)` using iOS-style shifting and returns the
 * updated persisted positions map.
 */
export function moveAppToCell(
  resolved: FreeformPositions,
  saved: FreeformPositions,
  draggedKey: string,
  targetCol: number,
  targetRow: number,
  columns: number,
): FreeformPositions {
  const shifted = shiftItemsForTarget(resolved, draggedKey, targetCol, targetRow, columns);
  if (shifted === resolved) return saved;
  return { ...saved, ...shifted };
}

export function cellToPixel(cell: GridCell): { x: number; y: number } {
  return {
    x: CANVAS_PADDING + cell.col * (CELL_WIDTH + CELL_GAP),
    y: CANVAS_PADDING + cell.row * (CELL_HEIGHT + CELL_GAP),
  };
}

export function pixelToCell(x: number, y: number, columns: number): GridCell {
  const cols = Math.max(2, columns);
  const stepX = CELL_WIDTH + CELL_GAP;
  const stepY = CELL_HEIGHT + CELL_GAP;
  const col = Math.max(0, Math.min(cols - 1, Math.round((x - CANVAS_PADDING) / stepX)));
  const row = Math.max(0, Math.round((y - CANVAS_PADDING) / stepY));
  return { col, row };
}

export function canvasHeightFor(resolved: FreeformPositions, minRows = 4): number {
  let maxRow = minRows - 1;
  for (const pos of Object.values(resolved)) {
    if (pos.row > maxRow) maxRow = pos.row;
  }
  return CANVAS_PADDING * 2 + (maxRow + 1) * (CELL_HEIGHT + CELL_GAP) + CELL_HEIGHT;
}

export function readFreeformFolders(storage: Storage | undefined = browserStorage()): HomeFolder[] {
  try {
    const raw = storage?.getItem(HOME_FOLDERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seenIds = new Set<string>();
    const seenApps = new Set<string>();
    const folders: HomeFolder[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : "New folder";
      const appKeys: string[] = [];
      if (Array.isArray(row.appKeys)) {
        for (const key of row.appKeys) {
          if (typeof key === "string" && key && !seenApps.has(key)) {
            seenApps.add(key);
            appKeys.push(key);
          }
        }
      }
      folders.push({ id, name, appKeys });
    }
    return folders;
  } catch {
    return [];
  }
}

export function writeFreeformFolders(
  folders: HomeFolder[],
  storage: Storage | undefined = browserStorage(),
) {
  try {
    if (folders.length === 0) {
      storage?.removeItem(HOME_FOLDERS_KEY);
    } else {
      storage?.setItem(HOME_FOLDERS_KEY, JSON.stringify(folders));
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function createFolder(
  folders: readonly HomeFolder[],
  name = "New folder",
  id = `folder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  appKeys: readonly string[] = [],
): { folders: HomeFolder[]; folder: HomeFolder } {
  const trimmed = name.trim() || "New folder";
  const initialKeys = [...new Set(appKeys.filter(Boolean))];
  const claimed = new Set(initialKeys);
  const cleaned = folders.map((existing) => ({
    ...existing,
    appKeys: existing.appKeys.filter((key) => !claimed.has(key)),
  }));
  const folder: HomeFolder = { id, name: trimmed, appKeys: initialKeys };
  return { folders: [...cleaned, folder], folder };
}

export function renameFolder(
  folders: readonly HomeFolder[],
  folderId: string,
  name: string,
): HomeFolder[] {
  const trimmed = name.trim();
  if (!trimmed) return [...folders];
  return folders.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed } : folder));
}

export function deleteFolder(folders: readonly HomeFolder[], folderId: string): HomeFolder[] {
  return folders.filter((folder) => folder.id !== folderId);
}

export function addAppToFolder(
  folders: readonly HomeFolder[],
  folderId: string,
  appKey: string,
): HomeFolder[] {
  if (!folders.some((folder) => folder.id === folderId)) return [...folders];
  return folders.map((folder) => {
    const without = folder.appKeys.filter((key) => key !== appKey);
    if (folder.id !== folderId)
      return without.length === folder.appKeys.length ? folder : { ...folder, appKeys: without };
    return { ...folder, appKeys: [...without, appKey] };
  });
}

export function removeAppFromFolder(
  folders: readonly HomeFolder[],
  folderId: string,
  appKey: string,
): HomeFolder[] {
  return folders.map((folder) =>
    folder.id === folderId
      ? { ...folder, appKeys: folder.appKeys.filter((key) => key !== appKey) }
      : folder,
  );
}
