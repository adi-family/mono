import JSZip from "jszip";
import { createBlankSlide } from "./blank";
import { DEFAULT_THEME_FONTS } from "./theme";
import type { PresentationData, SlideTextParagraph } from "./types";
import {
  DEFAULT_HEIGHT_INCHES,
  DEFAULT_WIDTH_INCHES,
  EMU_PER_INCH,
  escapeXml,
  extensionForMime,
  mimeForExtension,
} from "./xml";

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
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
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
