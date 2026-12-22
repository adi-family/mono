import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import { agentFeatureId } from "../../lib/app-chat";
import { reorderAgentKeys } from "../../lib/app-chat-sidebar";
import type { AgentDragState } from "./sidebar-utils";

interface UseAgentDragOptions {
  orderedKeysRef: RefObject<string[]>;
  query: string;
  effectiveAgentOrder: string[];
  featuredAgents: string[];
  setAgentOrder: (next: string[]) => void;
  updateFeaturedAgents: (next: string[]) => void;
  onCommitOrder?: (reorderedSubset: string[]) => void;
  folderTabRefs?: RefObject<Map<string, HTMLElement>>;
  onDropOnFolder?: (draggedKey: string, folderId: string) => void;
  onDragStart: () => void;
}

/**
 * Reorder only the keys in `reorderedSubset` in-place within `fullOrder` so dragging custom
 * chats in `project`/`machine`/`flat` mode never destroys `"agent"`-mode interleaving.
 */
export function mergeReorderedSubset(
  fullOrder: readonly string[],
  reorderedSubset: readonly string[],
): string[] {
  if (reorderedSubset.length === 0) return [...fullOrder];
  const subsetSet = new Set(reorderedSubset);
  const fullSet = new Set(fullOrder);
  const slotIndices: number[] = [];
  fullOrder.forEach((key, index) => {
    if (subsetSet.has(key)) slotIndices.push(index);
  });

  if (slotIndices.length === 0) {
    return [...reorderedSubset, ...fullOrder];
  }

  // Distribute `reorderedSubset` across the existing slots (one bucket per existing slot),
  // grouping any brand-new keys alongside their adjacent known key in `reorderedSubset`.
  const buckets: string[][] = slotIndices.map(() => []);
  let slot = 0;
  for (const key of reorderedSubset) {
    buckets[slot].push(key);
    if (fullSet.has(key) && slot + 1 < buckets.length) {
      slot += 1;
    }
  }

  const next: string[] = [];
  let bucketIdx = 0;
  for (let i = 0; i < fullOrder.length; i += 1) {
    if (subsetSet.has(fullOrder[i])) {
      next.push(...buckets[bucketIdx]);
      bucketIdx += 1;
    } else {
      next.push(fullOrder[i]);
    }
  }
  return next;
}

export function useAgentDrag({
  orderedKeysRef,
  query,
  effectiveAgentOrder,
  featuredAgents,
  setAgentOrder,
  updateFeaturedAgents,
  onCommitOrder,
  folderTabRefs,
  onDropOnFolder,
  onDragStart,
}: UseAgentDragOptions) {
  const [agentDrag, setAgentDrag] = useState<AgentDragState | null>(null);
  const [dropTargetFolderId, setDropTargetFolderId] = useState<string | null>(null);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const suppressClickKeyRef = useRef<string | null>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      activeCleanupRef.current?.();
      activeCleanupRef.current = null;
    },
    [],
  );

  function hitTestFolderTab(clientX: number, clientY: number): string | null {
    const map = folderTabRefs?.current;
    if (!map || map.size === 0) return null;
    for (const [folderId, element] of map) {
      const rect = element.getBoundingClientRect();
      if (
        clientX >= rect.left - 2 &&
        clientX <= rect.right + 2 &&
        clientY >= rect.top - 4 &&
        clientY <= rect.bottom + 4
      ) {
        return folderId;
      }
    }
    return null;
  }

  function beginAgentDrag(
    event: ReactPointerEvent<HTMLElement>,
    sectionKey: string,
    isCollapsed: boolean,
  ) {
    const keys = orderedKeysRef.current;
    const hasFolderTargets = (folderTabRefs?.current.size ?? 0) > 0;
    if (event.button !== 0 || query.trim() || (keys.length <= 1 && !hasFolderTargets)) return;
    activeCleanupRef.current?.();
    activeCleanupRef.current = null;
    onDragStart();
    const bounds = event.currentTarget.getBoundingClientRect();
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let moved = false;
    let currentOrder = [...keys];
    let hoveredFolderId: string | null = null;

    const handleMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < 6) return;
      if (!moved) {
        moved = true;
        window.getSelection()?.removeAllRanges();
      }

      const nextFolderHit = hitTestFolderTab(moveEvent.clientX, moveEvent.clientY);
      if (nextFolderHit !== hoveredFolderId) {
        hoveredFolderId = nextFolderHit;
        setDropTargetFolderId(hoveredFolderId);
      }

      if (!hoveredFolderId && currentOrder.length > 1) {
        // Reorder live whenever the pointer crosses another agent section's vertical midpoint.
        const pointerY = moveEvent.clientY;
        for (const candidateKey of currentOrder) {
          if (candidateKey === sectionKey) continue;
          const element = sectionRefs.current.get(candidateKey);
          if (!element) continue;
          const rect = element.getBoundingClientRect();
          const midY = rect.top + rect.height / 2;
          const draggedIndex = currentOrder.indexOf(sectionKey);
          const candidateIndex = currentOrder.indexOf(candidateKey);
          if (draggedIndex < candidateIndex && pointerY > midY) {
            currentOrder = reorderAgentKeys(currentOrder, sectionKey, candidateKey, "after");
            break;
          }
          if (draggedIndex > candidateIndex && pointerY < midY) {
            currentOrder = reorderAgentKeys(currentOrder, sectionKey, candidateKey, "before");
            break;
          }
        }
      }

      setAgentDrag({
        key: sectionKey,
        collapsed: isCollapsed,
        rect: {
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
        },
        dx,
        dy,
        previewOrder: currentOrder,
      });
    };

    const detachListeners = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      activeCleanupRef.current = null;
    };

    const finish = (commit: boolean) => {
      detachListeners();
      setAgentDrag(null);
      setDropTargetFolderId(null);
      if (moved) {
        suppressClickKeyRef.current = sectionKey;
        window.setTimeout(() => {
          if (suppressClickKeyRef.current === sectionKey) suppressClickKeyRef.current = null;
        }, 0);
        if (commit) {
          if (hoveredFolderId && onDropOnFolder) {
            onDropOnFolder(sectionKey, hoveredFolderId);
            return;
          }
          if (currentOrder.length <= 1) return;
          if (onCommitOrder) {
            onCommitOrder(currentOrder);
            return;
          }
          const nextOrder = mergeReorderedSubset(effectiveAgentOrder, currentOrder);
          setAgentOrder(nextOrder);
          const featuredSet = new Set(featuredAgents);
          const orderedFeaturedIds = nextOrder
            .flatMap((key) => {
              if (!key.startsWith("[")) return [];
              try {
                const parsed = JSON.parse(key) as [string, string];
                return [agentFeatureId(parsed[1], parsed[0] || undefined)];
              } catch {
                return [];
              }
            })
            .filter((id) => featuredSet.has(id));
          if (orderedFeaturedIds.length > 0) {
            const remainingFeatured = featuredAgents.filter(
              (id) => !orderedFeaturedIds.includes(id),
            );
            updateFeaturedAgents([...orderedFeaturedIds, ...remainingFeatured]);
          }
        }
      }
    };

    const handleUp = () => finish(true);
    const handleCancel = () => finish(false);

    activeCleanupRef.current = detachListeners;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
  }

  return {
    agentDrag,
    dropTargetFolderId,
    sectionRefs,
    suppressClickKeyRef,
    beginAgentDrag,
  };
}
