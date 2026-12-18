import type { PresentationData, PresentationSlide } from "./types";
import { DEFAULT_HEIGHT_INCHES, DEFAULT_WIDTH_INCHES } from "./xml";

export function createSlideId(prefix = "slide"): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

export function createBlankSlide(
  title = "Slide Title",
  subtitle = "Click to add content",
): PresentationSlide {
  return {
    id: createSlideId("slide"),
    background: "#ffffff",
    notes: "",
    elements: [
      {
        id: createSlideId("el"),
        kind: "text",
        role: "title",
        x: 6,
        y: 8,
        w: 88,
        h: 16,
        paragraphs: [
          {
            text: title,
            bold: true,
            fontSize: 34,
            color: "#0f172a",
          },
        ],
      },
      {
        id: createSlideId("el"),
        kind: "text",
        role: "body",
        x: 6,
        y: 28,
        w: 88,
        h: 58,
        paragraphs: [
          {
            text: subtitle,
            fontSize: 20,
            color: "#334155",
          },
        ],
      },
    ],
  };
}

export function createBlankPresentation(): PresentationData {
  return {
    widthInches: DEFAULT_WIDTH_INCHES,
    heightInches: DEFAULT_HEIGHT_INCHES,
    slides: [createBlankSlide("Presentation Title", "Subtitle or presenter name")],
  };
}
