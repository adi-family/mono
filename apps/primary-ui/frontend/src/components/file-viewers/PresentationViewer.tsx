import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Plus } from "lucide-react";

import { Button } from "@design-system/ui";

import {
  createBlankSlide,
  type PresentationData,
  type PresentationSlide,
  type SlideElement,
  type SlideShapeElement,
  type SlideTextParagraph,
} from "../../lib/pptx-codec";
import { primaryParagraphStyle } from "./presentation/presentation-utils";
import { PresentationToolbar } from "./presentation/PresentationToolbar";
import { PresenterOverlay } from "./presentation/PresenterOverlay";
import {
  createImageElement,
  createShapeElement,
  createTableElement,
  createTextBoxElement,
  duplicateSlideData,
} from "./presentation/slide-mutations";
import { SlideStage } from "./presentation/SlideStage";
import { SlideThumbnail } from "./presentation/SlideThumbnail";
import { SpeakerNotesDrawer } from "./presentation/SpeakerNotesDrawer";

interface PresentationViewerProps {
  presentation: PresentationData;
  mode: "interactive" | "view";
  onChange?: (next: PresentationData) => void;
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

  const imageInputRef = useRef<HTMLInputElement>(null);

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
    commitSlides([...slides.slice(0, insertAt), fresh, ...slides.slice(insertAt)]);
    setActiveSlideIndex(insertAt);
  }

  function duplicateSlide() {
    const copy = duplicateSlideData(currentSlide);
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
    commitSlides(slides.filter((_, idx) => idx !== safeIndex));
    setActiveSlideIndex(Math.max(0, safeIndex - 1));
  }

  function addTextBox() {
    const el = createTextBoxElement();
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
    setEditingElementId(el.id);
  }

  function addShape(shape: SlideShapeElement["shape"]) {
    const el = createShapeElement(shape);
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function addTable() {
    const el = createTableElement();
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
      const el = createImageElement(src, file.name);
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

  const selectedTextStyle =
    selectedElement && (selectedElement.kind === "text" || selectedElement.kind === "shape")
      ? primaryParagraphStyle(selectedElement.paragraphs)
      : null;

  if (presenting) {
    return (
      <PresenterOverlay
        slide={currentSlide}
        slideIndex={safeIndex}
        slideCount={slides.length}
        aspectRatio={aspectRatio}
        onPrev={() => setActiveSlideIndex((i) => Math.max(0, i - 1))}
        onNext={() => setActiveSlideIndex((i) => Math.min(slides.length - 1, i + 1))}
        onExit={() => setPresenting(false)}
      />
    );
  }

  return (
    <div
      data-slot={mode === "interactive" ? "presentation-interactive" : "presentation-view"}
      className="flex min-h-0 flex-1 flex-col"
    >
      <PresentationToolbar
        mode={mode}
        safeIndex={safeIndex}
        slideCount={slides.length}
        currentSlide={currentSlide}
        selectedElement={selectedElement}
        selectedTextStyle={selectedTextStyle}
        showNotes={showNotes}
        imageInputRef={imageInputRef}
        onAddSlide={addSlide}
        onDuplicateSlide={duplicateSlide}
        onMoveSlide={moveSlide}
        onDeleteSlide={deleteSlide}
        onAddTextBox={addTextBox}
        onAddShape={addShape}
        onAddTable={addTable}
        onImagePicked={handleImagePicked}
        onUpdateSelectedParagraphs={updateSelectedParagraphs}
        onUpdateElement={updateElement}
        onDeleteElement={deleteElement}
        onUpdateCurrentSlide={updateCurrentSlide}
        onToggleNotes={() => setShowNotes((v) => !v)}
        onStartPresent={() => setPresenting(true)}
        onPrevSlide={() => setActiveSlideIndex((i) => Math.max(0, i - 1))}
        onNextSlide={() => setActiveSlideIndex((i) => Math.min(slides.length - 1, i + 1))}
      />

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
          <SlideStage
            slide={currentSlide}
            aspectRatio={aspectRatio}
            mode={mode}
            canMutate={Boolean(onChange)}
            selectedElementId={selectedElementId}
            editingElementId={editingElementId}
            onSelectElement={setSelectedElementId}
            onEditElement={setEditingElementId}
            onUpdateElement={updateElement}
          />

          {showNotes && (
            <SpeakerNotesDrawer
              slideIndex={safeIndex}
              notes={currentSlide.notes}
              mode={mode}
              onChangeNotes={(nextNotes) => updateCurrentSlide((s) => ({ ...s, notes: nextNotes }))}
            />
          )}
        </div>
      </div>
    </div>
  );
}
