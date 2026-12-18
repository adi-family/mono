import { useEffect, useRef, useState } from "react";

import type { SlideTextParagraph } from "../../../lib/pptx-codec";

export const CANONICAL_SLIDE_WIDTH = 960;

export const FONT_PRESETS = [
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

export function cssFontFamily(font?: string): string | undefined {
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

export function useElementWidth<T extends HTMLElement>() {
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

export function paragraphsToPlainText(paragraphs: SlideTextParagraph[]): string {
  return paragraphs.map((p) => p.text).join("\n");
}

export function plainTextToParagraphs(
  text: string,
  template: SlideTextParagraph[],
): SlideTextParagraph[] {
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

export function primaryParagraphStyle(paragraphs: SlideTextParagraph[]): SlideTextParagraph {
  return paragraphs[0] ?? { text: "", fontSize: 18, color: "#0f172a" };
}
