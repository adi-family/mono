import type JSZip from "jszip";
import type { SlideTableStyle, SlideTextElement } from "./types";
import {
  findChild,
  findChildren,
  findDescendant,
  findDescendants,
  parseXml,
  relsPathFor,
  type XmlNode,
} from "./xml";

export interface RelEntry {
  id: string;
  type: string;
  target: string;
}

export async function readRels(zip: JSZip, partPath: string): Promise<Map<string, RelEntry>> {
  const map = new Map<string, RelEntry>();
  const file = zip.file(relsPathFor(partPath));
  if (!file) return map;
  const xml = await file.async("string");
  const doc = parseXml(xml);
  for (const rel of findDescendants(doc, "Relationship")) {
    const id = rel.attrs.Id;
    const type = rel.attrs.Type ?? "";
    const target = rel.attrs.Target ?? "";
    if (id) {
      map.set(id, { id, type, target });
    }
  }
  return map;
}

const DEFAULT_THEME_COLORS: Record<string, string> = {
  dk1: "#0f172a",
  tx1: "#0f172a",
  lt1: "#ffffff",
  bg1: "#ffffff",
  dk2: "#334155",
  tx2: "#334155",
  lt2: "#f1f5f9",
  bg2: "#f1f5f9",
  accent1: "#2563eb",
  accent2: "#dc2626",
  accent3: "#16a34a",
  accent4: "#9333ea",
  accent5: "#0891b2",
  accent6: "#ea580c",
};

export interface ThemeFonts {
  major: string;
  minor: string;
}

export const DEFAULT_THEME_FONTS: ThemeFonts = {
  major: "Inter",
  minor: "Inter",
};

export function resolveTypeface(
  raw: string | undefined,
  themeFonts: ThemeFonts,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === "+mj-lt" || trimmed === "+mj-ea" || trimmed === "+mj-cs") {
    return themeFonts.major;
  }
  if (trimmed === "+mn-lt" || trimmed === "+mn-ea" || trimmed === "+mn-cs") {
    return themeFonts.minor;
  }
  return trimmed;
}

export async function readTheme(
  zip: JSZip,
): Promise<{ colors: Record<string, string>; fonts: ThemeFonts }> {
  const colors = { ...DEFAULT_THEME_COLORS };
  const fonts: ThemeFonts = { ...DEFAULT_THEME_FONTS };
  const themeFile = zip.file("ppt/theme/theme1.xml");
  if (!themeFile) return { colors, fonts };
  const doc = parseXml(await themeFile.async("string"));
  const clrScheme = findDescendant(doc, "clrScheme");
  if (clrScheme) {
    for (const entry of clrScheme.children) {
      const srgb = findChild(entry, "srgbClr");
      const sys = findChild(entry, "sysClr");
      const val = srgb?.attrs.val ?? sys?.attrs.lastClr;
      if (val && /^[0-9a-fA-F]{6}$/.test(val)) {
        colors[entry.local] = `#${val.toLowerCase()}`;
      }
    }
  }
  if (colors.dk1) colors.tx1 = colors.dk1;
  if (colors.lt1) colors.bg1 = colors.lt1;
  if (colors.dk2) colors.tx2 = colors.dk2;
  if (colors.lt2) colors.bg2 = colors.lt2;

  const fontScheme = findDescendant(doc, "fontScheme");
  if (fontScheme) {
    const majorLatin = findChild(findChild(fontScheme, "majorFont"), "latin")?.attrs.typeface;
    const minorLatin = findChild(findChild(fontScheme, "minorFont"), "latin")?.attrs.typeface;
    if (majorLatin?.trim()) fonts.major = majorLatin.trim();
    if (minorLatin?.trim()) fonts.minor = minorLatin.trim();
  }
  return { colors, fonts };
}

export interface InheritedTextStyle {
  align?: "left" | "center" | "right";
  bullet?: boolean;
  bold?: boolean;
  italic?: boolean;
  fontSize?: number;
  fontFamily?: string;
  color?: string;
}

export function extractFillWithOpacity(
  fillParent: XmlNode | undefined,
  themeColors: Record<string, string>,
): { color: string; opacity?: number } | undefined {
  if (!fillParent) return undefined;
  const solid = findChild(fillParent, "solidFill");
  if (!solid) return undefined;
  let color: string | undefined;
  let colorNode: XmlNode | undefined;
  const srgb = findChild(solid, "srgbClr");
  if (srgb?.attrs.val && /^[0-9a-fA-F]{6}$/.test(srgb.attrs.val)) {
    color = `#${srgb.attrs.val.toLowerCase()}`;
    colorNode = srgb;
  } else {
    const scheme = findChild(solid, "schemeClr");
    if (scheme?.attrs.val && themeColors[scheme.attrs.val]) {
      color = themeColors[scheme.attrs.val];
      colorNode = scheme;
    }
  }
  if (!color) return undefined;
  const alphaNode = findChild(colorNode, "alpha");
  const alphaVal = alphaNode?.attrs.val ? Number(alphaNode.attrs.val) : Number.NaN;
  const opacity = Number.isFinite(alphaVal)
    ? Math.max(0, Math.min(1, alphaVal / 100_000))
    : undefined;
  return opacity !== undefined && opacity < 1 ? { color, opacity } : { color };
}

export function extractColorFromFill(
  fillParent: XmlNode | undefined,
  themeColors: Record<string, string>,
): string | undefined {
  return extractFillWithOpacity(fillParent, themeColors)?.color;
}

function parseLevelStyle(
  pPr: XmlNode | undefined,
  themeColors: Record<string, string>,
  themeFonts: ThemeFonts,
): InheritedTextStyle {
  if (!pPr) return {};
  const style: InheritedTextStyle = {};
  const algn = pPr.attrs.algn;
  if (algn === "ctr") style.align = "center";
  else if (algn === "r") style.align = "right";
  else if (algn === "l") style.align = "left";

  if (findChild(pPr, "buNone")) style.bullet = false;
  else if (findChild(pPr, "buChar") || findChild(pPr, "buAutoNum")) style.bullet = true;

  const defRPr = findChild(pPr, "defRPr");
  if (defRPr) {
    if (defRPr.attrs.b !== undefined) {
      style.bold = defRPr.attrs.b === "1" || defRPr.attrs.b === "true";
    }
    if (defRPr.attrs.i !== undefined) {
      style.italic = defRPr.attrs.i === "1" || defRPr.attrs.i === "true";
    }
    if (defRPr.attrs.sz) {
      const hundredths = Number(defRPr.attrs.sz);
      if (Number.isFinite(hundredths) && hundredths > 0) {
        style.fontSize = Math.round(hundredths / 100);
      }
    }
    const clr = extractColorFromFill(defRPr, themeColors);
    if (clr) style.color = clr;
    const latin = findChild(defRPr, "latin")?.attrs.typeface;
    const resolved = resolveTypeface(latin, themeFonts);
    if (resolved) style.fontFamily = resolved;
  }
  return style;
}

export function parseLstStyleLevels(
  lstStyle: XmlNode | undefined,
  themeColors: Record<string, string>,
  themeFonts: ThemeFonts,
): Record<number, InheritedTextStyle> {
  const levels: Record<number, InheritedTextStyle> = {};
  if (!lstStyle) return levels;
  for (let lvl = 1; lvl <= 9; lvl += 1) {
    const node = findChild(lstStyle, `lvl${lvl}pPr`);
    if (node) {
      levels[lvl - 1] = parseLevelStyle(node, themeColors, themeFonts);
    }
  }
  return levels;
}

export function mergeInheritedStyles(
  ...styles: (InheritedTextStyle | undefined)[]
): InheritedTextStyle {
  const out: InheritedTextStyle = {};
  for (const s of styles) {
    if (!s) continue;
    if (s.align !== undefined) out.align = s.align;
    if (s.bullet !== undefined) out.bullet = s.bullet;
    if (s.bold !== undefined) out.bold = s.bold;
    if (s.italic !== undefined) out.italic = s.italic;
    if (s.fontSize !== undefined) out.fontSize = s.fontSize;
    if (s.fontFamily !== undefined) out.fontFamily = s.fontFamily;
    if (s.color !== undefined) out.color = s.color;
  }
  return out;
}

export interface MasterTextStyles {
  title: Record<number, InheritedTextStyle>;
  body: Record<number, InheritedTextStyle>;
  other: Record<number, InheritedTextStyle>;
}

export async function readMasterTextStyles(
  zip: JSZip,
  themeColors: Record<string, string>,
  themeFonts: ThemeFonts,
): Promise<MasterTextStyles> {
  const empty: MasterTextStyles = { title: {}, body: {}, other: {} };
  const masterFile = zip.file("ppt/slideMasters/slideMaster1.xml");
  if (!masterFile) return empty;
  const doc = parseXml(await masterFile.async("string"));
  const txStyles = findDescendant(doc, "txStyles");
  if (!txStyles) return empty;
  return {
    title: parseLstStyleLevels(findChild(txStyles, "titleStyle"), themeColors, themeFonts),
    body: parseLstStyleLevels(findChild(txStyles, "bodyStyle"), themeColors, themeFonts),
    other: parseLstStyleLevels(findChild(txStyles, "otherStyle"), themeColors, themeFonts),
  };
}

export interface LayoutPlaceholderInfo {
  valign?: SlideTextElement["valign"];
  levels: Record<number, InheritedTextStyle>;
  box?: { x: number; y: number; w: number; h: number };
}

function svgTransformForXfrm(
  xfrm: XmlNode | undefined,
  x: number,
  y: number,
  cx: number,
  cy: number,
): string {
  if (!xfrm) return "";
  const rotRaw = Number(xfrm.attrs.rot);
  const rotDeg = Number.isFinite(rotRaw) && rotRaw !== 0 ? rotRaw / 60_000 : 0;
  const flipH = xfrm.attrs.flipH === "1" || xfrm.attrs.flipH === "true";
  const flipV = xfrm.attrs.flipV === "1" || xfrm.attrs.flipV === "true";
  if (!rotDeg && !flipH && !flipV) return "";
  const midX = x + cx / 2;
  const midY = y + cy / 2;
  const parts: string[] = [];
  if (rotDeg) parts.push(`rotate(${rotDeg} ${midX} ${midY})`);
  if (flipH || flipV) {
    parts.push(
      `translate(${midX} ${midY}) scale(${flipH ? -1 : 1} ${flipV ? -1 : 1}) translate(${-midX} ${-midY})`,
    );
  }
  return ` transform="${parts.join(" ")}"`;
}

function renderCustomGeomPathsSvg(
  custGeom: XmlNode,
  x: number,
  y: number,
  cx: number,
  cy: number,
  baseFillAttr: string,
  baseStrokeAttr: string,
  transformAttr: string,
): string[] {
  const pathLst = findChild(custGeom, "pathLst");
  if (!pathLst) return [];
  const out: string[] = [];

  for (const pathNode of findChildren(pathLst, "path")) {
    const pw = Number(pathNode.attrs.w);
    const ph = Number(pathNode.attrs.h);
    const sx = Number.isFinite(pw) && pw > 0 ? cx / pw : 1;
    const sy = Number.isFinite(ph) && ph > 0 ? cy / ph : 1;
    const mapX = (v: string | undefined) => Math.round(x + (Number(v) || 0) * sx);
    const mapY = (v: string | undefined) => Math.round(y + (Number(v) || 0) * sy);

    const cmds: string[] = [];
    for (const cmd of pathNode.children) {
      if (cmd.local === "moveTo") {
        const pt = findChild(cmd, "pt");
        if (pt) cmds.push(`M${mapX(pt.attrs.x)} ${mapY(pt.attrs.y)}`);
      } else if (cmd.local === "lnTo") {
        const pt = findChild(cmd, "pt");
        if (pt) cmds.push(`L${mapX(pt.attrs.x)} ${mapY(pt.attrs.y)}`);
      } else if (cmd.local === "cubicBezTo") {
        const pts = findChildren(cmd, "pt");
        if (pts.length === 3) {
          cmds.push(
            `C${mapX(pts[0].attrs.x)} ${mapY(pts[0].attrs.y)} ${mapX(pts[1].attrs.x)} ${mapY(pts[1].attrs.y)} ${mapX(pts[2].attrs.x)} ${mapY(pts[2].attrs.y)}`,
          );
        }
      } else if (cmd.local === "quadBezTo") {
        const pts = findChildren(cmd, "pt");
        if (pts.length === 2) {
          cmds.push(
            `Q${mapX(pts[0].attrs.x)} ${mapY(pts[0].attrs.y)} ${mapX(pts[1].attrs.x)} ${mapY(pts[1].attrs.y)}`,
          );
        }
      } else if (cmd.local === "close") {
        cmds.push("Z");
      }
    }
    if (cmds.length === 0) continue;
    const fillAttr = pathNode.attrs.fill === "none" ? 'fill="none"' : baseFillAttr;
    const strokeAttr = pathNode.attrs.stroke === "0" ? 'stroke="none"' : baseStrokeAttr;
    out.push(`<path d="${cmds.join(" ")}" ${fillAttr} ${strokeAttr}${transformAttr}/>`);
  }
  return out;
}

function renderDecorativeShapeToSvg(node: XmlNode, themeColors: Record<string, string>): string[] {
  const spPr = findChild(node, "spPr");
  const xfrm = findChild(spPr, "xfrm");
  const off = findChild(xfrm, "off");
  const ext = findChild(xfrm, "ext");
  if (!off || !ext) return [];
  const x = Number(off.attrs.x);
  const y = Number(off.attrs.y);
  const cx = Number(ext.attrs.cx);
  const cy = Number(ext.attrs.cy);
  if (![x, y, cx, cy].every(Number.isFinite)) return [];

  const transformAttr = svgTransformForXfrm(xfrm, x, y, cx, cy);

  // Fill
  const hasNoFill = Boolean(findChild(spPr, "noFill"));
  const fillInfo = hasNoFill ? undefined : extractFillWithOpacity(spPr, themeColors);
  const fillAttr = fillInfo
    ? `fill="${fillInfo.color}"${fillInfo.opacity !== undefined ? ` fill-opacity="${fillInfo.opacity}"` : ""}`
    : 'fill="none"';

  // Stroke
  const ln = findChild(spPr, "ln");
  const lnNoFill = Boolean(findChild(ln, "noFill"));
  let strokeInfo = lnNoFill ? undefined : extractFillWithOpacity(ln, themeColors);
  if (!strokeInfo && !lnNoFill) {
    const lnRef = findChild(findChild(node, "style"), "lnRef");
    if (lnRef && lnRef.attrs.idx && lnRef.attrs.idx !== "0") {
      const refScheme = findChild(lnRef, "schemeClr")?.attrs.val;
      const refSrgb = findChild(lnRef, "srgbClr")?.attrs.val;
      if (refSrgb && /^[0-9a-fA-F]{6}$/.test(refSrgb)) {
        strokeInfo = { color: `#${refSrgb.toLowerCase()}` };
      } else if (refScheme && themeColors[refScheme]) {
        strokeInfo = { color: themeColors[refScheme] };
      }
    }
  }
  const lnWidth = Number(ln?.attrs.w);
  const strokeWidth = Number.isFinite(lnWidth) && lnWidth > 0 ? lnWidth : 12_700;
  const dashVal = findChild(ln, "prstDash")?.attrs.val;
  const dashAttr =
    dashVal && dashVal !== "solid"
      ? ` stroke-dasharray="${Math.round(strokeWidth * 4)} ${Math.round(strokeWidth * 3)}"`
      : "";
  const strokeAttr = strokeInfo
    ? `stroke="${strokeInfo.color}" stroke-width="${strokeWidth}" stroke-linecap="butt" stroke-linejoin="miter"${strokeInfo.opacity !== undefined ? ` stroke-opacity="${strokeInfo.opacity}"` : ""}${dashAttr}`
    : 'stroke="none"';

  if (node.local === "cxnSp") {
    if (!strokeInfo) return [];
    return [
      `<line x1="${x}" y1="${y}" x2="${x + cx}" y2="${y + cy}" ${strokeAttr}${transformAttr}/>`,
    ];
  }

  const custGeom = findChild(spPr, "custGeom");
  if (custGeom) {
    return renderCustomGeomPathsSvg(custGeom, x, y, cx, cy, fillAttr, strokeAttr, transformAttr);
  }

  const prst = findChild(spPr, "prstGeom")?.attrs.prst;
  if (prst === "line") {
    if (!strokeInfo) return [];
    return [
      `<line x1="${x}" y1="${y}" x2="${x + cx}" y2="${y + cy}" ${strokeAttr}${transformAttr}/>`,
    ];
  }
  if (prst === "ellipse") {
    if (!fillInfo && !strokeInfo) return [];
    return [
      `<ellipse cx="${x + cx / 2}" cy="${y + cy / 2}" rx="${cx / 2}" ry="${cy / 2}" ${fillAttr} ${strokeAttr}${transformAttr}/>`,
    ];
  }
  if (prst === "roundRect") {
    if (!fillInfo && !strokeInfo) return [];
    const r = Math.round(Math.min(cx, cy) * 0.12);
    return [
      `<rect x="${x}" y="${y}" width="${cx}" height="${cy}" rx="${r}" ry="${r}" ${fillAttr} ${strokeAttr}${transformAttr}/>`,
    ];
  }
  if (prst === "rect") {
    if (!fillInfo && !strokeInfo) return [];
    return [
      `<rect x="${x}" y="${y}" width="${cx}" height="${cy}" ${fillAttr} ${strokeAttr}${transformAttr}/>`,
    ];
  }

  return [];
}

export function buildLayoutSvgDataUrl(
  spTree: XmlNode | undefined,
  widthEmu: number,
  heightEmu: number,
  themeColors: Record<string, string>,
): string | undefined {
  if (!spTree) return undefined;
  const svgParts: string[] = [];

  const walk = (container: XmlNode) => {
    for (const child of container.children) {
      if (child.local === "grpSp") {
        walk(child);
        continue;
      }
      if (child.local === "cxnSp") {
        svgParts.push(...renderDecorativeShapeToSvg(child, themeColors));
        continue;
      }
      if (child.local === "sp") {
        // Skip text placeholders (titles, body, slide numbers) — only render decorative shapes
        const ph = findDescendant(findChild(child, "nvSpPr"), "ph");
        if (ph) continue;
        svgParts.push(...renderDecorativeShapeToSvg(child, themeColors));
      }
    }
  };

  walk(spTree);
  if (svgParts.length === 0) return undefined;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthEmu} ${heightEmu}" preserveAspectRatio="none">${svgParts.join("")}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function extractColorNode(
  parent: XmlNode | undefined,
  themeColors: Record<string, string>,
): string | undefined {
  if (!parent) return undefined;
  const srgb = findChild(parent, "srgbClr");
  if (srgb?.attrs.val && /^[0-9a-fA-F]{6}$/.test(srgb.attrs.val)) {
    return `#${srgb.attrs.val.toLowerCase()}`;
  }
  const sys = findChild(parent, "sysClr");
  if (sys?.attrs.lastClr && /^[0-9a-fA-F]{6}$/.test(sys.attrs.lastClr)) {
    return `#${sys.attrs.lastClr.toLowerCase()}`;
  }
  const scheme = findChild(parent, "schemeClr");
  if (scheme?.attrs.val && themeColors[scheme.attrs.val]) {
    return themeColors[scheme.attrs.val];
  }
  const prst = findChild(parent, "prstClr");
  if (prst?.attrs.val === "black") return "#000000";
  if (prst?.attrs.val === "white") return "#ffffff";
  return undefined;
}

function extractTcStyleFill(
  tcStyle: XmlNode | undefined,
  themeColors: Record<string, string>,
): { color?: string; noFill?: boolean } {
  if (!tcStyle) return {};
  const fill = findChild(tcStyle, "fill");
  if (fill) {
    if (findChild(fill, "noFill")) return { noFill: true };
    const color = extractColorFromFill(fill, themeColors);
    if (color) return { color };
  }
  const fillRef = findChild(tcStyle, "fillRef");
  if (fillRef && fillRef.attrs.idx !== "0") {
    const color = extractColorNode(fillRef, themeColors);
    if (color) return { color };
  }
  return {};
}

function extractBorderColor(
  bdrSide: XmlNode | undefined,
  themeColors: Record<string, string>,
): { color?: string; noFill?: boolean } {
  if (!bdrSide) return {};
  const ln = findChild(bdrSide, "ln");
  if (ln) {
    if (findChild(ln, "noFill")) return { noFill: true };
    const color = extractColorFromFill(ln, themeColors);
    if (color) return { color };
  }
  const lnRef = findChild(bdrSide, "lnRef");
  if (lnRef && lnRef.attrs.idx !== "0") {
    const color = extractColorNode(lnRef, themeColors);
    if (color) return { color };
  }
  return {};
}

export async function readTableStyles(
  zip: JSZip,
  themeColors: Record<string, string>,
  themeFonts: ThemeFonts,
): Promise<Map<string, SlideTableStyle>> {
  const map = new Map<string, SlideTableStyle>();
  const file = zip.file("ppt/tableStyles.xml");
  if (!file) return map;
  const doc = parseXml(await file.async("string"));
  for (const tblStyle of findDescendants(doc, "tblStyle")) {
    const id = tblStyle.attrs.styleId;
    if (!id) continue;

    const wholeTbl = findChild(tblStyle, "wholeTbl");
    const firstRow = findChild(tblStyle, "firstRow");
    const band1H = findChild(tblStyle, "band1H");

    const wholeTx = findChild(wholeTbl, "tcTxStyle");
    const wholeTc = findChild(wholeTbl, "tcStyle");
    const wholeBdr = findChild(wholeTc, "tcBdr");
    const wholeFill = extractTcStyleFill(wholeTc, themeColors);

    const firstTx = findChild(firstRow, "tcTxStyle");
    const firstTc = findChild(firstRow, "tcStyle");
    const firstFill = extractTcStyleFill(firstTc, themeColors);

    const bandTc = findChild(band1H, "tcStyle");
    const bandBdr = findChild(bandTc, "tcBdr");
    const bandFill = extractTcStyleFill(bandTc, themeColors);

    const outerBdr =
      extractBorderColor(findChild(wholeBdr, "top"), themeColors).color ??
      extractBorderColor(findChild(wholeBdr, "bottom"), themeColors).color ??
      extractBorderColor(findChild(wholeBdr, "left"), themeColors).color;

    const insideHWhole = extractBorderColor(findChild(wholeBdr, "insideH"), themeColors);
    const insideHBand =
      extractBorderColor(findChild(bandBdr, "bottom"), themeColors).color ??
      extractBorderColor(findChild(bandBdr, "top"), themeColors).color;
    const insideH = insideHWhole.color ?? insideHBand;

    const insideVWhole = extractBorderColor(findChild(wholeBdr, "insideV"), themeColors);
    const insideV = insideVWhole.noFill ? undefined : insideVWhole.color;

    const fontIdx = findChild(wholeTx, "fontRef")?.attrs.idx;
    const fontFamily = fontIdx === "major" ? themeFonts.major : themeFonts.minor;

    map.set(id, {
      ...(firstFill.color ? { headerBg: firstFill.color } : {}),
      ...(extractColorNode(firstTx, themeColors)
        ? { headerColor: extractColorNode(firstTx, themeColors) }
        : {}),
      headerBold: firstTx?.attrs.b === "on" ? true : undefined,
      ...(wholeFill.color && !wholeFill.noFill ? { bodyBg: wholeFill.color } : {}),
      ...(bandFill.color && !bandFill.noFill ? { bandBg: bandFill.color } : {}),
      ...(extractColorNode(wholeTx, themeColors)
        ? { bodyColor: extractColorNode(wholeTx, themeColors) }
        : {}),
      ...(outerBdr ? { borderColor: outerBdr } : {}),
      ...(insideH ? { insideHBorderColor: insideH } : {}),
      ...(insideV ? { insideVBorderColor: insideV } : {}),
      fontFamily,
    });
  }
  return map;
}
