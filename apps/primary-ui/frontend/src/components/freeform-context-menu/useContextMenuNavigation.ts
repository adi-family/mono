import { useEffect, useLayoutEffect, useState, type KeyboardEvent, type RefObject } from "react";

import type { FreeformContextTarget, SubView } from "./types";

export function useContextMenuNavigation({
  element,
  target,
  view,
  isDialog,
  onClose,
}: {
  element: RefObject<HTMLDivElement | null>;
  target: FreeformContextTarget;
  view: SubView;
  isDialog: boolean;
  onClose: () => void;
}) {
  const [position, setPosition] = useState({ left: target.x, top: target.y });

  useEffect(() => {
    setPosition({ left: target.x, top: target.y });
  }, [target]);

  useLayoutEffect(() => {
    const bounds = element.current?.getBoundingClientRect();
    if (bounds) {
      setPosition({
        left: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)),
        top: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)),
      });
    }
    const input = element.current?.querySelector<HTMLInputElement>(
      'input:not([type="file"]):not(:disabled)',
    );
    if (input) {
      input.focus();
      input.select();
    } else {
      element.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    }
  }, [element, target, view]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !element.current?.contains(event.target)) {
        onClose();
      }
    }
    function dismiss() {
      onClose();
    }
    function dismissScroll(event: Event) {
      if (event.target instanceof Node && element.current?.contains(event.target)) return;
      onClose();
    }
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", dismiss);
    document.addEventListener("scroll", dismissScroll, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("scroll", dismissScroll, true);
    };
  }, [element, onClose]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(event.key)) {
      if (isDialog && event.key !== "Tab") return;
      const items = [
        ...(element.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not([type="file"]):not(:disabled)',
        ) ?? []),
      ];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : (current +
                (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1) +
                items.length) %
              items.length;
      items[next]?.focus();
    }
  }

  return { position, handleKeyDown };
}
