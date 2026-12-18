import type { ChangeEvent, RefObject } from "react";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowUp,
  Bold,
  ChevronLeft,
  ChevronRight,
  Circle,
  Columns3,
  Copy,
  Image as ImageIcon,
  Italic,
  List,
  Maximize2,
  Minus,
  Play,
  Plus,
  Rows3,
  Square,
  StickyNote,
  Table as TableIcon,
  Trash2,
  Type,
} from "lucide-react";

import { Button } from "@design-system/ui";

import type {
  PresentationSlide,
  SlideElement,
  SlideShapeElement,
  SlideTextParagraph,
} from "../../../lib/pptx-codec";
import { FONT_PRESETS } from "./presentation-utils";

export interface PresentationToolbarProps {
  mode: "interactive" | "view";
  safeIndex: number;
  slideCount: number;
  currentSlide: PresentationSlide;
  selectedElement: SlideElement | null;
  selectedTextStyle: SlideTextParagraph | null;
  showNotes: boolean;
  imageInputRef: RefObject<HTMLInputElement | null>;
  onAddSlide: () => void;
  onDuplicateSlide: () => void;
  onMoveSlide: (delta: -1 | 1) => void;
  onDeleteSlide: () => void;
  onAddTextBox: () => void;
  onAddShape: (shape: SlideShapeElement["shape"]) => void;
  onAddTable: () => void;
  onImagePicked: (event: ChangeEvent<HTMLInputElement>) => void;
  onUpdateSelectedParagraphs: (updater: (p: SlideTextParagraph) => SlideTextParagraph) => void;
  onUpdateElement: (id: string, updater: (el: SlideElement) => SlideElement) => void;
  onDeleteElement: (id: string) => void;
  onUpdateCurrentSlide: (updater: (slide: PresentationSlide) => PresentationSlide) => void;
  onToggleNotes: () => void;
  onStartPresent: () => void;
  onPrevSlide: () => void;
  onNextSlide: () => void;
}

export function PresentationToolbar({
  mode,
  safeIndex,
  slideCount,
  currentSlide,
  selectedElement,
  selectedTextStyle,
  showNotes,
  imageInputRef,
  onAddSlide,
  onDuplicateSlide,
  onMoveSlide,
  onDeleteSlide,
  onAddTextBox,
  onAddShape,
  onAddTable,
  onImagePicked,
  onUpdateSelectedParagraphs,
  onUpdateElement,
  onDeleteElement,
  onUpdateCurrentSlide,
  onToggleNotes,
  onStartPresent,
  onPrevSlide,
  onNextSlide,
}: PresentationToolbarProps) {
  return (
    <div className="bg-muted/30 flex flex-wrap items-center gap-1 border-b px-3 py-1.5 text-xs">
      {mode === "interactive" ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={onAddSlide}
            title="Add new slide"
          >
            <Plus className="size-3.5" />
            Slide
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={onDuplicateSlide}
            title="Duplicate slide"
            aria-label="Duplicate slide"
          >
            <Copy className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            disabled={safeIndex === 0}
            disabledReason="Already at the first slide."
            onClick={() => onMoveSlide(-1)}
            title="Move slide up"
            aria-label="Move slide up"
          >
            <ArrowUp className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            disabled={safeIndex >= slideCount - 1}
            disabledReason="Already at the last slide."
            onClick={() => onMoveSlide(1)}
            title="Move slide down"
            aria-label="Move slide down"
          >
            <ArrowDown className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={onDeleteSlide}
            title="Delete slide"
            aria-label="Delete slide"
          >
            <Trash2 className="size-3.5" />
          </Button>

          <div className="bg-border mx-1 h-4 w-px" />

          {/* Insert elements */}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={onAddTextBox}
            title="Insert text box"
          >
            <Type className="size-3.5" />
            Text
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={() => onAddShape("roundRect")}
            title="Insert rounded rectangle"
            aria-label="Insert rounded rectangle"
          >
            <Square className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={() => onAddShape("ellipse")}
            title="Insert circle/ellipse"
            aria-label="Insert circle"
          >
            <Circle className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={onAddTable}
            title="Insert table"
            aria-label="Insert table"
          >
            <TableIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            onClick={() => imageInputRef.current?.click()}
            title="Insert image"
            aria-label="Insert image"
          >
            <ImageIcon className="size-3.5" />
          </Button>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={onImagePicked}
          />

          {/* Contextual formatting for selected text/shape */}
          {selectedElement && selectedTextStyle && (
            <>
              <div className="bg-border mx-1 h-4 w-px" />
              <select
                aria-label="Font family"
                title="Font family"
                value={selectedTextStyle.fontFamily ?? "Inter"}
                onChange={(e) =>
                  onUpdateSelectedParagraphs((p) => ({ ...p, fontFamily: e.target.value }))
                }
                className="bg-background border-input focus-visible:ring-ring/50 h-7 max-w-[130px] truncate rounded-md border px-1.5 text-xs outline-none focus-visible:ring-2"
              >
                {selectedTextStyle.fontFamily &&
                  !FONT_PRESETS.includes(selectedTextStyle.fontFamily) && (
                    <option value={selectedTextStyle.fontFamily}>
                      {selectedTextStyle.fontFamily}
                    </option>
                  )}
                {FONT_PRESETS.map((font) => (
                  <option key={font} value={font}>
                    {font}
                  </option>
                ))}
              </select>
              <div className="flex items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  title="Decrease font size"
                  aria-label="Decrease font size"
                  onClick={() =>
                    onUpdateSelectedParagraphs((p) => ({
                      ...p,
                      fontSize: Math.max(10, (p.fontSize ?? 18) - 2),
                    }))
                  }
                >
                  <Minus className="size-3" />
                </Button>
                <span className="w-8 text-center font-mono text-[11px] tabular-nums">
                  {selectedTextStyle.fontSize ?? 18}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7"
                  title="Increase font size"
                  aria-label="Increase font size"
                  onClick={() =>
                    onUpdateSelectedParagraphs((p) => ({
                      ...p,
                      fontSize: Math.min(96, (p.fontSize ?? 18) + 2),
                    }))
                  }
                >
                  <Plus className="size-3" />
                </Button>
              </div>
              <Button
                type="button"
                variant={selectedTextStyle.bold ? "secondary" : "ghost"}
                size="icon"
                className="size-7"
                title="Bold"
                aria-label="Bold"
                onClick={() =>
                  onUpdateSelectedParagraphs((p) => ({ ...p, bold: !selectedTextStyle.bold }))
                }
              >
                <Bold className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={selectedTextStyle.italic ? "secondary" : "ghost"}
                size="icon"
                className="size-7"
                title="Italic"
                aria-label="Italic"
                onClick={() =>
                  onUpdateSelectedParagraphs((p) => ({ ...p, italic: !selectedTextStyle.italic }))
                }
              >
                <Italic className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={selectedTextStyle.bullet ? "secondary" : "ghost"}
                size="icon"
                className="size-7"
                title="Bullet list"
                aria-label="Bullet list"
                onClick={() =>
                  onUpdateSelectedParagraphs((p) => ({ ...p, bullet: !selectedTextStyle.bullet }))
                }
              >
                <List className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={selectedTextStyle.align === "left" ? "secondary" : "ghost"}
                size="icon"
                className="size-7"
                title="Align left"
                aria-label="Align left"
                onClick={() => onUpdateSelectedParagraphs((p) => ({ ...p, align: "left" }))}
              >
                <AlignLeft className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={selectedTextStyle.align === "center" ? "secondary" : "ghost"}
                size="icon"
                className="size-7"
                title="Align center"
                aria-label="Align center"
                onClick={() => onUpdateSelectedParagraphs((p) => ({ ...p, align: "center" }))}
              >
                <AlignCenter className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant={selectedTextStyle.align === "right" ? "secondary" : "ghost"}
                size="icon"
                className="size-7"
                title="Align right"
                aria-label="Align right"
                onClick={() => onUpdateSelectedParagraphs((p) => ({ ...p, align: "right" }))}
              >
                <AlignRight className="size-3.5" />
              </Button>
              <label
                className="hover:bg-accent inline-flex h-7 cursor-pointer items-center gap-1 rounded px-1.5"
                title="Text color"
              >
                <span className="text-muted-foreground text-[11px]">A</span>
                <input
                  type="color"
                  aria-label="Text color"
                  value={selectedTextStyle.color ?? "#0f172a"}
                  onChange={(e) =>
                    onUpdateSelectedParagraphs((p) => ({ ...p, color: e.target.value }))
                  }
                  className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
                />
              </label>
              {selectedElement.kind === "shape" && (
                <label
                  className="hover:bg-accent inline-flex h-7 cursor-pointer items-center gap-1 rounded px-1.5"
                  title="Shape fill color"
                >
                  <span className="text-muted-foreground text-[11px]">Fill</span>
                  <input
                    type="color"
                    aria-label="Shape fill color"
                    value={selectedElement.fillColor}
                    onChange={(e) =>
                      onUpdateElement(selectedElement.id, (el) =>
                        el.kind === "shape" ? { ...el, fillColor: e.target.value } : el,
                      )
                    }
                    className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
                  />
                </label>
              )}
            </>
          )}

          {/* Contextual controls for selected table */}
          {selectedElement?.kind === "table" && (
            <>
              <div className="bg-border mx-1 h-4 w-px" />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() =>
                  onUpdateElement(selectedElement.id, (el) => {
                    if (el.kind !== "table") return el;
                    const cols = el.rows[0]?.length ?? 1;
                    return { ...el, rows: [...el.rows, Array<string>(cols).fill("")] };
                  })
                }
              >
                <Rows3 className="size-3.5" />
                +Row
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() =>
                  onUpdateElement(selectedElement.id, (el) => {
                    if (el.kind !== "table") return el;
                    return {
                      ...el,
                      rows: el.rows.map((r, ri) => [...r, ri === 0 ? `Col ${r.length + 1}` : ""]),
                    };
                  })
                }
              >
                <Columns3 className="size-3.5" />
                +Col
              </Button>
            </>
          )}

          {selectedElement && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-destructive hover:text-destructive size-7"
              title="Delete selected element"
              aria-label="Delete selected element"
              onClick={() => onDeleteElement(selectedElement.id)}
            >
              <Trash2 className="size-3.5" />
            </Button>
          )}

          <div className="ml-auto flex items-center gap-1.5">
            <label
              className="hover:bg-accent inline-flex h-7 cursor-pointer items-center gap-1.5 rounded px-1.5"
              title="Slide background color"
            >
              <span className="text-muted-foreground text-[11px]">Bg</span>
              <input
                type="color"
                aria-label="Slide background color"
                value={currentSlide.background ?? "#ffffff"}
                onChange={(e) =>
                  onUpdateCurrentSlide((s) => ({ ...s, background: e.target.value }))
                }
                className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
              />
            </label>
            <Button
              type="button"
              variant={showNotes ? "secondary" : "ghost"}
              size="icon"
              className="size-7"
              title="Toggle speaker notes"
              aria-label="Toggle speaker notes"
              onClick={onToggleNotes}
            >
              <StickyNote className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              onClick={onStartPresent}
              title="Start slideshow"
            >
              <Play className="size-3" />
              Present
            </Button>
          </div>
        </>
      ) : (
        /* View mode toolbar */
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            disabled={safeIndex === 0}
            disabledReason="Already at the first slide."
            onClick={onPrevSlide}
            title="Previous slide"
            aria-label="Previous slide"
          >
            <ChevronLeft className="size-4" />
          </Button>
          <span className="px-1 font-mono text-xs tabular-nums">
            Slide {safeIndex + 1} / {slideCount}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            disabled={safeIndex >= slideCount - 1}
            disabledReason="Already at the last slide."
            onClick={onNextSlide}
            title="Next slide"
            aria-label="Next slide"
          >
            <ChevronRight className="size-4" />
          </Button>
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              type="button"
              variant={showNotes ? "secondary" : "ghost"}
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={onToggleNotes}
            >
              <StickyNote className="size-3.5" />
              Notes
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              onClick={onStartPresent}
            >
              <Maximize2 className="size-3" />
              Present
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
