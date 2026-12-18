import { useState, type PointerEvent as ReactPointerEvent } from "react";

import { cn } from "@design-system/ui";

import type { PresentationSlide, SlideElement } from "../../../lib/pptx-codec";
import {
  CANONICAL_SLIDE_WIDTH,
  cssFontFamily,
  paragraphsToPlainText,
  plainTextToParagraphs,
  primaryParagraphStyle,
  useElementWidth,
} from "./presentation-utils";
import { SlideElementStatic } from "./SlideElementStatic";

export interface SlideStageProps {
  slide: PresentationSlide;
  aspectRatio: number;
  mode: "interactive" | "view";
  canMutate: boolean;
  selectedElementId: string | null;
  editingElementId: string | null;
  onSelectElement: (id: string | null) => void;
  onEditElement: (id: string | null) => void;
  onUpdateElement: (id: string, updater: (el: SlideElement) => SlideElement) => void;
}

export function SlideStage({
  slide,
  aspectRatio,
  mode,
  canMutate,
  selectedElementId,
  editingElementId,
  onSelectElement,
  onEditElement,
  onUpdateElement,
}: SlideStageProps) {
  // Live drag/resize preview (committed to parent onChange on pointerup for clean undo steps).
  const [dragPreview, setDragPreview] = useState<{
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  const { ref: stageRef, width: stageWidth } = useElementWidth<HTMLDivElement>();
  const stageScale = stageWidth / CANONICAL_SLIDE_WIDTH;

  function startPointerTransform(
    event: ReactPointerEvent,
    el: SlideElement,
    action: "move" | "resize",
  ) {
    if (mode !== "interactive" || !canMutate) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;
    event.stopPropagation();
    event.preventDefault();
    onSelectElement(el.id);

    const rect = stageEl.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const orig = { x: el.x, y: el.y, w: el.w, h: el.h };
    let latest = orig;

    const onMove = (moveEvent: PointerEvent) => {
      const dxPct = ((moveEvent.clientX - startX) / rect.width) * 100;
      const dyPct = ((moveEvent.clientY - startY) / rect.height) * 100;
      if (action === "move") {
        latest = {
          x: Math.round(Math.max(-10, Math.min(95, orig.x + dxPct)) * 10) / 10,
          y: Math.round(Math.max(-10, Math.min(95, orig.y + dyPct)) * 10) / 10,
          w: orig.w,
          h: orig.h,
        };
      } else {
        latest = {
          x: orig.x,
          y: orig.y,
          w: Math.round(Math.max(8, Math.min(100 - orig.x, orig.w + dxPct)) * 10) / 10,
          h: Math.round(Math.max(6, Math.min(100 - orig.y, orig.h + dyPct)) * 10) / 10,
        };
      }
      setDragPreview({ id: el.id, ...latest });
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragPreview(null);
      if (
        latest.x !== orig.x ||
        latest.y !== orig.y ||
        latest.w !== orig.w ||
        latest.h !== orig.h
      ) {
        onUpdateElement(el.id, (item) => ({
          ...item,
          x: latest.x,
          y: latest.y,
          w: latest.w,
          h: latest.h,
        }));
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  return (
    <div
      className="bg-muted/30 flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 sm:p-8"
      onClick={() => {
        onSelectElement(null);
        onEditElement(null);
      }}
    >
      <div
        ref={stageRef}
        data-slot="presentation-stage"
        className="border-border relative w-full max-w-4xl overflow-hidden rounded-lg border shadow-md select-none"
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
        {slide.elements.map((el) => {
          const box = dragPreview?.id === el.id ? dragPreview : el;
          const isSelected = mode === "interactive" && selectedElementId === el.id;
          const isEditing = mode === "interactive" && editingElementId === el.id;

          return (
            <div
              key={el.id}
              data-slot="presentation-element"
              data-element-kind={el.kind}
              onClick={(e) => {
                if (mode !== "interactive") return;
                e.stopPropagation();
                if (selectedElementId === el.id && (el.kind === "text" || el.kind === "shape")) {
                  onEditElement(el.id);
                } else {
                  onSelectElement(el.id);
                  onEditElement(null);
                }
              }}
              onDoubleClick={(e) => {
                if (mode !== "interactive") return;
                e.stopPropagation();
                if (el.kind === "text" || el.kind === "shape") {
                  onSelectElement(el.id);
                  onEditElement(el.id);
                }
              }}
              onPointerDown={(e) => {
                if (isEditing || el.kind === "table") return;
                startPointerTransform(e, el, "move");
              }}
              className={cn(
                "absolute",
                mode === "interactive" && !isEditing && "cursor-move",
                mode === "interactive" &&
                  !isSelected &&
                  "hover:outline-primary/40 hover:outline-1 hover:outline-dashed",
                isSelected && "ring-primary z-10 ring-2",
              )}
              style={{
                left: `${box.x}%`,
                top: `${box.y}%`,
                width: `${box.w}%`,
                height: `${box.h}%`,
              }}
            >
              {isEditing && (el.kind === "text" || el.kind === "shape") ? (
                <textarea
                  autoFocus
                  value={paragraphsToPlainText(el.paragraphs)}
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    onUpdateElement(el.id, (item) => {
                      if (item.kind !== "text" && item.kind !== "shape") return item;
                      return {
                        ...item,
                        paragraphs: plainTextToParagraphs(nextVal, item.paragraphs),
                      };
                    });
                  }}
                  onBlur={() => onEditElement(null)}
                  aria-label="Slide text editor"
                  className="size-full resize-none border-0 bg-transparent outline-none"
                  style={{
                    backgroundColor: el.fillColor ?? "transparent",
                    borderRadius:
                      el.kind === "shape" && el.shape === "ellipse"
                        ? "9999px"
                        : el.kind === "shape" && el.shape === "roundRect"
                          ? `${Math.max(4, 14 * stageScale)}px`
                          : undefined,
                    padding: `${Math.max(2, 8 * stageScale)}px`,
                    fontSize: `${Math.max(8, (primaryParagraphStyle(el.paragraphs).fontSize ?? 18) * 1.333 * stageScale)}px`,
                    fontFamily: cssFontFamily(primaryParagraphStyle(el.paragraphs).fontFamily),
                    lineHeight: 1.28,
                    fontWeight: primaryParagraphStyle(el.paragraphs).bold ? 700 : 400,
                    fontStyle: primaryParagraphStyle(el.paragraphs).italic ? "italic" : "normal",
                    color:
                      primaryParagraphStyle(el.paragraphs).color ??
                      (el.kind === "shape" ? "#ffffff" : "#0f172a"),
                    textAlign:
                      primaryParagraphStyle(el.paragraphs).align ??
                      (el.kind === "shape" ? "center" : "left"),
                  }}
                />
              ) : mode === "interactive" && el.kind === "table" ? (
                (() => {
                  const st = el.style;
                  const outerBdr = st?.borderColor ?? "#cbd5e1";
                  const rowBdr = st?.insideHBorderColor ?? outerBdr;
                  const colBdr = st?.insideVBorderColor;
                  const bdrWidth = Math.max(0.75, 1.2 * stageScale);
                  return (
                    <div
                      className="size-full overflow-auto"
                      style={{
                        border: `${bdrWidth}px solid ${outerBdr}`,
                        backgroundColor: st?.bodyBg ?? "transparent",
                        fontFamily: cssFontFamily(st?.fontFamily),
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectElement(el.id);
                      }}
                    >
                      <table
                        className="size-full table-fixed border-collapse"
                        style={{
                          fontSize: `${Math.max(9, (st?.fontSize ?? 14) * 1.3 * stageScale)}px`,
                        }}
                      >
                        {st?.colWidthsPct && st.colWidthsPct.length > 0 && (
                          <colgroup>
                            {st.colWidthsPct.map((w, idx) => (
                              <col key={idx} style={{ width: `${w}%` }} />
                            ))}
                          </colgroup>
                        )}
                        <tbody>
                          {el.rows.map((row, ri) => {
                            const isHeader = ri === 0;
                            const isBand = !isHeader && ri % 2 === 1;
                            const bg = isHeader
                              ? (st?.headerBg ?? "#f1f5f9")
                              : isBand && st?.bandBg
                                ? st.bandBg
                                : (st?.bodyBg ?? "transparent");
                            const color = isHeader
                              ? (st?.headerColor ?? "#0f172a")
                              : (st?.bodyColor ?? "#0f172a");
                            return (
                              <tr
                                key={ri}
                                style={{
                                  backgroundColor: bg,
                                  color,
                                  fontWeight: isHeader && st?.headerBold !== false ? 700 : 400,
                                  borderBottom:
                                    ri < el.rows.length - 1
                                      ? `${bdrWidth}px solid ${rowBdr}`
                                      : undefined,
                                }}
                              >
                                {row.map((cell, ci) => (
                                  <td
                                    key={ci}
                                    className="p-0"
                                    style={{
                                      verticalAlign: "middle",
                                      borderRight:
                                        colBdr && ci < row.length - 1
                                          ? `${bdrWidth}px solid ${colBdr}`
                                          : undefined,
                                    }}
                                  >
                                    <input
                                      type="text"
                                      value={cell}
                                      aria-label={`Row ${ri + 1} column ${ci + 1}`}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        onUpdateElement(el.id, (item) => {
                                          if (item.kind !== "table") return item;
                                          return {
                                            ...item,
                                            rows: item.rows.map((r, rIdx) =>
                                              rIdx === ri
                                                ? r.map((c, cIdx) => (cIdx === ci ? val : c))
                                                : r,
                                            ),
                                          };
                                        });
                                      }}
                                      className="size-full bg-transparent px-2 py-1 outline-none focus:ring-1 focus:ring-blue-400/70"
                                      style={{
                                        color,
                                        fontWeight: "inherit",
                                        textAlign: st?.align ?? "left",
                                      }}
                                    />
                                  </td>
                                ))}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  );
                })()
              ) : (
                <SlideElementStatic element={el} scale={stageScale} />
              )}

              {/* Bottom-right resize handle */}
              {isSelected && !isEditing && (
                <div
                  data-slot="presentation-resize-handle"
                  onPointerDown={(e) => startPointerTransform(e, el, "resize")}
                  className="bg-primary border-background absolute -right-1.5 -bottom-1.5 size-3 cursor-nwse-resize rounded-full border-2 shadow-xs"
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
