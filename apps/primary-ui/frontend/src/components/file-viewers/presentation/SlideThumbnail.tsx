import { cn } from "@design-system/ui";

import type { PresentationSlide } from "../../../lib/pptx-codec";
import { CANONICAL_SLIDE_WIDTH, useElementWidth } from "./presentation-utils";
import { SlideElementStatic } from "./SlideElementStatic";

export function SlideThumbnail({
  slide,
  index,
  aspectRatio,
  active,
  onClick,
}: {
  slide: PresentationSlide;
  index: number;
  aspectRatio: number;
  active: boolean;
  onClick: () => void;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const scale = width / CANONICAL_SLIDE_WIDTH;

  return (
    <button
      type="button"
      data-slot="presentation-thumb"
      data-slide-index={index}
      aria-label={`Slide ${index + 1}`}
      aria-current={active ? "true" : undefined}
      onClick={onClick}
      className={cn(
        "group flex w-full items-start gap-2 rounded-lg p-1.5 text-left transition-colors outline-none",
        active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50 text-muted-foreground",
      )}
    >
      <span className="w-4 shrink-0 pt-0.5 text-right font-mono text-[10px] tabular-nums">
        {index + 1}
      </span>
      <div
        ref={ref}
        className={cn(
          "relative flex-1 overflow-hidden rounded border shadow-2xs",
          active ? "border-primary ring-primary/40 ring-2" : "border-border",
        )}
        style={{
          aspectRatio: String(aspectRatio),
          backgroundColor: slide.background ?? "#ffffff",
          ...(slide.backgroundImage
            ? {
                backgroundImage: `url(${slide.backgroundImage})`,
                backgroundSize: "cover",
                backgroundPosition: "center",
              }
            : {}),
        }}
      >
        {slide.layoutOverlay && (
          <img
            src={slide.layoutOverlay}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="pointer-events-none absolute inset-0 size-full select-none"
          />
        )}
        {slide.elements.map((el) => (
          <div
            key={el.id}
            className="pointer-events-none absolute"
            style={{
              left: `${el.x}%`,
              top: `${el.y}%`,
              width: `${el.w}%`,
              height: `${el.h}%`,
            }}
          >
            <SlideElementStatic element={el} scale={scale} />
          </div>
        ))}
      </div>
    </button>
  );
}
