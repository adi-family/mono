import {
  createSlideId,
  type PresentationSlide,
  type SlideElement,
  type SlideShapeElement,
  type SlideTableElement,
  type SlideTextElement,
} from "../../../lib/pptx-codec";

export function duplicateSlideData(slide: PresentationSlide): PresentationSlide {
  return {
    ...slide,
    id: createSlideId("slide"),
    elements: slide.elements.map((el) => ({
      ...el,
      id: createSlideId("el"),
      ...(el.kind === "text" || el.kind === "shape"
        ? { paragraphs: el.paragraphs.map((p) => ({ ...p })) }
        : {}),
      ...(el.kind === "table" ? { rows: el.rows.map((r) => [...r]) } : {}),
    })) as SlideElement[],
  };
}

export function createTextBoxElement(): SlideTextElement {
  return {
    id: createSlideId("el"),
    kind: "text",
    role: "body",
    x: 12,
    y: 34,
    w: 50,
    h: 20,
    paragraphs: [{ text: "New text box", fontSize: 20, color: "#0f172a" }],
  };
}

export function createShapeElement(shape: SlideShapeElement["shape"]): SlideShapeElement {
  return {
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
}

export function createTableElement(): SlideTableElement {
  return {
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
}

export function createImageElement(src: string, alt: string): SlideElement {
  return {
    id: createSlideId("el"),
    kind: "image",
    x: 20,
    y: 22,
    w: 50,
    h: 50,
    src,
    alt,
  };
}
