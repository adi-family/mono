import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

interface ArrowGeometry {
  x1: number;
  y1: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  x2: number;
  y2: number;
  labelLeft: number;
  labelTop: number;
}

/**
 * Floating amber arrow + compact hint pill pointing at the bottom-left "Find agent or user"
 * sidebar button until the user clicks it at least once (`user_config.seen_find_agent`).
 *
 * Only shown when the full `NoStarredAgentsGuide` is NOT active (for example right after a fresh
 * install where `adi-agent` is auto-starred) and when there is enough viewport space to render
 * cleanly without causing horizontal overflow.
 */
export function FindAgentHintArrow() {
  const [geo, setGeo] = useState<ArrowGeometry | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const target = document.querySelector<HTMLElement>('[data-slot="app-find-agent"]');
      if (!target) {
        setGeo(null);
        return;
      }
      const rect = target.getBoundingClientRect();
      // Skip if hidden, collapsed, off-screen, or viewport is too narrow to place the hint cleanly.
      if (
        rect.width === 0 ||
        rect.height === 0 ||
        rect.left < 0 ||
        rect.right + 210 > window.innerWidth
      ) {
        setGeo(null);
        return;
      }

      const x2 = rect.right + 10;
      const y2 = rect.top + rect.height / 2;
      const x1 = x2 + 46;
      const y1 = Math.max(24, y2 - 36);
      const labelLeft = x1 + 6;
      const labelTop = Math.max(12, y1 - 14);

      setGeo({
        x1,
        y1,
        cx1: x1 - 24,
        cy1: y1,
        cx2: x2 + 24,
        cy2: y2,
        x2,
        y2,
        labelLeft,
        labelTop,
      });
    };

    measure();
    const raf = window.requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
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
  }, []);

  if (!geo) return null;

  const { x1, y1, cx1, cy1, cx2, cy2, x2, y2, labelLeft, labelTop } = geo;
  const path = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
  const arrowHead = `M ${x2 + 9} ${y2 - 5.5} L ${x2} ${y2} L ${x2 + 9} ${y2 + 5.5}`;

  return createPortal(
    <div
      aria-hidden="true"
      data-slot="app-find-agent-arrow"
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden"
    >
      <svg className="h-full w-full overflow-visible text-amber-500">
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray="5 4"
        />
        <path
          d={arrowHead}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span
        style={{ left: labelLeft, top: labelTop }}
        className="bg-background/95 fixed inline-flex max-w-[175px] items-center rounded-full border border-amber-500/45 px-2.5 py-1 text-[11px] font-medium text-amber-700 shadow-xs backdrop-blur-xs dark:text-amber-300"
      >
        Find or star agents
      </span>
    </div>,
    document.body,
  );
}
