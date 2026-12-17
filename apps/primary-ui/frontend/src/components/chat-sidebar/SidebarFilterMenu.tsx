import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";

import { cn } from "@design-system/ui";

import { useChatSelection } from "../../lib/app-chat-selection";
import { conversationFilters, conversationGroups } from "../../lib/app-chat-sidebar";

const menuItemClass =
  "focus:bg-accent hover:bg-accent flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none disabled:opacity-50 disabled:hover:bg-transparent";

export function SidebarFilterMenu({
  anchor,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const { filter, setFilter, includeHidden, setIncludeHidden, group, setGroup } =
    useChatSelection();
  const element = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const bounds = anchor.current?.getBoundingClientRect();
    if (bounds)
      setPosition({
        left: Math.max(8, Math.min(bounds.left, window.innerWidth - 248)),
        top: bounds.bottom + 5,
      });
    const selected =
      element.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
      element.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)');
    selected?.focus();
  }, [anchor]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !element.current?.contains(event.target) &&
        !anchor.current?.contains(event.target)
      )
        onClose(false);
    };
    const reposition = () => onClose(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={element}
      data-slot="app-chat-menu"
      role="menu"
      aria-label="Conversation filters"
      className="bg-popover text-popover-foreground border-border fixed z-50 max-h-[70svh] w-60 overflow-y-auto rounded-md border p-1 shadow-md"
      style={position}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const items = [
            ...(element.current?.querySelectorAll<HTMLElement>(
              '[role^="menuitem"]:not(:disabled)',
            ) ?? []),
          ];
          const current = items.indexOf(document.activeElement as HTMLElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        } else if (event.key === "Tab") onClose();
      }}
    >
      <p className="text-muted-foreground px-2 py-1.5 text-[11px] font-medium">Show sessions</p>
      {conversationFilters.map((option) => (
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          aria-checked={filter === option.value}
          className={menuItemClass}
          onClick={() => {
            setFilter(option.value);
            onClose();
          }}
        >
          <Check
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", filter !== option.value && "invisible")}
          />
          {option.label}
        </button>
      ))}
      {/* A box rather than a tick alone: it widens whichever choice above is selected, and is not one of them. */}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={includeHidden}
        data-slot="app-chat-include-hidden"
        className={menuItemClass}
        onClick={() => {
          setIncludeHidden(!includeHidden);
          onClose();
        }}
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex size-3.5 shrink-0 items-center justify-center rounded-lg border",
            includeHidden ? "bg-primary border-primary text-primary-foreground" : "border-input",
          )}
        >
          {includeHidden && <Check className="size-3" strokeWidth={3} />}
        </span>
        Include hidden
      </button>
      <div role="separator" className="bg-border my-1 h-px" />
      <p className="text-muted-foreground px-2 py-1.5 text-[11px] font-medium">Group by</p>
      {conversationGroups.map((option) => (
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          aria-checked={group === option.value}
          className={menuItemClass}
          onClick={() => {
            setGroup(option.value);
            onClose();
          }}
        >
          <Check
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", group !== option.value && "invisible")}
          />
          {option.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
