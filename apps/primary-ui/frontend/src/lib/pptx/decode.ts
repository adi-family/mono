import JSZip from "jszip";
import { createBlankPresentation, createBlankSlide } from "./blank";
import {
  buildLayoutSvgDataUrl,
  extractColorFromFill,
  mergeInheritedStyles,
  parseLstStyleLevels,
  readMasterTextStyles,
  readRels,
  readTableStyles,
  readTheme,
  resolveTypeface,
  type InheritedTextStyle,
  type LayoutPlaceholderInfo,
  type RelEntry,
  type ThemeFonts,
} from "./theme";
import type {
  PresentationData,
  PresentationSlide,
  SlideElement,
  SlideTableStyle,
  SlideTextElement,
  SlideTextParagraph,
} from "./types";
import {
  collectNodeText,
  DEFAULT_HEIGHT_INCHES,
  DEFAULT_WIDTH_INCHES,
  EMU_PER_INCH,
  findChild,
  findChildren,
  findDescendant,
  findDescendants,
  mimeForExtension,
  parseXml,
  resolveZipPath,
  type XmlNode,
} from "./xml";

function clampPct(value: number, min = 0, max = 100): number {
  if (!Number.isFinite(value)) return min;
  return Math.round(Math.max(min, Math.min(max, value)) * 100) / 100;
}

function extractTransformPct(
  container: XmlNode | undefined,
  slideWidthEmu: number,
  slideHeightEmu: number,
): { x: number; y: number; w: number; h: number } | null {
  const xfrm = findChild(container, "xfrm");
  if (!xfrm) return null;
  const off = findChild(xfrm, "off");
  const ext = findChild(xfrm, "ext");
  if (!off || !ext) return null;
  const x = Number(off.attrs.x);
  const y = Number(off.attrs.y);
  const cx = Number(ext.attrs.cx);
  const cy = Number(ext.attrs.cy);
  if (![x, y, cx, cy].every(Number.isFinite) || cx <= 0 || cy <= 0) return null;
  return {
    x: clampPct((x / slideWidthEmu) * 100, -20, 100),
    y: clampPct((y / slideHeightEmu) * 100, -20, 100),
    w: clampPct((cx / slideWidthEmu) * 100, 2, 120),
    h: clampPct((cy / slideHeightEmu) * 100, 2, 120),
  };
}

function defaultBoxForRole(role: SlideTextElement["role"]): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  switch (role) {
    case "title":
      return { x: 6, y: 7, w: 88, h: 16 };
    case "subtitle":
      return { x: 6, y: 26, w: 88, h: 14 };
    case "caption":
      return { x: 6, y: 86, w: 88, h: 8 };
    default:
      return { x: 6, y: 26, w: 88, h: 62 };
  }
}

function parseParagraphs(
  txBody: XmlNode | undefined,
  themeColors: Record<string, string>,
  themeFonts: ThemeFonts,
  role?: SlideTextElement["role"],
  masterLevels?: Record<number, InheritedTextStyle>,
  layoutLevels?: Record<number, InheritedTextStyle>,
): SlideTextParagraph[] {
  if (!txBody) return [];
  const shapeLevels = parseLstStyleLevels(findChild(txBody, "lstStyle"), themeColors, themeFonts);
  const pNodes = findChildren(txBody, "p");
  const paragraphs: SlideTextParagraph[] = [];

  for (const p of pNodes) {
    const pPr = findChild(p, "pPr");
    const lvl = Number.isFinite(Number(pPr?.attrs.lvl)) ? Number(pPr?.attrs.lvl) : 0;
    const inherited = mergeInheritedStyles(
      masterLevels?.[lvl] ?? masterLevels?.[0],
      layoutLevels?.[lvl] ?? layoutLevels?.[0],
      shapeLevels[lvl] ?? shapeLevels[0],
    );

    const algn = pPr?.attrs.algn;
    const explicitAlign: SlideTextParagraph["align"] =
      algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "l" ? "left" : undefined;
    const align = explicitAlign ?? inherited.align;

    const hasBuNone = Boolean(findChild(pPr, "buNone"));
    const hasExplicitBullet =
      Boolean(findChild(pPr, "buChar")) || Boolean(findChild(pPr, "buAutoNum"));
    const bullet = hasBuNone
      ? undefined
      : hasExplicitBullet
        ? true
        : inherited.bullet
          ? true
          : undefined;

    let text = "";
    let bold: boolean | undefined;
    let italic: boolean | undefined;
    let fontSize: number | undefined;
    let fontFamily: string | undefined;
    let color: string | undefined;

    for (const child of p.children) {
      if (child.local === "r" || child.local === "fld") {
        const rPr = findChild(child, "rPr");
        const t = findChild(child, "t");
        if (t) text += t.text;
        if (rPr) {
          if (bold === undefined && rPr.attrs.b !== undefined) {
            bold = rPr.attrs.b === "1" || rPr.attrs.b === "true";
          }
          if (italic === undefined && rPr.attrs.i !== undefined) {
            italic = rPr.attrs.i === "1" || rPr.attrs.i === "true";
          }
          if (fontSize === undefined && rPr.attrs.sz) {
            const hundredths = Number(rPr.attrs.sz);
            if (Number.isFinite(hundredths) && hundredths > 0) {
              fontSize = Math.round(hundredths / 100);
            }
          }
          if (!fontFamily) {
            const latin = findChild(rPr, "latin")?.attrs.typeface;
            fontFamily = resolveTypeface(latin, themeFonts);
          }
          if (!color) {
            color = extractColorFromFill(rPr, themeColors);
          }
        }
      } else if (child.local === "br") {
        text += "\n";
      }
    }

    bold = bold ?? inherited.bold;
    italic = italic ?? inherited.italic;
    fontSize = fontSize ?? inherited.fontSize;
    fontFamily =
      fontFamily ??
      inherited.fontFamily ??
      (role === "title" ? themeFonts.major : themeFonts.minor);
    color = color ?? inherited.color;

    if (fontSize === undefined) {
      if (role === "title") fontSize = 34;
      else if (role === "subtitle") fontSize = 22;
    }
    const hasInheritedStyle = Boolean(
      (masterLevels && Object.keys(masterLevels).length > 0) ||
      (layoutLevels && Object.keys(layoutLevels).length > 0),
    );
    if (bold === undefined && role === "title" && !hasInheritedStyle) {
      bold = true;
    }

    paragraphs.push({
      text,
      ...(bullet ? { bullet } : {}),
      ...(align ? { align } : {}),
      ...(bold ? { bold } : {}),
      ...(italic ? { italic } : {}),
      ...(fontSize ? { fontSize } : {}),
      ...(fontFamily ? { fontFamily } : {}),
      ...(color ? { color } : {}),
    });
  }

  return paragraphs;
}

/** Decode a base64-encoded `.pptx` binary into structured editable slide data. */
export async function decodePptxBase64(base64: string): Promise<PresentationData> {
  if (!base64.trim()) return createBlankPresentation();
  const zip = await JSZip.loadAsync(base64.replace(/\s+/g, ""), { base64: true });

  const { colors: themeColors, fonts: themeFonts } = await readTheme(zip);
  const masterStyles = await readMasterTextStyles(zip, themeColors, themeFonts);
  const tableStyles = await readTableStyles(zip, themeColors, themeFonts);

  let widthEmu = Math.round(DEFAULT_WIDTH_INCHES * EMU_PER_INCH);
  let heightEmu = Math.round(DEFAULT_HEIGHT_INCHES * EMU_PER_INCH);
  const slidePaths: string[] = [];

  const presFile = zip.file("ppt/presentation.xml");
  if (presFile) {
    const presDoc = parseXml(await presFile.async("string"));
    const sldSz = findDescendant(presDoc, "sldSz");
    if (sldSz) {
      const cx = Number(sldSz.attrs.cx);
      const cy = Number(sldSz.attrs.cy);
      if (Number.isFinite(cx) && cx > 0 && Number.isFinite(cy) && cy > 0) {
        widthEmu = cx;
        heightEmu = cy;
      }
    }
    const presRels = await readRels(zip, "ppt/presentation.xml");
    const sldIds = findDescendants(presDoc, "sldId");
    for (const sldId of sldIds) {
      const rId = sldId.attrs["r:id"] ?? sldId.attrs.id;
      const rel = rId ? presRels.get(rId) : undefined;
      if (rel?.target) {
        const resolved = resolveZipPath("ppt/presentation.xml", rel.target);
        if (zip.file(resolved)) slidePaths.push(resolved);
      }
    }
  }

  // Fallback if presentation.xml didn't list slides cleanly.
  if (slidePaths.length === 0) {
    const discovered = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml$/i)?.[1] ?? 0);
        const nb = Number(b.match(/slide(\d+)\.xml$/i)?.[1] ?? 0);
        return na - nb;
      });
    slidePaths.push(...discovered);
  }

  const slides: PresentationSlide[] = [];

  for (let sIdx = 0; sIdx < slidePaths.length; sIdx += 1) {
    const slidePath = slidePaths[sIdx];
    const slideFile = zip.file(slidePath);
    if (!slideFile) continue;

    const slideDoc = parseXml(await slideFile.async("string"));
    const slideRels = await readRels(zip, slidePath);

    // Background color & optional background image (from slide or its linked slideLayout)
    const bgNode = findDescendant(slideDoc, "bg");
    const bgPr = findChild(bgNode, "bgPr");
    let background = extractColorFromFill(bgPr, themeColors);
    let backgroundImage: string | undefined;

    const readImageDataUrl = async (
      partPath: string,
      rels: Map<string, RelEntry>,
      rId: string | undefined,
    ): Promise<string | undefined> => {
      const rel = rId ? rels.get(rId) : undefined;
      if (!rel?.target) return undefined;
      const mediaPath = resolveZipPath(partPath, rel.target);
      const mediaFile = zip.file(mediaPath);
      if (!mediaFile) return undefined;
      const imgBase64 = await mediaFile.async("base64");
      return `data:${mimeForExtension(mediaPath)};base64,${imgBase64}`;
    };

    const slideBgBlip = findDescendant(findChild(bgPr, "blipFill"), "blip");
    if (slideBgBlip) {
      backgroundImage = await readImageDataUrl(
        slidePath,
        slideRels,
        slideBgBlip.attrs["r:embed"] ?? slideBgBlip.attrs.embed,
      );
    }

    const layoutPlaceholdersByIdx = new Map<string, LayoutPlaceholderInfo>();
    const layoutPlaceholdersByType = new Map<string, LayoutPlaceholderInfo>();
    let layoutOverlay: string | undefined;

    for (const rel of slideRels.values()) {
      if (rel.type.endsWith("/slideLayout")) {
        const layoutPath = resolveZipPath(slidePath, rel.target);
        const layoutFile = zip.file(layoutPath);
        if (layoutFile) {
          const layoutDoc = parseXml(await layoutFile.async("string"));
          const layoutRels = await readRels(zip, layoutPath);
          const layoutBgPr = findChild(findDescendant(layoutDoc, "bg"), "bgPr");
          if (!background) {
            background = extractColorFromFill(layoutBgPr, themeColors);
          }
          const layoutBgBlip = findDescendant(findChild(layoutBgPr, "blipFill"), "blip");
          if (layoutBgBlip && !backgroundImage) {
            backgroundImage = await readImageDataUrl(
              layoutPath,
              layoutRels,
              layoutBgBlip.attrs["r:embed"] ?? layoutBgBlip.attrs.embed,
            );
          }
          const layoutSpTree = findDescendant(layoutDoc, "spTree");
          if (!backgroundImage) {
            // Many PowerPoint templates place a full-bleed background <p:pic> in the slideLayout spTree.
            const layoutPics = findDescendants(layoutSpTree, "pic");
            for (const pic of layoutPics) {
              const box = extractTransformPct(findChild(pic, "spPr"), widthEmu, heightEmu);
              if (box && box.w >= 85 && box.h >= 85) {
                const blip = findDescendant(findChild(pic, "blipFill"), "blip");
                const url = await readImageDataUrl(
                  layoutPath,
                  layoutRels,
                  blip?.attrs["r:embed"] ?? blip?.attrs.embed,
                );
                if (url) {
                  backgroundImage = url;
                  break;
                }
              }
            }
          }
          layoutOverlay = buildLayoutSvgDataUrl(layoutSpTree, widthEmu, heightEmu, themeColors);
          // Extract placeholder typography & geometry defaults from the layout
          for (const sp of findDescendants(layoutSpTree, "sp")) {
            const ph = findDescendant(findChild(sp, "nvSpPr"), "ph");
            if (!ph) continue;
            const txBody = findChild(sp, "txBody");
            const anchor = findChild(txBody, "bodyPr")?.attrs.anchor;
            const info: LayoutPlaceholderInfo = {
              valign:
                anchor === "ctr"
                  ? "middle"
                  : anchor === "b"
                    ? "bottom"
                    : anchor === "t"
                      ? "top"
                      : undefined,
              levels: parseLstStyleLevels(findChild(txBody, "lstStyle"), themeColors, themeFonts),
              box: extractTransformPct(findChild(sp, "spPr"), widthEmu, heightEmu) ?? undefined,
            };
            if (ph.attrs.idx) layoutPlaceholdersByIdx.set(ph.attrs.idx, info);
            if (ph.attrs.type) layoutPlaceholdersByType.set(ph.attrs.type, info);
          }
        }
        break;
      }
    }

    background = background ?? "#ffffff";

    // Elements from spTree
    const elements: SlideElement[] = [];
    const spTree = findDescendant(slideDoc, "spTree");
    let elCounter = 0;

    const processContainer = async (container: XmlNode | undefined) => {
      if (!container) return;
      for (const child of container.children) {
        if (child.local === "grpSp") {
          await processContainer(child);
          continue;
        }

        if (child.local === "sp") {
          const nvSpPr = findChild(child, "nvSpPr");
          const nvPr = findChild(nvSpPr, "nvPr");
          const ph = findChild(nvPr, "ph");
          const phType = ph?.attrs.type;
          const phIdx = ph?.attrs.idx;
          if (phType === "sldNum" || phType === "dt" || phType === "ftr") continue;

          const layoutPh =
            (phIdx ? layoutPlaceholdersByIdx.get(phIdx) : undefined) ??
            (phType ? layoutPlaceholdersByType.get(phType) : undefined);

          const role: SlideTextElement["role"] =
            phType === "title" || phType === "ctrTitle"
              ? "title"
              : phType === "subTitle"
                ? "subtitle"
                : phType === "body" || phIdx !== undefined
                  ? "body"
                  : undefined;

          const masterLevels =
            role === "title"
              ? masterStyles.title
              : role === "body" || role === "subtitle"
                ? masterStyles.body
                : masterStyles.other;

          const spPr = findChild(child, "spPr");
          const txBody = findChild(child, "txBody");
          const box =
            extractTransformPct(spPr, widthEmu, heightEmu) ??
            layoutPh?.box ??
            defaultBoxForRole(role);
          const prstGeom = findChild(spPr, "prstGeom")?.attrs.prst;
          const fillColor = extractColorFromFill(spPr, themeColors);
          const ln = findChild(spPr, "ln");
          const borderColor = extractColorFromFill(ln, themeColors);
          const paragraphs = parseParagraphs(
            txBody,
            themeColors,
            themeFonts,
            role,
            masterLevels,
            layoutPh?.levels,
          );
          const hasText = paragraphs.some((p) => p.text.trim().length > 0);

          const isVisualShape =
            !role &&
            Boolean(fillColor || borderColor) &&
            (prstGeom === "rect" || prstGeom === "roundRect" || prstGeom === "ellipse");

          if (!hasText && !isVisualShape) continue;

          elCounter += 1;
          if (isVisualShape) {
            elements.push({
              id: `s${sIdx + 1}-el${elCounter}`,
              kind: "shape",
              shape:
                prstGeom === "ellipse"
                  ? "ellipse"
                  : prstGeom === "roundRect"
                    ? "roundRect"
                    : "rect",
              x: box.x,
              y: box.y,
              w: box.w,
              h: box.h,
              fillColor: fillColor ?? "#e2e8f0",
              ...(borderColor ? { borderColor } : {}),
              paragraphs,
            });
          } else {
            const bodyPr = findChild(txBody, "bodyPr");
            const anchor = bodyPr?.attrs.anchor;
            const valign: SlideTextElement["valign"] =
              anchor === "ctr"
                ? "middle"
                : anchor === "b"
                  ? "bottom"
                  : anchor === "t"
                    ? "top"
                    : (layoutPh?.valign ?? "top");
            elements.push({
              id: `s${sIdx + 1}-el${elCounter}`,
              kind: "text",
              ...(role ? { role } : {}),
              x: box.x,
              y: box.y,
              w: box.w,
              h: box.h,
              paragraphs: paragraphs.length > 0 ? paragraphs : [{ text: "" }],
              ...(fillColor ? { fillColor } : {}),
              ...(borderColor ? { borderColor } : {}),
              valign,
            });
          }
          continue;
        }

        if (child.local === "pic") {
          const blipFill = findChild(child, "blipFill");
          const blip = findChild(blipFill, "blip");
          const rId = blip?.attrs["r:embed"] ?? blip?.attrs.embed;
          const rel = rId ? slideRels.get(rId) : undefined;
          if (!rel?.target) continue;
          const mediaPath = resolveZipPath(slidePath, rel.target);
          const mediaFile = zip.file(mediaPath);
          if (!mediaFile) continue;
          const imgBase64 = await mediaFile.async("base64");
          const mime = mimeForExtension(mediaPath);
          const spPr = findChild(child, "spPr");
          const box = extractTransformPct(spPr, widthEmu, heightEmu) ?? {
            x: 15,
            y: 20,
            w: 70,
            h: 60,
          };
          const cNvPr = findDescendant(findChild(child, "nvPicPr"), "cNvPr");
          elCounter += 1;
          elements.push({
            id: `s${sIdx + 1}-el${elCounter}`,
            kind: "image",
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            src: `data:${mime};base64,${imgBase64}`,
            alt: cNvPr?.attrs.descr || cNvPr?.attrs.name || undefined,
          });
          continue;
        }

        if (child.local === "graphicFrame") {
          const tbl = findDescendant(child, "tbl");
          if (!tbl) continue;
          const tblPr = findChild(tbl, "tblPr");
          const styleId = findChild(tblPr, "tableStyleId")?.text.trim();
          const baseStyle = styleId ? tableStyles.get(styleId) : undefined;
          const useFirstRow = tblPr?.attrs.firstRow !== "0";
          const useBandRow = tblPr?.attrs.bandRow === "1";

          const gridCols = findChildren(findChild(tbl, "tblGrid"), "gridCol")
            .map((c) => Number(c.attrs.w))
            .filter((w) => Number.isFinite(w) && w > 0);
          const totalGridW = gridCols.reduce((sum, w) => sum + w, 0);
          const colWidthsPct =
            totalGridW > 0
              ? gridCols.map((w) => Math.round((w / totalGridW) * 10000) / 100)
              : undefined;

          const rows: string[][] = [];
          let cellAlign: SlideTableStyle["align"] | undefined;
          let cellFontSize: number | undefined;
          let cellFontFamily: string | undefined;
          let explicitHeaderBg: string | undefined;
          let explicitBodyBg: string | undefined;
          let explicitBodyColor: string | undefined;

          const trNodes = findChildren(tbl, "tr");
          trNodes.forEach((tr, ri) => {
            const tcNodes = findChildren(tr, "tc");
            const cells = tcNodes.map((tc) => {
              const tcPr = findChild(tc, "tcPr");
              const cellFill = extractColorFromFill(tcPr, themeColors);
              if (ri === 0 && cellFill && !explicitHeaderBg) explicitHeaderBg = cellFill;
              if (ri > 0 && cellFill && !explicitBodyBg) explicitBodyBg = cellFill;

              const pNode = findDescendant(tc, "p");
              const pPr = findChild(pNode, "pPr");
              if (!cellAlign && pPr?.attrs.algn) {
                cellAlign =
                  pPr.attrs.algn === "ctr" ? "center" : pPr.attrs.algn === "r" ? "right" : "left";
              }
              const rPr = findDescendant(pNode, "rPr");
              if (!cellFontSize && rPr?.attrs.sz) {
                const sz = Number(rPr.attrs.sz);
                if (Number.isFinite(sz) && sz > 0) cellFontSize = Math.round(sz / 100);
              }
              if (!cellFontFamily) {
                const latin = findChild(rPr, "latin")?.attrs.typeface;
                cellFontFamily = resolveTypeface(latin, themeFonts);
              }
              if (ri > 0 && !explicitBodyColor) {
                explicitBodyColor = extractColorFromFill(rPr, themeColors);
              }
              return collectNodeText(tc);
            });
            if (cells.length > 0) rows.push(cells);
          });
          if (rows.length === 0) continue;

          const style: SlideTableStyle = {
            ...(useFirstRow && (explicitHeaderBg ?? baseStyle?.headerBg)
              ? { headerBg: explicitHeaderBg ?? baseStyle?.headerBg }
              : {}),
            ...(useFirstRow && baseStyle?.headerColor
              ? { headerColor: baseStyle.headerColor }
              : {}),
            ...(useFirstRow && baseStyle?.headerBold ? { headerBold: true } : {}),
            ...((explicitBodyBg ?? baseStyle?.bodyBg)
              ? { bodyBg: explicitBodyBg ?? baseStyle?.bodyBg }
              : {}),
            ...(useBandRow && baseStyle?.bandBg ? { bandBg: baseStyle.bandBg } : {}),
            ...((explicitBodyColor ?? baseStyle?.bodyColor)
              ? { bodyColor: explicitBodyColor ?? baseStyle?.bodyColor }
              : {}),
            ...(baseStyle?.borderColor ? { borderColor: baseStyle.borderColor } : {}),
            ...(baseStyle?.insideHBorderColor
              ? { insideHBorderColor: baseStyle.insideHBorderColor }
              : {}),
            ...(baseStyle?.insideVBorderColor
              ? { insideVBorderColor: baseStyle.insideVBorderColor }
              : {}),
            ...(cellAlign ? { align: cellAlign } : {}),
            ...(cellFontSize ? { fontSize: cellFontSize } : {}),
            fontFamily: cellFontFamily ?? baseStyle?.fontFamily ?? themeFonts.minor,
            ...(colWidthsPct ? { colWidthsPct } : {}),
          };

          const box = extractTransformPct(child, widthEmu, heightEmu) ?? {
            x: 8,
            y: 24,
            w: 84,
            h: 56,
          };
          elCounter += 1;
          elements.push({
            id: `s${sIdx + 1}-el${elCounter}`,
            kind: "table",
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            rows,
            style,
          });
        }
      }
    };

    await processContainer(spTree);

    // Speaker notes
    let notes = "";
    for (const rel of slideRels.values()) {
      if (rel.type.endsWith("/notesSlide")) {
        const notesPath = resolveZipPath(slidePath, rel.target);
        const notesFile = zip.file(notesPath);
        if (notesFile) {
          const notesDoc = parseXml(await notesFile.async("string"));
          const shapes = findDescendants(notesDoc, "sp");
          for (const sp of shapes) {
            const ph = findDescendant(sp, "ph");
            if (ph?.attrs.type === "body") {
              notes = collectNodeText(sp);
              break;
            }
          }
        }
        break;
      }
    }

    slides.push({
      id: `slide-${sIdx + 1}`,
      background,
      ...(backgroundImage ? { backgroundImage } : {}),
      ...(layoutOverlay ? { layoutOverlay } : {}),
      elements,
      notes,
    });
  }

  return {
    widthInches: Math.round((widthEmu / EMU_PER_INCH) * 10000) / 10000,
    heightInches: Math.round((heightEmu / EMU_PER_INCH) * 10000) / 10000,
    themeFonts,
    slides: slides.length > 0 ? slides : [createBlankSlide()],
  };
}
