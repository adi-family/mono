import { cn } from "@design-system/ui";

import type { SlideElement } from "../../../lib/pptx-codec";
import { cssFontFamily } from "./presentation-utils";

export function SlideElementStatic({ element, scale }: { element: SlideElement; scale: number }) {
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
