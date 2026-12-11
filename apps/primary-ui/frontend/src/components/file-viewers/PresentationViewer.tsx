import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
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
  Minimize2,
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

import { Button, cn } from "@design-system/ui";

import {
  createBlankSlide,
  createSlideId,
  type PresentationData,
  type PresentationSlide,
  type SlideElement,
  type SlideShapeElement,
  type SlideTableElement,
  type SlideTextElement,
  type SlideTextParagraph,
} from "../../lib/pptx-codec";

interface PresentationViewerProps {
  presentation: PresentationData;
  mode: "interactive" | "view";
  onChange?: (next: PresentationData) => void;
}

const CANONICAL_SLIDE_WIDTH = 960;

const FONT_PRESETS = [
  "Inter",
  "Century Gothic",
  "Helvetica Neue",
  "Arial",
  "Calibri",
  "Georgia",
  "Times New Roman",
  "Verdana",
  "Trebuchet MS",
  "Courier New",
];

function cssFontFamily(font?: string): string | undefined {
  if (!font) return undefined;
  const clean = font.trim();
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  if (lower === "century gothic" || lower === "niagara solid") {
    return `"${clean}", "Avenir Next", "Century Gothic", "Futura", "Inter", system-ui, sans-serif`;
  }
  if (lower === "calibri" || lower === "aptos" || lower === "segoe ui") {
    return `"${clean}", "Inter", -apple-system, system-ui, sans-serif`;
  }
  if (lower === "cambria" || lower === "georgia" || lower === "times new roman") {
    return `"${clean}", Georgia, serif`;
  }
  if (lower === "consolas" || lower === "courier new") {
    return `"${clean}", ui-monospace, monospace`;
  }
  return `"${clean}", "Inter", system-ui, -apple-system, sans-serif`;
}

function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(CANONICAL_SLIDE_WIDTH);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const next = el.getBoundingClientRect().width;
      if (next > 0) setWidth(next);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return { ref, width };
}

function paragraphsToPlainText(paragraphs: SlideTextParagraph[]): string {
  return paragraphs.map((p) => p.text).join("\n");
}

function plainTextToParagraphs(text: string, template: SlideTextParagraph[]): SlideTextParagraph[] {
  const lines = text.split("\n");
  const fallback = template[0] ?? {};
  return lines.map((line, idx) => {
    const base = template[idx] ?? fallback;
    return {
      ...base,
      text: line,
    };
  });
}

function primaryParagraphStyle(paragraphs: SlideTextParagraph[]): SlideTextParagraph {
  return paragraphs[0] ?? { text: "", fontSize: 18, color: "#0f172a" };
}

function SlideElementStatic({ element, scale }: { element: SlideElement; scale: number }) {
  if (element.kind === "image") {
    return (
      <img
        src={element.src}
        alt={element.alt ?? "Slide image"}
        draggable={false}
        className="size-full object-contain select-none"
      />
    );
  }

  if (element.kind === "table") {
    const st = element.style;
    const fontPx = Math.max(6, (st?.fontSize ?? 14) * 1.3 * scale);
    const padX = Math.max(2, 10 * scale);
    const padY = Math.max(1, 6 * scale);
    const outerBdr = st?.borderColor ?? "#cbd5e1";
    const rowBdr = st?.insideHBorderColor ?? outerBdr;
    const colBdr = st?.insideVBorderColor;
    const bdrWidth = Math.max(0.75, 1.2 * scale);

    return (
      <div
        className="size-full overflow-hidden"
        style={{
          border: `${bdrWidth}px solid ${outerBdr}`,
          backgroundColor: st?.bodyBg ?? "transparent",
          fontFamily: cssFontFamily(st?.fontFamily),
        }}
      >
        <table
          className="size-full table-fixed border-collapse"
          style={{ fontSize: `${fontPx}px` }}
        >
          {st?.colWidthsPct && st.colWidthsPct.length > 0 && (
            <colgroup>
              {st.colWidthsPct.map((w, idx) => (
                <col key={idx} style={{ width: `${w}%` }} />
              ))}
            </colgroup>
          )}
          <tbody>
            {element.rows.map((row, ri) => {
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
                      ri < element.rows.length - 1 ? `${bdrWidth}px solid ${rowBdr}` : undefined,
                  }}
                >
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      style={{
                        padding: `${padY}px ${padX}px`,
                        textAlign: st?.align ?? "left",
                        verticalAlign: "middle",
                        borderRight:
                          colBdr && ci < row.length - 1
                            ? `${bdrWidth}px solid ${colBdr}`
                            : undefined,
                      }}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  const isShape = element.kind === "shape";
  const borderRadius =
    isShape && element.shape === "ellipse"
      ? "9999px"
      : isShape && element.shape === "roundRect"
        ? `${Math.max(4, 14 * scale)}px`
        : `${Math.max(2, 4 * scale)}px`;

  const justify =
    isShape || (element.kind === "text" && element.valign === "middle")
      ? "justify-center"
      : element.kind === "text" && element.valign === "bottom"
        ? "justify-end"
        : "justify-start";

  const pad = Math.max(2, 8 * scale);

  return (
    <div
      className={cn("flex size-full flex-col overflow-hidden", justify)}
      style={{
        backgroundColor: element.fillColor ?? "transparent",
        border: element.borderColor
          ? `${Math.max(1, 1.5 * scale)}px solid ${element.borderColor}`
          : undefined,
        borderRadius,
        padding: `${pad}px`,
      }}
    >
      {element.paragraphs.map((p, idx) => {
        const pt = p.fontSize ?? (element.kind === "text" && element.role === "title" ? 34 : 18);
        const fontPx = Math.max(5, pt * 1.333 * scale);
        return (
          <div
            key={idx}
            className="w-full break-words whitespace-pre-wrap"
            style={{
              fontSize: `${fontPx}px`,
              fontFamily: cssFontFamily(p.fontFamily),
              lineHeight: 1.28,
              fontWeight: p.bold ? 700 : 400,
              fontStyle: p.italic ? "italic" : "normal",
              color: p.color ?? (isShape ? "#ffffff" : "#0f172a"),
              textAlign: p.align ?? (isShape ? "center" : "left"),
              paddingLeft: p.bullet ? `${Math.max(4, 14 * scale)}px` : undefined,
              textIndent: p.bullet ? `${-Math.max(3, 10 * scale)}px` : undefined,
            }}
          >
            {p.bullet ? "• " : ""}
            {p.text || "\u00A0"}
          </div>
        );
      })}
    </div>
  );
}

function SlideThumbnail({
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

export function PresentationViewer({ presentation, mode, onChange }: PresentationViewerProps) {
  const slides = presentation.slides.length > 0 ? presentation.slides : [createBlankSlide()];
  const aspectRatio =
    presentation.widthInches > 0 && presentation.heightInches > 0
      ? presentation.widthInches / presentation.heightInches
      : 16 / 9;

  const [activeSlideIndex, setActiveSlideIndex] = useState(0);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [editingElementId, setEditingElementId] = useState<string | null>(null);
  const [showNotes, setShowNotes] = useState(mode === "interactive");
  const [presenting, setPresenting] = useState(false);

  // Live drag/resize preview (committed to parent onChange on pointerup for clean undo steps).
  const [dragPreview, setDragPreview] = useState<{
    id: string;
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const { ref: stageRef, width: stageWidth } = useElementWidth<HTMLDivElement>();
  const { ref: presentRef, width: presentWidth } = useElementWidth<HTMLDivElement>();

  const safeIndex = Math.min(activeSlideIndex, slides.length - 1);
  const currentSlide = slides[safeIndex];
  const selectedElement = currentSlide.elements.find((el) => el.id === selectedElementId) ?? null;

  useEffect(() => {
    if (activeSlideIndex > slides.length - 1) {
      setActiveSlideIndex(Math.max(0, slides.length - 1));
    }
  }, [activeSlideIndex, slides.length]);

  // Clear element selection when switching slides or modes.
  useEffect(() => {
    setSelectedElementId(null);
    setEditingElementId(null);
  }, [safeIndex, mode]);

  // Keyboard navigation in view/presenting mode, and Delete/Escape in interactive mode.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if (presenting || mode === "view") {
        if (inInput) return;
        if (event.key === "Escape" && presenting) {
          event.preventDefault();
          setPresenting(false);
          return;
        }
        if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === " ") {
          event.preventDefault();
          setActiveSlideIndex((i) => Math.min(slides.length - 1, i + 1));
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          setActiveSlideIndex((i) => Math.max(0, i - 1));
        } else if (event.key === "Home") {
          event.preventDefault();
          setActiveSlideIndex(0);
        } else if (event.key === "End") {
          event.preventDefault();
          setActiveSlideIndex(slides.length - 1);
        }
        return;
      }

      if (mode === "interactive" && !inInput) {
        if (event.key === "Escape") {
          setSelectedElementId(null);
          setEditingElementId(null);
          return;
        }
        if ((event.key === "Delete" || event.key === "Backspace") && selectedElementId) {
          event.preventDefault();
          deleteElement(selectedElementId);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [presenting, mode, slides.length, selectedElementId, currentSlide]);

  function commitSlides(nextSlides: PresentationSlide[]) {
    if (!onChange) return;
    onChange({
      ...presentation,
      slides: nextSlides,
    });
  }

  function updateCurrentSlide(updater: (slide: PresentationSlide) => PresentationSlide) {
    commitSlides(slides.map((s, idx) => (idx === safeIndex ? updater(s) : s)));
  }

  function updateElement(id: string, updater: (el: SlideElement) => SlideElement) {
    updateCurrentSlide((slide) => ({
      ...slide,
      elements: slide.elements.map((el) => (el.id === id ? updater(el) : el)),
    }));
  }

  function addSlide() {
    const fresh = createBlankSlide(`Slide ${slides.length + 1}`, "Click to edit content");
    const insertAt = safeIndex + 1;
    const nextSlides = [...slides.slice(0, insertAt), fresh, ...slides.slice(insertAt)];
    commitSlides(nextSlides);
    setActiveSlideIndex(insertAt);
  }

  function duplicateSlide() {
    const copy: PresentationSlide = {
      ...currentSlide,
      id: createSlideId("slide"),
      elements: currentSlide.elements.map((el) => ({
        ...el,
        id: createSlideId("el"),
        ...(el.kind === "text" || el.kind === "shape"
          ? { paragraphs: el.paragraphs.map((p) => ({ ...p })) }
          : {}),
        ...(el.kind === "table" ? { rows: el.rows.map((r) => [...r]) } : {}),
      })) as SlideElement[],
    };
    const insertAt = safeIndex + 1;
    commitSlides([...slides.slice(0, insertAt), copy, ...slides.slice(insertAt)]);
    setActiveSlideIndex(insertAt);
  }

  function moveSlide(delta: -1 | 1) {
    const target = safeIndex + delta;
    if (target < 0 || target >= slides.length) return;
    const next = [...slides];
    const [moved] = next.splice(safeIndex, 1);
    next.splice(target, 0, moved);
    commitSlides(next);
    setActiveSlideIndex(target);
  }

  function deleteSlide() {
    if (slides.length <= 1) {
      commitSlides([createBlankSlide()]);
      setActiveSlideIndex(0);
      return;
    }
    const next = slides.filter((_, idx) => idx !== safeIndex);
    commitSlides(next);
    setActiveSlideIndex(Math.max(0, safeIndex - 1));
  }

  function addTextBox() {
    const el: SlideTextElement = {
      id: createSlideId("el"),
      kind: "text",
      role: "body",
      x: 12,
      y: 34,
      w: 50,
      h: 20,
      paragraphs: [{ text: "New text box", fontSize: 20, color: "#0f172a" }],
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
    setEditingElementId(el.id);
  }

  function addShape(shape: SlideShapeElement["shape"]) {
    const el: SlideShapeElement = {
      id: createSlideId("el"),
      kind: "shape",
      shape,
      x: 34,
      y: 34,
      w: 28,
      h: shape === "ellipse" ? 28 : 20,
      fillColor: "#2563eb",
      paragraphs: [{ text: "Label", bold: true, align: "center", fontSize: 18, color: "#ffffff" }],
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function addTable() {
    const el: SlideTableElement = {
      id: createSlideId("el"),
      kind: "table",
      x: 10,
      y: 30,
      w: 80,
      h: 42,
      rows: [
        ["Header 1", "Header 2", "Header 3"],
        ["Row 1", "", ""],
        ["Row 2", "", ""],
      ],
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function handleImagePicked(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const src = typeof reader.result === "string" ? reader.result : null;
      if (!src) return;
      const el: SlideElement = {
        id: createSlideId("el"),
        kind: "image",
        x: 20,
        y: 22,
        w: 50,
        h: 50,
        src,
        alt: file.name,
      };
      updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
      setSelectedElementId(el.id);
    };
    reader.readAsDataURL(file);
  }

  function deleteElement(id: string) {
    updateCurrentSlide((s) => ({
      ...s,
      elements: s.elements.filter((el) => el.id !== id),
    }));
    if (selectedElementId === id) setSelectedElementId(null);
    if (editingElementId === id) setEditingElementId(null);
  }

  function updateSelectedParagraphs(updater: (p: SlideTextParagraph) => SlideTextParagraph) {
    if (!selectedElement || (selectedElement.kind !== "text" && selectedElement.kind !== "shape")) {
      return;
    }
    updateElement(selectedElement.id, (el) => {
      if (el.kind !== "text" && el.kind !== "shape") return el;
      return { ...el, paragraphs: el.paragraphs.map(updater) };
    });
  }

  function startPointerTransform(
    event: ReactPointerEvent,
    el: SlideElement,
    action: "move" | "resize",
  ) {
    if (mode !== "interactive" || !onChange) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;
    event.stopPropagation();
    event.preventDefault();
    setSelectedElementId(el.id);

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
        updateElement(el.id, (item) => ({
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

  const stageScale = stageWidth / CANONICAL_SLIDE_WIDTH;
  const selectedTextStyle =
    selectedElement && (selectedElement.kind === "text" || selectedElement.kind === "shape")
      ? primaryParagraphStyle(selectedElement.paragraphs)
      : null;

  // Full-viewport presenter overlay
  if (presenting) {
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
              backgroundColor: currentSlide.background ?? "#ffffff",
              ...(currentSlide.backgroundImage
                ? {
                    backgroundImage: `url(${currentSlide.backgroundImage})`,
                    backgroundSize: "cover",
                    backgroundPosition: "center",
                  }
                : {}),
            }}
          >
            {currentSlide.layoutOverlay && (
              <img
                src={currentSlide.layoutOverlay}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="pointer-events-none absolute inset-0 size-full select-none"
              />
            )}
            {currentSlide.elements.map((el) => (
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
            disabled={safeIndex === 0}
            onClick={() => setActiveSlideIndex((i) => Math.max(0, i - 1))}
            className="rounded p-1 hover:bg-white/15 disabled:opacity-30"
            aria-label="Previous slide"
          >
            <ChevronLeft className="size-4" />
          </button>
          <span className="font-mono tabular-nums">
            {safeIndex + 1} / {slides.length}
          </span>
          <button
            type="button"
            disabled={safeIndex >= slides.length - 1}
            onClick={() => setActiveSlideIndex((i) => Math.min(slides.length - 1, i + 1))}
            className="rounded p-1 hover:bg-white/15 disabled:opacity-30"
            aria-label="Next slide"
          >
            <ChevronRight className="size-4" />
          </button>
          <div className="h-3.5 w-px bg-white/25" />
          <button
            type="button"
            onClick={() => setPresenting(false)}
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

  return (
    <div
      data-slot={mode === "interactive" ? "presentation-interactive" : "presentation-view"}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* Top toolbar */}
      <div className="bg-muted/30 flex flex-wrap items-center gap-1 border-b px-3 py-1.5 text-xs">
        {mode === "interactive" ? (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={addSlide}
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
              onClick={duplicateSlide}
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
              onClick={() => moveSlide(-1)}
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
              disabled={safeIndex >= slides.length - 1}
              disabledReason="Already at the last slide."
              onClick={() => moveSlide(1)}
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
              onClick={deleteSlide}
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
              onClick={addTextBox}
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
              onClick={() => addShape("roundRect")}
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
              onClick={() => addShape("ellipse")}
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
              onClick={addTable}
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
              onChange={handleImagePicked}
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
                    updateSelectedParagraphs((p) => ({ ...p, fontFamily: e.target.value }))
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
                      updateSelectedParagraphs((p) => ({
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
                      updateSelectedParagraphs((p) => ({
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
                    updateSelectedParagraphs((p) => ({ ...p, bold: !selectedTextStyle.bold }))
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
                    updateSelectedParagraphs((p) => ({ ...p, italic: !selectedTextStyle.italic }))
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
                    updateSelectedParagraphs((p) => ({ ...p, bullet: !selectedTextStyle.bullet }))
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
                  onClick={() => updateSelectedParagraphs((p) => ({ ...p, align: "left" }))}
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
                  onClick={() => updateSelectedParagraphs((p) => ({ ...p, align: "center" }))}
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
                  onClick={() => updateSelectedParagraphs((p) => ({ ...p, align: "right" }))}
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
                      updateSelectedParagraphs((p) => ({ ...p, color: e.target.value }))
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
                        updateElement(selectedElement.id, (el) =>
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
                    updateElement(selectedElement.id, (el) => {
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
                    updateElement(selectedElement.id, (el) => {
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
                onClick={() => deleteElement(selectedElement.id)}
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
                    updateCurrentSlide((s) => ({ ...s, background: e.target.value }))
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
                onClick={() => setShowNotes((v) => !v)}
              >
                <StickyNote className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={() => setPresenting(true)}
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
              onClick={() => setActiveSlideIndex((i) => Math.max(0, i - 1))}
              title="Previous slide"
              aria-label="Previous slide"
            >
              <ChevronLeft className="size-4" />
            </Button>
            <span className="px-1 font-mono text-xs tabular-nums">
              Slide {safeIndex + 1} / {slides.length}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              disabled={safeIndex >= slides.length - 1}
              disabledReason="Already at the last slide."
              onClick={() => setActiveSlideIndex((i) => Math.min(slides.length - 1, i + 1))}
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
                onClick={() => setShowNotes((v) => !v)}
              >
                <StickyNote className="size-3.5" />
                Notes
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={() => setPresenting(true)}
              >
                <Maximize2 className="size-3" />
                Present
              </Button>
            </div>
          </>
        )}
      </div>

      {/* Main split: left slide filmstrip + center stage */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Slide filmstrip */}
        <aside
          data-slot="presentation-filmstrip"
          aria-label="Slides"
          className="bg-muted/20 flex w-40 shrink-0 flex-col gap-1 overflow-y-auto border-r p-2 sm:w-48"
        >
          {slides.map((slide, idx) => (
            <SlideThumbnail
              key={slide.id}
              slide={slide}
              index={idx}
              aspectRatio={aspectRatio}
              active={idx === safeIndex}
              onClick={() => setActiveSlideIndex(idx)}
            />
          ))}
          {mode === "interactive" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-1 h-8 w-full gap-1 border-dashed text-xs"
              onClick={addSlide}
            >
              <Plus className="size-3.5" />
              New slide
            </Button>
          )}
        </aside>

        {/* Center stage + optional speaker notes */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            className="bg-muted/30 flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 sm:p-8"
            onClick={() => {
              setSelectedElementId(null);
              setEditingElementId(null);
            }}
          >
            <div
              ref={stageRef}
              data-slot="presentation-stage"
              className="border-border relative w-full max-w-4xl overflow-hidden rounded-lg border shadow-md select-none"
              style={{
                aspectRatio: String(aspectRatio),
                backgroundColor: currentSlide.background ?? "#ffffff",
                ...(currentSlide.backgroundImage
                  ? {
                      backgroundImage: `url(${currentSlide.backgroundImage})`,
                      backgroundSize: "cover",
                      backgroundPosition: "center",
                    }
                  : {}),
              }}
            >
              {currentSlide.layoutOverlay && (
                <img
                  src={currentSlide.layoutOverlay}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="pointer-events-none absolute inset-0 size-full select-none"
                />
              )}
              {currentSlide.elements.map((el) => {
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
                      if (
                        selectedElementId === el.id &&
                        (el.kind === "text" || el.kind === "shape")
                      ) {
                        setEditingElementId(el.id);
                      } else {
                        setSelectedElementId(el.id);
                        setEditingElementId(null);
                      }
                    }}
                    onDoubleClick={(e) => {
                      if (mode !== "interactive") return;
                      e.stopPropagation();
                      if (el.kind === "text" || el.kind === "shape") {
                        setSelectedElementId(el.id);
                        setEditingElementId(el.id);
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
                          updateElement(el.id, (item) => {
                            if (item.kind !== "text" && item.kind !== "shape") return item;
                            return {
                              ...item,
                              paragraphs: plainTextToParagraphs(nextVal, item.paragraphs),
                            };
                          });
                        }}
                        onBlur={() => setEditingElementId(null)}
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
                          fontFamily: cssFontFamily(
                            primaryParagraphStyle(el.paragraphs).fontFamily,
                          ),
                          lineHeight: 1.28,
                          fontWeight: primaryParagraphStyle(el.paragraphs).bold ? 700 : 400,
                          fontStyle: primaryParagraphStyle(el.paragraphs).italic
                            ? "italic"
                            : "normal",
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
                              setSelectedElementId(el.id);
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
                                        fontWeight:
                                          isHeader && st?.headerBold !== false ? 700 : 400,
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
                                              updateElement(el.id, (item) => {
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

          {/* Speaker notes drawer */}
          {showNotes && (
            <div
              data-slot="presentation-notes"
              className="bg-background flex h-28 shrink-0 flex-col border-t"
            >
              <div className="text-muted-foreground flex items-center justify-between border-b px-3 py-1 text-[11px] font-medium">
                <span>Speaker notes — Slide {safeIndex + 1}</span>
              </div>
              {mode === "interactive" ? (
                <textarea
                  value={currentSlide.notes}
                  onChange={(e) => {
                    const nextNotes = e.target.value;
                    updateCurrentSlide((s) => ({ ...s, notes: nextNotes }));
                  }}
                  placeholder="Add speaker notes for this slide…"
                  aria-label="Speaker notes"
                  className="placeholder:text-muted-foreground/60 min-h-0 flex-1 resize-none bg-transparent px-3 py-2 text-xs outline-none"
                />
              ) : (
                <div className="text-muted-foreground min-h-0 flex-1 overflow-y-auto px-3 py-2 text-xs whitespace-pre-wrap">
                  {currentSlide.notes || (
                    <span className="italic opacity-60">No speaker notes.</span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
