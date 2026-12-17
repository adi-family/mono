import { useImperativeHandle, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import type { AgentMachinePopoverHandle, HoveredAgentState } from "./sidebar-utils";

export function AgentMachinePopover({
  handleRef,
  hidden,
}: {
  handleRef: RefObject<AgentMachinePopoverHandle | null>;
  hidden: boolean;
}) {
  const [hovered, setHovered] = useState<HoveredAgentState | null>(null);

  useImperativeHandle(
    handleRef,
    () => ({
      show: (next) => setHovered(next),
      hide: (key) =>
        setHovered((current) => {
          if (current === null) return null;
          if (key !== undefined && current.key !== key) return current;
          return null;
        }),
    }),
    [],
  );

  if (!hovered || hidden) return null;

  return createPortal(
    <div
      role="tooltip"
      data-slot="app-agent-machine-popover"
      style={{ left: hovered.left, top: hovered.top }}
      className="bg-popover text-popover-foreground border-border pointer-events-none fixed z-50 -translate-y-1/2 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap shadow-md"
    >
      {hovered.machine}
    </div>,
    document.body,
  );
}
