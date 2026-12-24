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
export const HOME_ORDER_KEY = "adi.home-order.v1";
export const HOME_FOLDERS_KEY = "adi.home-folders.v1";
export const HOME_CUSTOM_NAMES_KEY = "adi.home-custom-names.v1";
export const HOME_HIDDEN_APPS_KEY = "adi.home-hidden-apps.v1";
export const HOME_BG_IMAGE_KEY = "adi.home-bg-image.v1";
export const HOME_CUSTOM_SHORTCUTS_KEY = "adi.home-custom-shortcuts.v1";

export type CustomAppNames = Record<string, string>;

export type CustomShortcutIconMode = "auto" | "custom";

export type CustomShortcut = {
  id: string;
  name: string;
  url: string;
  iconMode: CustomShortcutIconMode;
  customIconUrl: string | null;
};

export const SHORTCUT_KEY_PREFIX = "shortcut:";
export const shortcutItemKey = (id: string) => `${SHORTCUT_KEY_PREFIX}${id}`;
export const isShortcutItemKey = (key: string) => key.startsWith(SHORTCUT_KEY_PREFIX);
export const shortcutIdFromKey = (key: string) =>
  isShortcutItemKey(key) ? key.slice(SHORTCUT_KEY_PREFIX.length) : null;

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
 * The key of an item's cell in windows of just `columns` columns, which are too narrow for the
 * cells under the item keys. Both kinds are in one list for the sake of older versions of Home:
 * they look up item keys only, so they show the wide arrangement, and write the rest back as it was.
 */
const narrowKey = (key: string, columns: number) => `columns:${columns}:${key}`;
const NARROW_KEY_PREFIX = /^columns:\d+:/;

/**
 * How many columns each result of `resolvePositions` is for. Home passes the result on to every
 * action that places an item, but the number only to the one that moves it.
 */
const columnsOf = new WeakMap<FreeformPositions, number>();

/**
 * Resolves a unique grid cell for every visible app key.
 * Positions saved for windows of just this width come first (see `placeItems`), then the shared
 * ones are honored (clamped into available columns if the viewport narrowed);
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
  const own = keys.filter((key) => saved[narrowKey(key, cols)]);
  const others = keys.filter((key) => !saved[narrowKey(key, cols)]);

  for (const key of [...own, ...others]) {
    const pos = saved[narrowKey(key, cols)] ?? saved[key];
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

  columnsOf.set(resolved, cols);
  return resolved;
}

/**
 * Adds `cells`, set in the window that shows `resolved`, to the saved ones. Windows of all widths
 * share these as long as they fit. A narrower window shows its icons squeezed together, and sharing
 * those places would rearrange the wider ones. So with the first change there, windows of its width
 * get an arrangement of their own. They keep it even when the shared one fits again, or hiding the
 * only icon that did not fit would move all the others.
 */
export function placeItems(
  resolved: FreeformPositions,
  saved: FreeformPositions,
  cells: FreeformPositions,
  columns = columnsOf.get(resolved),
): FreeformPositions {
  const narrow =
    columns !== undefined &&
    Object.keys(resolved).some(
      (key) => saved[narrowKey(key, columns)] || saved[key]?.col >= columns,
    );
  if (!narrow) return { ...saved, ...cells };
  const next = { ...saved };
  for (const [key, cell] of Object.entries(cells)) next[narrowKey(key, columns)] = cell;
  return next;
}

/**
 * Removes the cells of `key` for windows of every width. `successor` gets each of them, unless it
 * has one for that width already.
 */
export function forgetItem(
  saved: FreeformPositions,
  key: string,
  successor?: string,
): FreeformPositions {
  const savedKeys = Object.keys(saved).filter(
    (savedKey) => savedKey.replace(NARROW_KEY_PREFIX, "") === key,
  );
  if (savedKeys.length === 0) return saved;
  const next = { ...saved };
  for (const savedKey of savedKeys) {
    delete next[savedKey];
    if (successor) next[savedKey.slice(0, -key.length) + successor] ??= saved[savedKey];
  }
  return next;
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
  return placeItems(resolved, saved, shifted, Math.max(2, columns));
}

export function gridOffsetX(canvasWidth: number, columns: number): number {
  const cols = Math.max(2, columns);
  const gridWidth = cols * CELL_WIDTH + (cols - 1) * CELL_GAP;
  return Math.max(CANVAS_PADDING, Math.floor((canvasWidth - gridWidth) / 2));
}

export function cellToPixel(cell: GridCell, offsetX = CANVAS_PADDING): { x: number; y: number } {
  return {
    x: offsetX + cell.col * (CELL_WIDTH + CELL_GAP),
    y: CANVAS_PADDING + cell.row * (CELL_HEIGHT + CELL_GAP),
  };
}

export function pixelToCell(
  x: number,
  y: number,
  columns: number,
  offsetX = CANVAS_PADDING,
): GridCell {
  const cols = Math.max(2, columns);
  const stepX = CELL_WIDTH + CELL_GAP;
  const stepY = CELL_HEIGHT + CELL_GAP;
  const col = Math.max(0, Math.min(cols - 1, Math.round((x - offsetX) / stepX)));
  const row = Math.max(0, Math.round((y - CANVAS_PADDING) / stepY));
  return { col, row };
}

export function canvasHeightFor(resolved: FreeformPositions, minRows = 1): number {
  let maxRow = Math.max(0, minRows - 1);
  for (const pos of Object.values(resolved)) {
    if (pos.row > maxRow) maxRow = pos.row;
  }
  const rowCount = maxRow + 1;
  return CANVAS_PADDING * 2 + rowCount * CELL_HEIGHT + Math.max(0, rowCount - 1) * CELL_GAP;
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

export function readCustomNames(storage: Storage | undefined = browserStorage()): CustomAppNames {
  try {
    const raw = storage?.getItem(HOME_CUSTOM_NAMES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const result: CustomAppNames = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) result[key] = trimmed;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeCustomNames(
  names: CustomAppNames,
  storage: Storage | undefined = browserStorage(),
) {
  try {
    if (Object.keys(names).length === 0) {
      storage?.removeItem(HOME_CUSTOM_NAMES_KEY);
    } else {
      storage?.setItem(HOME_CUSTOM_NAMES_KEY, JSON.stringify(names));
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function setCustomAppName(
  names: CustomAppNames,
  appKey: string,
  customName: string,
  defaultName?: string,
): CustomAppNames {
  const trimmed = customName.trim();
  const next = { ...names };
  if (!trimmed || (defaultName !== undefined && trimmed === defaultName.trim())) {
    delete next[appKey];
  } else {
    next[appKey] = trimmed;
  }
  return next;
}

export function readHiddenApps(storage: Storage | undefined = browserStorage()): string[] {
  try {
    const raw = storage?.getItem(HOME_HIDDEN_APPS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function writeHiddenApps(
  keys: readonly string[],
  storage: Storage | undefined = browserStorage(),
) {
  try {
    if (keys.length === 0) {
      storage?.removeItem(HOME_HIDDEN_APPS_KEY);
    } else {
      storage?.setItem(HOME_HIDDEN_APPS_KEY, JSON.stringify(keys));
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function hideAppKey(hidden: readonly string[], appKey: string): string[] {
  if (!appKey || hidden.includes(appKey)) return [...hidden];
  return [...hidden, appKey];
}

export function unhideAppKey(hidden: readonly string[], appKey: string): string[] {
  return hidden.filter((key) => key !== appKey);
}

export function validateBackgroundImage(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
}

export function readBackgroundImage(
  storage: Storage | undefined = browserStorage(),
): string | null {
  try {
    const raw = storage?.getItem(HOME_BG_IMAGE_KEY);
    if (!raw) return null;
    return validateBackgroundImage(raw);
  } catch {
    return null;
  }
}

export function writeBackgroundImage(
  imageUrl: string | null,
  storage: Storage | undefined = browserStorage(),
): { ok: boolean; error?: string } {
  try {
    if (!imageUrl) {
      storage?.removeItem(HOME_BG_IMAGE_KEY);
      return { ok: true };
    }
    const valid = validateBackgroundImage(imageUrl);
    if (!valid) {
      return { ok: false, error: "Enter a valid http(s) image URL or choose an image file." };
    }
    storage?.setItem(HOME_BG_IMAGE_KEY, valid);
    return { ok: true };
  } catch {
    return {
      ok: false,
      error: "Could not save this image in browser storage. Try a smaller image or an image URL.",
    };
  }
}

export function readFreeformOrder(storage: Storage | undefined = browserStorage()): string[] {
  try {
    const raw = storage?.getItem(HOME_ORDER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function writeFreeformOrder(
  order: readonly string[],
  storage: Storage | undefined = browserStorage(),
) {
  try {
    if (order.length === 0) {
      storage?.removeItem(HOME_ORDER_KEY);
    } else {
      storage?.setItem(HOME_ORDER_KEY, JSON.stringify(order));
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

/**
 * Orders `keys` according to the browser-local `savedOrder` list, placing any keys present in
 * `savedOrder` first (in that exact order) followed by any newly discovered keys in their
 * original relative order.
 */
export function applyFreeformOrder(
  keys: readonly string[],
  savedOrder: readonly string[],
): string[] {
  if (savedOrder.length === 0) return [...keys];
  const rank = new Map<string, number>();
  savedOrder.forEach((key, index) => {
    if (!rank.has(key)) rank.set(key, index);
  });
  return [...keys].sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

/**
 * Returns `keys` ordered by their current visual desktop layout (row-major by saved grid
 * positions if any exist, otherwise by `savedOrder`).
 */
export function visualItemOrder(
  keys: readonly string[],
  savedOrder: readonly string[],
  savedPositions: FreeformPositions,
  columns = 8,
): string[] {
  const ordered = applyFreeformOrder(keys, savedOrder);
  if (Object.keys(savedPositions).length === 0) return ordered;
  const resolved = resolvePositions(ordered, savedPositions, columns);
  return [...ordered].sort((a, b) => {
    const pa = resolved[a];
    const pb = resolved[b];
    if (!pa && !pb) return 0;
    if (!pa) return 1;
    if (!pb) return -1;
    return pa.row !== pb.row ? pa.row - pb.row : pa.col - pb.col;
  });
}

export function reorderItemKeys(
  keys: readonly string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= keys.length ||
    toIndex >= keys.length
  ) {
    return [...keys];
  }
  const next = [...keys];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

const MAX_BG_DIMENSION = 1920;
const COMPRESS_THRESHOLD_BYTES = 350 * 1024;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image file."));
    };
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.readAsDataURL(file);
  });
}

export async function prepareBackgroundImageFile(file: File): Promise<string> {
  const raw = await readFileAsDataUrl(file);
  if (
    file.size <= COMPRESS_THRESHOLD_BYTES ||
    file.type === "image/svg+xml" ||
    file.type === "image/gif"
  ) {
    return raw;
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new window.Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Invalid image"));
      el.src = raw;
    });
    const scale = Math.min(1, MAX_BG_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return raw;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.85);
  } catch {
    return raw;
  }
}

const MAX_ICON_DIMENSION = 256;

export async function prepareShortcutIconFile(file: File): Promise<string> {
  const raw = await readFileAsDataUrl(file);
  if (file.type === "image/svg+xml" || file.type === "image/gif") {
    return raw;
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new window.Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Invalid image"));
      el.src = raw;
    });
    const scale = Math.min(1, MAX_ICON_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return raw;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } catch {
    return raw;
  }
}

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".adi") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

/**
 * Normalizes and validates a user-entered shortcut URL.
 * Accepts `http://` and `https://` URLs; if no scheme is given, prepends `http://` for local
 * hostnames (e.g. `*.adi`, `localhost`) and `https://` otherwise.
 */
export function normalizeShortcutUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) {
    return null;
  }
  const hasScheme = /^https?:\/\//i.test(trimmed);
  const guessLocal =
    !hasScheme &&
    /^(localhost|127\.|10\.|192\.168\.|[a-z0-9.-]+\.(adi|local|internal))(?::\d+)?(\/|$)/i.test(
      trimmed,
    );
  const candidate = hasScheme ? trimmed : `${guessLocal ? "http" : "https"}://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function defaultShortcutName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, "") || url;
  } catch {
    return url;
  }
}

/**
 * Returns primary and fallback icon URLs for automatic icon loading from a shortcut URL.
 */
export function autoShortcutIconUrls(url: string): {
  primary: string | null;
  fallback: string | null;
} {
  try {
    const parsed = new URL(url);
    const directFavicon = `${parsed.origin}/favicon.ico`;
    if (isLocalHostname(parsed.hostname)) {
      return { primary: directFavicon, fallback: null };
    }
    return {
      primary: `https://www.google.com/s2/favicons?sz=128&domain_url=${encodeURIComponent(parsed.origin)}`,
      fallback: directFavicon,
    };
  } catch {
    return { primary: null, fallback: null };
  }
}

export function resolveShortcutIconUrls(shortcut: CustomShortcut): {
  primary: string | null;
  fallback: string | null;
} {
  if (shortcut.iconMode === "custom" && shortcut.customIconUrl) {
    return { primary: shortcut.customIconUrl, fallback: null };
  }
  return autoShortcutIconUrls(shortcut.url);
}

export function readCustomShortcuts(
  storage: Storage | undefined = browserStorage(),
): CustomShortcut[] {
  try {
    const raw = storage?.getItem(HOME_CUSTOM_SHORTCUTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: CustomShortcut[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id || seen.has(id)) continue;
      const url = typeof row.url === "string" ? normalizeShortcutUrl(row.url) : null;
      if (!url) continue;
      seen.add(id);
      const name =
        typeof row.name === "string" && row.name.trim()
          ? row.name.trim()
          : defaultShortcutName(url);
      const customIconUrl =
        typeof row.customIconUrl === "string" ? validateBackgroundImage(row.customIconUrl) : null;
      const iconMode: CustomShortcutIconMode =
        row.iconMode === "custom" && customIconUrl ? "custom" : "auto";
      result.push({ id, name, url, iconMode, customIconUrl });
    }
    return result;
  } catch {
    return [];
  }
}

export function writeCustomShortcuts(
  shortcuts: readonly CustomShortcut[],
  storage: Storage | undefined = browserStorage(),
): { ok: boolean; error?: string } {
  try {
    if (shortcuts.length === 0) {
      storage?.removeItem(HOME_CUSTOM_SHORTCUTS_KEY);
    } else {
      storage?.setItem(HOME_CUSTOM_SHORTCUTS_KEY, JSON.stringify(shortcuts));
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      error: "Could not save custom icon in browser storage. Try a smaller image or an image URL.",
    };
  }
}

export function createCustomShortcut(
  shortcuts: readonly CustomShortcut[],
  input: {
    url: string;
    name?: string;
    iconMode?: CustomShortcutIconMode;
    customIconUrl?: string | null;
    id?: string;
  },
): { shortcuts: CustomShortcut[]; shortcut: CustomShortcut } | { error: string } {
  const url = normalizeShortcutUrl(input.url);
  if (!url) {
    return { error: "Enter a valid http(s) URL (for example, https://github.com)." };
  }
  const customIconUrl = input.customIconUrl ? validateBackgroundImage(input.customIconUrl) : null;
  if (input.iconMode === "custom" && !customIconUrl) {
    return { error: "Provide a valid custom icon URL or upload an image, or switch to Auto." };
  }
  const id =
    input.id?.trim() ||
    `shortcut-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const name = input.name?.trim() || defaultShortcutName(url);
  const iconMode: CustomShortcutIconMode =
    input.iconMode === "custom" && customIconUrl ? "custom" : "auto";
  const shortcut: CustomShortcut = { id, name, url, iconMode, customIconUrl };
  return { shortcuts: [...shortcuts, shortcut], shortcut };
}

export function updateCustomShortcut(
  shortcuts: readonly CustomShortcut[],
  shortcutId: string,
  input: {
    url: string;
    name?: string;
    iconMode?: CustomShortcutIconMode;
    customIconUrl?: string | null;
  },
): { shortcuts: CustomShortcut[] } | { error: string } {
  const url = normalizeShortcutUrl(input.url);
  if (!url) {
    return { error: "Enter a valid http(s) URL (for example, https://github.com)." };
  }
  const customIconUrl = input.customIconUrl ? validateBackgroundImage(input.customIconUrl) : null;
  if (input.iconMode === "custom" && !customIconUrl) {
    return { error: "Provide a valid custom icon URL or upload an image, or switch to Auto." };
  }
  const name = input.name?.trim() || defaultShortcutName(url);
  const iconMode: CustomShortcutIconMode =
    input.iconMode === "custom" && customIconUrl ? "custom" : "auto";
  return {
    shortcuts: shortcuts.map((item) =>
      item.id === shortcutId ? { ...item, name, url, iconMode, customIconUrl } : item,
    ),
  };
}

export function deleteCustomShortcut(
  shortcuts: readonly CustomShortcut[],
  shortcutId: string,
): CustomShortcut[] {
  return shortcuts.filter((item) => item.id !== shortcutId);
}
