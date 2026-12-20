import { useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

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
  onDragStart: () => void;
}

export function useAgentDrag({
  orderedKeysRef,
  query,
  effectiveAgentOrder,
  featuredAgents,
  setAgentOrder,
  updateFeaturedAgents,
  onDragStart,
}: UseAgentDragOptions) {
  const [agentDrag, setAgentDrag] = useState<AgentDragState | null>(null);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const suppressClickKeyRef = useRef<string | null>(null);

  function beginAgentDrag(
    event: ReactPointerEvent<HTMLElement>,
    sectionKey: string,
    isCollapsed: boolean,
  ) {
    const keys = orderedKeysRef.current;
    if (event.button !== 0 || query.trim() || keys.length <= 1) return;
    onDragStart();
    const bounds = event.currentTarget.getBoundingClientRect();
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    let moved = false;
    let currentOrder = [...keys];

    const handleMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) < 6) return;
      if (!moved) {
        moved = true;
        window.getSelection()?.removeAllRanges();
      }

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

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      setAgentDrag(null);
      if (moved) {
        suppressClickKeyRef.current = sectionKey;
        window.setTimeout(() => {
          if (suppressClickKeyRef.current === sectionKey) suppressClickKeyRef.current = null;
        }, 0);
        if (commit) {
          const hiddenOrder = effectiveAgentOrder.filter((key) => !currentOrder.includes(key));
          const nextOrder = [...currentOrder, ...hiddenOrder];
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

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
  }

  return {
    agentDrag,
    sectionRefs,
    suppressClickKeyRef,
    beginAgentDrag,
  };
}
