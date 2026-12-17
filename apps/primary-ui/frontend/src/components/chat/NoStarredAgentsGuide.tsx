import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Star } from "lucide-react";

import findAgentStarImage from "../../assets/find-agent-star.png";

function SidebarFindAgentArrow({ anchorRef }: { anchorRef: RefObject<HTMLDivElement | null> }) {
  const [coords, setCoords] = useState<{
    x1: number;
    y1: number;
    cx1: number;
    cy1: number;
    cx2: number;
    cy2: number;
    x2: number;
    y2: number;
  } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const card = anchorRef.current;
      const target = document.querySelector<HTMLElement>('[data-slot="app-find-agent"]');
      if (!card || !target) {
        setCoords(null);
        return;
      }
      const cardRect = card.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (targetRect.width === 0 || targetRect.height === 0 || targetRect.right >= cardRect.left) {
        setCoords(null);
        return;
      }
      const x1 = cardRect.left - 16;
      const y1 = Math.min(cardRect.bottom - 28, targetRect.top - 24);
      const x2 = targetRect.right + 14;
      const y2 = targetRect.top + targetRect.height / 2;
      const dx = Math.max(48, (x1 - x2) * 0.45);
      setCoords({
        x1,
        y1,
        cx1: x1 - dx,
        cy1: y1 + (y2 - y1) * 0.2,
        cx2: x2 + dx,
        cy2: y2,
        x2,
        y2,
      });
    };

    measure();
    const raf = window.requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    if (anchorRef.current) observer.observe(anchorRef.current);
    const target = document.querySelector<HTMLElement>('[data-slot="app-find-agent"]');
    if (target) observer.observe(target);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [anchorRef]);

  if (!coords) return null;

  const { x1, y1, cx1, cy1, cx2, cy2, x2, y2 } = coords;
  const path = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
  const arrowHead = `M ${x2 + 11} ${y2 - 6.5} L ${x2} ${y2} L ${x2 + 11} ${y2 + 6.5}`;

  return createPortal(
    <svg
      aria-hidden="true"
      data-slot="app-empty-find-agent-arrow"
      className="pointer-events-none fixed inset-0 z-40 h-full w-full overflow-visible text-amber-500"
    >
      <path
        d={path}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.25}
        strokeLinecap="round"
        strokeDasharray="6 5"
      />
      <path
        d={arrowHead}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.25}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>,
    document.body,
  );
}

export function NoStarredAgentsGuide() {
  const emptyGuideRef = useRef<HTMLDivElement>(null);

  return (
    <main
      data-slot="app-chat"
      data-empty="no-starred-agents"
      aria-label="ADI chat"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-10"
    >
      <div
        ref={emptyGuideRef}
        className="mx-auto flex w-full max-w-md flex-col items-center space-y-6 text-center"
      >
        <div className="flex size-12 items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
          <Star aria-hidden="true" className="size-6" />
        </div>
        <div className="space-y-2">
          <h1 className="text-lg font-semibold">No agents starred yet</h1>
          <p className="text-muted-foreground text-sm leading-relaxed">
            To see agents in your sidebar, star the ones you want to work with. Your starred list is
            personal to you and keeps your workspace focused.
          </p>
        </div>
        <img
          src={findAgentStarImage}
          alt="Find agent dialog showing the star button next to an agent"
          className="border-border/80 w-full rounded-xl border shadow-sm"
        />
        <ol className="border-border/80 bg-card/40 w-full space-y-3 rounded-xl border p-4 text-left text-xs leading-relaxed">
          <li className="flex items-start gap-2.5">
            <span className="bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold">
              1
            </span>
            <span className="text-muted-foreground pt-0.5">
              Click <strong className="text-foreground font-medium">Find agent</strong> in the
              bottom-left of the sidebar to browse available agents across your machines.
            </span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold">
              2
            </span>
            <span className="text-muted-foreground pt-0.5">
              Click the <strong className="text-foreground font-medium">star</strong> next to any
              agent to pin it to your sidebar.
            </span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold">
              3
            </span>
            <span className="text-muted-foreground pt-0.5">
              Drag starred agents in the sidebar to arrange them in your preferred order.
            </span>
          </li>
        </ol>
      </div>
      <SidebarFindAgentArrow anchorRef={emptyGuideRef} />
    </main>
  );
}
