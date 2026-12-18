export const EMU_PER_INCH = 914_400;
export const DEFAULT_WIDTH_INCHES = 13.3333;
export const DEFAULT_HEIGHT_INCHES = 7.5;

// ---------------------------------------------------------------------------
// Minimal, dependency-free XML parser (works identically in browser & Bun)
// ---------------------------------------------------------------------------

export interface XmlNode {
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

export function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function parseXml(xml: string): XmlNode {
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

export function findChild(node: XmlNode | undefined, local: string): XmlNode | undefined {
  return node?.children.find((c) => c.local === local);
}

export function findChildren(node: XmlNode | undefined, local: string): XmlNode[] {
  return node ? node.children.filter((c) => c.local === local) : [];
}

export function findDescendant(node: XmlNode | undefined, local: string): XmlNode | undefined {
  if (!node) return undefined;
  for (const child of node.children) {
    if (child.local === local) return child;
    const nested = findDescendant(child, local);
    if (nested) return nested;
  }
  return undefined;
}

export function findDescendants(
  node: XmlNode | undefined,
  local: string,
  out: XmlNode[] = [],
): XmlNode[] {
  if (!node) return out;
  for (const child of node.children) {
    if (child.local === local) out.push(child);
    findDescendants(child, local, out);
  }
  return out;
}

export function collectNodeText(node: XmlNode): string {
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
// Path & MIME helpers
// ---------------------------------------------------------------------------

export function resolveZipPath(baseFile: string, target: string): string {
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

export function relsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  if (slash < 0) return `_rels/${partPath}.rels`;
  return `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`;
}

export function mimeForExtension(path: string): string {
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

export function extensionForMime(mime: string): string {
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
