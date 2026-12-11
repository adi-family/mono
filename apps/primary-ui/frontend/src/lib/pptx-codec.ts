import JSZip from "jszip";

const EMU_PER_INCH = 914_400;
const DEFAULT_WIDTH_INCHES = 13.3333;
const DEFAULT_HEIGHT_INCHES = 7.5;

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

// ---------------------------------------------------------------------------
// Minimal, dependency-free XML parser (works identically in browser & Bun)
// ---------------------------------------------------------------------------

interface XmlNode {
  tag: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        if (entity.startsWith("#x")) {
          const cp = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
        }
        if (entity.startsWith("#")) {
          const cp = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
        }
        return match;
    }
  });
}

function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: "#root", local: "#root", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      const tail = xml.slice(i);
      if (tail) stack[stack.length - 1].text += decodeXmlEntities(tail);
      break;
    }
    if (lt > i) {
      const textChunk = xml.slice(i, lt);
      stack[stack.length - 1].text += decodeXmlEntities(textChunk);
    }

    // Comments
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    // CDATA
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const cdata = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      stack[stack.length - 1].text += cdata;
      i = end < 0 ? len : end + 3;
      continue;
    }
    // Processing instructions / DOCTYPE
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }

    // Closing tag
    if (xml.startsWith("</", lt)) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt < 0) break;
      const closeName = xml.slice(lt + 2, gt).trim();
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].tag === closeName || stack[s].local === localName(closeName)) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag
    let pos = lt + 1;
    while (pos < len && !/[\s/>]/.test(xml[pos])) pos += 1;
    const tag = xml.slice(lt + 1, pos);
    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos])) pos += 1;
      if (pos >= len) break;
      if (xml[pos] === ">") {
        pos += 1;
        break;
      }
      if (xml[pos] === "/" && xml[pos + 1] === ">") {
        selfClosing = true;
        pos += 2;
        break;
      }
      const attrStart = pos;
      while (pos < len && !/[\s=/>]/.test(xml[pos])) pos += 1;
      const attrName = xml.slice(attrStart, pos);
      while (pos < len && /\s/.test(xml[pos])) pos += 1;
      let attrValue = "";
      if (xml[pos] === "=") {
        pos += 1;
        while (pos < len && /\s/.test(xml[pos])) pos += 1;
        const quote = xml[pos];
        if (quote === '"' || quote === "'") {
          pos += 1;
          const valStart = pos;
          const valEnd = xml.indexOf(quote, pos);
          if (valEnd < 0) {
            attrValue = decodeXmlEntities(xml.slice(valStart));
            pos = len;
          } else {
            attrValue = decodeXmlEntities(xml.slice(valStart, valEnd));
            pos = valEnd + 1;
          }
        } else {
          const valStart = pos;
          while (pos < len && !/[\s/>]/.test(xml[pos])) pos += 1;
          attrValue = decodeXmlEntities(xml.slice(valStart, pos));
        }
      }
      if (attrName) {
        attrs[attrName] = attrValue;
        const loc = localName(attrName);
        if (!(loc in attrs)) attrs[loc] = attrValue;
      }
    }

    const node: XmlNode = {
      tag,
      local: localName(tag),
      attrs,
      children: [],
      text: "",
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) {
      stack.push(node);
    }
    i = pos;
  }

  return root;
}

function findChild(node: XmlNode | undefined, local: string): XmlNode | undefined {
  return node?.children.find((c) => c.local === local);
}

function findChildren(node: XmlNode | undefined, local: string): XmlNode[] {
  return node ? node.children.filter((c) => c.local === local) : [];
}

function findDescendant(node: XmlNode | undefined, local: string): XmlNode | undefined {
  if (!node) return undefined;
  for (const child of node.children) {
    if (child.local === local) return child;
    const nested = findDescendant(child, local);
    if (nested) return nested;
  }
  return undefined;
}

function findDescendants(node: XmlNode | undefined, local: string, out: XmlNode[] = []): XmlNode[] {
  if (!node) return out;
  for (const child of node.children) {
    if (child.local === local) out.push(child);
    findDescendants(child, local, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Path & color helpers
// ---------------------------------------------------------------------------

function resolveZipPath(baseFile: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const baseParts = baseFile.split("/");
  baseParts.pop();
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  return baseParts.join("/");
}

function relsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  if (slash < 0) return `_rels/${partPath}.rels`;
  return `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`;
}

interface RelEntry {
  id: string;
  type: string;
  target: string;
}

async function readRels(zip: JSZip, partPath: string): Promise<Map<string, RelEntry>> {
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

interface ThemeFonts {
  major: string;
  minor: string;
}

const DEFAULT_THEME_FONTS: ThemeFonts = {
  major: "Inter",
  minor: "Inter",
};

function resolveTypeface(raw: string | undefined, themeFonts: ThemeFonts): string | undefined {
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

async function readTheme(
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

interface InheritedTextStyle {
  align?: "left" | "center" | "right";
  bullet?: boolean;
  bold?: boolean;
  italic?: boolean;
  fontSize?: number;
  fontFamily?: string;
  color?: string;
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

function parseLstStyleLevels(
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

function mergeInheritedStyles(...styles: (InheritedTextStyle | undefined)[]): InheritedTextStyle {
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

interface MasterTextStyles {
  title: Record<number, InheritedTextStyle>;
  body: Record<number, InheritedTextStyle>;
  other: Record<number, InheritedTextStyle>;
}

async function readMasterTextStyles(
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

interface LayoutPlaceholderInfo {
  valign?: SlideTextElement["valign"];
  levels: Record<number, InheritedTextStyle>;
  box?: { x: number; y: number; w: number; h: number };
}

function extractFillWithOpacity(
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

function extractColorFromFill(
  fillParent: XmlNode | undefined,
  themeColors: Record<string, string>,
): string | undefined {
  return extractFillWithOpacity(fillParent, themeColors)?.color;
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

function buildLayoutSvgDataUrl(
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

function mimeForExtension(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    default:
      return "image/png";
  }
}

function extensionForMime(mime: string): string {
  switch (mime.toLowerCase()) {
    case "image/jpeg":
    case "image/jpg":
      return "jpeg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
    default:
      return "png";
  }
}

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

function collectNodeText(node: XmlNode): string {
  const parts: string[] = [];
  for (const p of findDescendants(node, "p")) {
    let line = "";
    for (const child of p.children) {
      if (child.local === "r" || child.local === "fld") {
        const t = findChild(child, "t");
        if (t) line += t.text;
      } else if (child.local === "br") {
        line += "\n";
      }
    }
    parts.push(line);
  }
  return parts.join("\n").trim();
}

// ---------------------------------------------------------------------------
// PPTX Decoder
// ---------------------------------------------------------------------------

/** Decode a base64-encoded `.pptx` binary into structured editable slide data. */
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

async function readTableStyles(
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

// ---------------------------------------------------------------------------
// PPTX Encoder
// ---------------------------------------------------------------------------

function hexDigits(color: string | undefined, fallback = "0F172A"): string {
  if (!color) return fallback;
  const clean = color.replace(/^#/, "").trim();
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return clean.toUpperCase();
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return clean
      .split("")
      .map((c) => c + c)
      .join("")
      .toUpperCase();
  }
  return fallback;
}

function renderParagraphsXml(paragraphs: SlideTextParagraph[], defaultColor = "#0f172a"): string {
  const list = paragraphs.length > 0 ? paragraphs : [{ text: "" }];
  return list
    .map((p) => {
      const algnAttr =
        p.align === "center" ? ' algn="ctr"' : p.align === "right" ? ' algn="r"' : ' algn="l"';
      const buXml = p.bullet ? '<a:buChar char="•"/>' : "<a:buNone/>";
      const pPr = `<a:pPr${algnAttr}>${buXml}</a:pPr>`;
      const sz = Math.round((p.fontSize ?? 18) * 100);
      const bAttr = p.bold ? ' b="1"' : ' b="0"';
      const iAttr = p.italic ? ' i="1"' : ' i="0"';
      const clr = hexDigits(p.color ?? defaultColor);
      const fontXml = p.fontFamily ? `<a:latin typeface="${escapeXml(p.fontFamily)}"/>` : "";
      const rPr = `<a:rPr lang="en-US" sz="${sz}"${bAttr}${iAttr} dirty="0"><a:solidFill><a:srgbClr val="${clr}"/></a:solidFill>${fontXml}</a:rPr>`;
      const lines = p.text.split("\n");
      const runs = lines
        .map((line, idx) => {
          const runXml = `<a:r>${rPr}<a:t>${escapeXml(line)}</a:t></a:r>`;
          return idx < lines.length - 1 ? `${runXml}<a:br>${rPr}</a:br>` : runXml;
        })
        .join("");
      return `<a:p>${pPr}${runs}</a:p>`;
    })
    .join("");
}

function pctToEmu(pct: number, totalEmu: number): number {
  return Math.round((pct / 100) * totalEmu);
}

/** Encode structured presentation data into a spec-compliant base64-encoded `.pptx` binary. */
export async function encodePresentationToPptxBase64(data: PresentationData): Promise<string> {
  const zip = new JSZip();
  const slides = data.slides.length > 0 ? data.slides : [createBlankSlide()];
  const widthEmu = Math.round((data.widthInches || DEFAULT_WIDTH_INCHES) * EMU_PER_INCH);
  const heightEmu = Math.round((data.heightInches || DEFAULT_HEIGHT_INCHES) * EMU_PER_INCH);

  const imageExtensions = new Set<string>();
  const contentTypeOverrides: string[] = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ];

  const presRels: string[] = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>',
  ];
  const sldIdLst: string[] = [];

  let mediaCounter = 0;

  slides.forEach((slide, slideIdx) => {
    const num = slideIdx + 1;
    const presRelId = `rId${num + 2}`;
    presRels.push(
      `<Relationship Id="${presRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${num}.xml"/>`,
    );
    sldIdLst.push(`<p:sldId id="${256 + slideIdx}" r:id="${presRelId}"/>`);
    contentTypeOverrides.push(
      `<Override PartName="/ppt/slides/slide${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    );

    const slideRels: string[] = [
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    ];
    let nextSlideRel = 2;

    const shapesXml: string[] = [];
    let shapeId = 2;

    for (const el of slide.elements) {
      const x = pctToEmu(el.x, widthEmu);
      const y = pctToEmu(el.y, heightEmu);
      const cx = Math.max(10_000, pctToEmu(el.w, widthEmu));
      const cy = Math.max(10_000, pctToEmu(el.h, heightEmu));

      if (el.kind === "text") {
        const fillXml = el.fillColor
          ? `<a:solidFill><a:srgbClr val="${hexDigits(el.fillColor)}"/></a:solidFill>`
          : "<a:noFill/>";
        const lnXml = el.borderColor
          ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${hexDigits(el.borderColor)}"/></a:solidFill></a:ln>`
          : "";
        const anchorAttr =
          el.valign === "middle"
            ? ' anchor="ctr"'
            : el.valign === "bottom"
              ? ' anchor="b"'
              : ' anchor="t"';
        const phXml =
          el.role === "title"
            ? '<p:ph type="title"/>'
            : el.role === "subtitle"
              ? '<p:ph type="subTitle"/>'
              : el.role === "body"
                ? '<p:ph type="body"/>'
                : "";
        shapesXml.push(
          `<p:sp>` +
            `<p:nvSpPr><p:cNvPr id="${shapeId}" name="TextBox ${shapeId}"/><p:cNvSpPr txBox="1"/><p:nvPr>${phXml}</p:nvPr></p:nvSpPr>` +
            `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fillXml}${lnXml}</p:spPr>` +
            `<p:txBody><a:bodyPr wrap="square"${anchorAttr}/><a:lstStyle/>${renderParagraphsXml(el.paragraphs)}</p:txBody>` +
            `</p:sp>`,
        );
        shapeId += 1;
        continue;
      }

      if (el.kind === "shape") {
        const fillXml = `<a:solidFill><a:srgbClr val="${hexDigits(el.fillColor, "2563EB")}"/></a:solidFill>`;
        const lnXml = el.borderColor
          ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${hexDigits(el.borderColor)}"/></a:solidFill></a:ln>`
          : "<a:ln><a:noFill/></a:ln>";
        shapesXml.push(
          `<p:sp>` +
            `<p:nvSpPr><p:cNvPr id="${shapeId}" name="Shape ${shapeId}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
            `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="${el.shape}"><a:avLst/></a:prstGeom>${fillXml}${lnXml}</p:spPr>` +
            `<p:txBody><a:bodyPr wrap="square" anchor="ctr"/><a:lstStyle/>${renderParagraphsXml(el.paragraphs, "#ffffff")}</p:txBody>` +
            `</p:sp>`,
        );
        shapeId += 1;
        continue;
      }

      if (el.kind === "image") {
        const match = el.src.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!match) continue;
        const mime = match[1];
        const b64 = match[2];
        const ext = extensionForMime(mime);
        mediaCounter += 1;
        imageExtensions.add(ext);
        const mediaName = `image${mediaCounter}.${ext}`;
        zip.file(`ppt/media/${mediaName}`, b64, { base64: true });
        const relId = `rId${nextSlideRel}`;
        nextSlideRel += 1;
        slideRels.push(
          `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/>`,
        );
        shapesXml.push(
          `<p:pic>` +
            `<p:nvPicPr><p:cNvPr id="${shapeId}" name="${escapeXml(el.alt ?? `Image ${shapeId}`)}" descr="${escapeXml(el.alt ?? "")}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
            `<p:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
            `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
            `</p:pic>`,
        );
        shapeId += 1;
        continue;
      }

      if (el.kind === "table") {
        const rows = el.rows.length > 0 ? el.rows : [[""]];
        const colCount = Math.max(1, ...rows.map((r) => r.length));
        const rowHeight = Math.max(10_000, Math.round(cy / rows.length));
        const gridCols = Array.from({ length: colCount }, (_, ci) => {
          const pct = el.style?.colWidthsPct?.[ci];
          const w = pct
            ? Math.max(10_000, Math.round((pct / 100) * cx))
            : Math.max(10_000, Math.round(cx / colCount));
          return `<a:gridCol w="${w}"/>`;
        }).join("");
        const rowsXml = rows
          .map((row, rowIdx) => {
            const cellsXml = Array.from({ length: colCount }, (_, colIdx) => {
              const cellText = row[colIdx] ?? "";
              const isHeader = rowIdx === 0;
              const fillColor = isHeader ? (el.style?.headerBg ?? "#f1f5f9") : el.style?.bodyBg;
              const textColor = isHeader
                ? (el.style?.headerColor ?? "#0f172a")
                : (el.style?.bodyColor ?? "#0f172a");
              const fillXml = fillColor
                ? `<a:solidFill><a:srgbClr val="${hexDigits(fillColor)}"/></a:solidFill>`
                : "<a:noFill/>";
              return (
                `<a:tc>` +
                `<a:txBody><a:bodyPr/><a:lstStyle/>` +
                renderParagraphsXml([
                  {
                    text: cellText,
                    bold: isHeader ? el.style?.headerBold !== false : false,
                    align: el.style?.align,
                    fontSize: el.style?.fontSize ?? 13,
                    fontFamily: el.style?.fontFamily,
                    color: textColor,
                  },
                ]) +
                `</a:txBody>` +
                `<a:tcPr anchor="ctr">${fillXml}</a:tcPr>` +
                `</a:tc>`
              );
            }).join("");
            return `<a:tr h="${rowHeight}">${cellsXml}</a:tr>`;
          })
          .join("");

        shapesXml.push(
          `<p:graphicFrame>` +
            `<p:nvGraphicFramePr><p:cNvPr id="${shapeId}" name="Table ${shapeId}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
            `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm>` +
            `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
            `<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${gridCols}</a:tblGrid>${rowsXml}</a:tbl>` +
            `</a:graphicData></a:graphic>` +
            `</p:graphicFrame>`,
        );
        shapeId += 1;
      }
    }

    // Speaker notes
    if (slide.notes.trim()) {
      const notesRelId = `rId${nextSlideRel}`;
      nextSlideRel += 1;
      slideRels.push(
        `<Relationship Id="${notesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${num}.xml"/>`,
      );
      contentTypeOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${num}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      );
      zip.file(
        `ppt/notesSlides/notesSlide${num}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
          `<p:cSld><p:spTree>` +
          `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
          `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
          `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>` +
          `<p:txBody><a:bodyPr/><a:lstStyle/>${renderParagraphsXml(
            slide.notes.split("\n").map((line) => ({ text: line, fontSize: 12 })),
          )}</p:txBody></p:sp>` +
          `</p:spTree></p:cSld></p:notes>`,
      );
      zip.file(
        `ppt/notesSlides/_rels/notesSlide${num}.xml.rels`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${num}.xml"/>` +
          `</Relationships>`,
      );
    }

    const bgColor = hexDigits(slide.background, "FFFFFF");
    let bgFillXml = `<a:solidFill><a:srgbClr val="${bgColor}"/></a:solidFill>`;
    if (slide.backgroundImage) {
      const bgMatch = slide.backgroundImage.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (bgMatch) {
        const ext = extensionForMime(bgMatch[1]);
        mediaCounter += 1;
        imageExtensions.add(ext);
        const mediaName = `image${mediaCounter}.${ext}`;
        zip.file(`ppt/media/${mediaName}`, bgMatch[2], { base64: true });
        const bgRelId = `rId${nextSlideRel}`;
        nextSlideRel += 1;
        slideRels.push(
          `<Relationship Id="${bgRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaName}"/>`,
        );
        bgFillXml = `<a:blipFill><a:blip r:embed="${bgRelId}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;
      }
    }
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld>` +
      `<p:bg><p:bgPr>${bgFillXml}<a:effectLst/></p:bgPr></p:bg>` +
      `<p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      shapesXml.join("") +
      `</p:spTree></p:cSld>` +
      `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
      `</p:sld>`;

    zip.file(`ppt/slides/slide${num}.xml`, slideXml);
    zip.file(
      `ppt/slides/_rels/slide${num}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join("")}</Relationships>`,
    );
  });

  const mediaDefaults = Array.from(imageExtensions)
    .map((ext) => `<Default Extension="${ext}" ContentType="${mimeForExtension(`file.${ext}`)}"/>`)
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      mediaDefaults +
      contentTypeOverrides.join("") +
      `</Types>`,
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>` +
      `</Relationships>`,
  );

  zip.file(
    "docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      `<dc:creator>ADI</dc:creator>` +
      `</cp:coreProperties>`,
  );

  zip.file(
    "docProps/app.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">` +
      `<Application>ADI</Application><Slides>${slides.length}</Slides>` +
      `</Properties>`,
  );

  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst>` +
      `<p:sldSz cx="${widthEmu}" cy="${heightEmu}"/>` +
      `<p:notesSz cx="6858000" cy="9144000"/>` +
      `</p:presentation>`,
  );

  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join("")}</Relationships>`,
  );

  zip.file(
    "ppt/slideMasters/slideMaster1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld>` +
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
      `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
      `</p:sldMaster>`,
  );

  zip.file(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
      `</Relationships>`,
  );

  zip.file(
    "ppt/slideLayouts/slideLayout1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">` +
      `<p:cSld name="Blank"><p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld>` +
      `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
      `</p:sldLayout>`,
  );

  zip.file(
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
      `</Relationships>`,
  );

  const majorFont = escapeXml(data.themeFonts?.major || DEFAULT_THEME_FONTS.major);
  const minorFont = escapeXml(data.themeFonts?.minor || DEFAULT_THEME_FONTS.minor);

  zip.file(
    "ppt/theme/theme1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ADI Theme">` +
      `<a:themeElements>` +
      `<a:clrScheme name="ADI">` +
      `<a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>` +
      `<a:dk2><a:srgbClr val="334155"/></a:dk2><a:lt2><a:srgbClr val="F1F5F9"/></a:lt2>` +
      `<a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="DC2626"/></a:accent2>` +
      `<a:accent3><a:srgbClr val="16A34A"/></a:accent3><a:accent4><a:srgbClr val="9333EA"/></a:accent4>` +
      `<a:accent5><a:srgbClr val="0891B2"/></a:accent5><a:accent6><a:srgbClr val="EA580C"/></a:accent6>` +
      `<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>` +
      `</a:clrScheme>` +
      `<a:fontScheme name="ADI"><a:majorFont><a:latin typeface="${majorFont}"/></a:majorFont><a:minorFont><a:latin typeface="${minorFont}"/></a:minorFont></a:fontScheme>` +
      `<a:fmtScheme name="ADI"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>` +
      `</a:themeElements></a:theme>`,
  );

  return zip.generateAsync({ type: "base64", compression: "DEFLATE" });
}
