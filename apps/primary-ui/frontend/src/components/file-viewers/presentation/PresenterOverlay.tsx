import { ChevronLeft, ChevronRight, Minimize2 } from "lucide-react";

import type { PresentationSlide } from "../../../lib/pptx-codec";
import { CANONICAL_SLIDE_WIDTH, useElementWidth } from "./presentation-utils";
import { SlideElementStatic } from "./SlideElementStatic";

export interface PresenterOverlayProps {
  slide: PresentationSlide;
  slideIndex: number;
  slideCount: number;
  aspectRatio: number;
  onPrev: () => void;
  onNext: () => void;
  onExit: () => void;
}

export function PresenterOverlay({
  slide,
  slideIndex,
  slideCount,
  aspectRatio,
  onPrev,
  onNext,
  onExit,
}: PresenterOverlayProps) {
  const { ref: presentRef, width: presentWidth } = useElementWidth<HTMLDivElement>();
  const presentScale = presentWidth / CANONICAL_SLIDE_WIDTH;

  return (
    <div
      data-slot="presentation-fullscreen"
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/95 p-4 text-white"
    >
      <div className="flex w-full max-w-6xl flex-1 items-center justify-center">
        <div
          ref={presentRef}
          className="relative w-full overflow-hidden rounded-lg shadow-2xl"
          style={{
            aspectRatio: String(aspectRatio),
            maxHeight: "calc(100vh - 96px)",
            maxWidth: `calc((100vh - 96px) * ${aspectRatio})`,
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
              className="absolute"
              style={{
                left: `${el.x}%`,
                top: `${el.y}%`,
                width: `${el.w}%`,
                height: `${el.h}%`,
              }}
            >
              <SlideElementStatic element={el} scale={presentScale} />
            </div>
          ))}
        </div>
      </div>
      <div className="mt-3 flex items-center gap-3 rounded-full bg-white/10 px-4 py-1.5 text-xs backdrop-blur-sm">
        <button
          type="button"
          disabled={slideIndex === 0}
          onClick={onPrev}
          className="rounded p-1 hover:bg-white/15 disabled:opacity-30"
          aria-label="Previous slide"
        >
          <ChevronLeft className="size-4" />
        </button>
        <span className="font-mono tabular-nums">
          {slideIndex + 1} / {slideCount}
        </span>
        <button
          type="button"
          disabled={slideIndex >= slideCount - 1}
          onClick={onNext}
          className="rounded p-1 hover:bg-white/15 disabled:opacity-30"
          aria-label="Next slide"
        >
          <ChevronRight className="size-4" />
        </button>
        <div className="h-3.5 w-px bg-white/25" />
        <button
          type="button"
          onClick={onExit}
          className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-white/15"
          aria-label="Exit presentation"
        >
          <Minimize2 className="size-3.5" />
          Exit (Esc)
        </button>
      </div>
    </div>
  );
}
