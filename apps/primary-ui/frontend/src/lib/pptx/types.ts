export interface SlideTextParagraph {
  text: string;
  bullet?: boolean;
  align?: "left" | "center" | "right";
  bold?: boolean;
  italic?: boolean;
  fontSize?: number;
  fontFamily?: string;
  color?: string;
}

export type SlideElementKind = "text" | "shape" | "image" | "table";

export interface SlideElementBase {
  id: string;
  kind: SlideElementKind;
  /** Position and size as percentages of slide dimensions (0–100). */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SlideTextElement extends SlideElementBase {
  kind: "text";
  role?: "title" | "subtitle" | "body" | "caption";
  paragraphs: SlideTextParagraph[];
  fillColor?: string;
  borderColor?: string;
  valign?: "top" | "middle" | "bottom";
}

export interface SlideShapeElement extends SlideElementBase {
  kind: "shape";
  shape: "rect" | "roundRect" | "ellipse";
  fillColor: string;
  borderColor?: string;
  paragraphs: SlideTextParagraph[];
}

export interface SlideImageElement extends SlideElementBase {
  kind: "image";
  /** Data URL (`data:image/png;base64,...`). */
  src: string;
  alt?: string;
}

export interface SlideTableStyle {
  headerBg?: string;
  headerColor?: string;
  headerBold?: boolean;
  bodyBg?: string;
  bandBg?: string;
  bodyColor?: string;
  borderColor?: string;
  insideHBorderColor?: string;
  insideVBorderColor?: string;
  align?: "left" | "center" | "right";
  fontSize?: number;
  fontFamily?: string;
  colWidthsPct?: number[];
}

export interface SlideTableElement extends SlideElementBase {
  kind: "table";
  rows: string[][];
  style?: SlideTableStyle;
}

export type SlideElement =
  SlideTextElement | SlideShapeElement | SlideImageElement | SlideTableElement;

export interface PresentationSlide {
  id: string;
  background?: string;
  /** Optional full-bleed background image data URL (e.g. from slide or slideLayout). */
  backgroundImage?: string;
  /** Optional vector SVG data URL for decorative layout/master lines, curves, and washes. */
  layoutOverlay?: string;
  elements: SlideElement[];
  notes: string;
}

export interface PresentationData {
  widthInches: number;
  heightInches: number;
  themeFonts?: {
    major: string;
    minor: string;
  };
  slides: PresentationSlide[];
}
