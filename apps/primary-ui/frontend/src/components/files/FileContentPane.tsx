import type { RefObject } from "react";

import { CodeEditor } from "@design-system/ui";

import { DocumentViewer } from "../file-viewers/DocumentViewer";
import { MarkdownViewer } from "../file-viewers/MarkdownViewer";
import { PresentationViewer } from "../file-viewers/PresentationViewer";
import { SpreadsheetViewer } from "../file-viewers/SpreadsheetViewer";
import { fileNameOf, languageForPath, type FileKind, type FileViewMode } from "../../lib/files";
import { createBlankPresentation, type PresentationData } from "../../lib/pptx-codec";
import { serializeDelimited, type WorkbookData } from "../../lib/tabular";

export function FileContentPane({
  activePath,
  fileIdentity,
  fileKind,
  activeMode,
  buffer,
  onChangeBuffer,
  textRevision,
  xlsxWorkbook,
  onChangeXlsx,
  docxHtml,
  onChangeDocx,
  docxRevision,
  docResetCounter,
  pptxDeck,
  onChangePptx,
  delimitedWorkbook,
  editorContainerRef,
}: {
  activePath: string;
  fileIdentity: string;
  fileKind: FileKind;
  activeMode: FileViewMode;
  buffer: string;
  onChangeBuffer: (next: string) => void;
  textRevision: number;
  xlsxWorkbook: WorkbookData | null;
  onChangeXlsx: (next: WorkbookData | null) => void;
  docxHtml: string;
  onChangeDocx: (next: string) => void;
  docxRevision: number;
  docResetCounter: number;
  pptxDeck: PresentationData | null;
  onChangePptx: (next: PresentationData | null) => void;
  delimitedWorkbook: WorkbookData | null;
  editorContainerRef: RefObject<HTMLDivElement | null>;
}) {
  if (fileKind === "xlsx") {
    if (activeMode === "raw") {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
            Binary XLSX workbook — showing read-only JSON representation. Switch to{" "}
            <span className="text-foreground font-medium">Interactive</span> to edit cells &amp;
            sheets.
          </div>
          <CodeEditor
            value={JSON.stringify(xlsxWorkbook ?? { sheets: [] }, null, 2)}
            onValueChange={() => {}}
            readOnly
            language="json"
            label={activePath}
            aria-label={`Raw JSON view of ${activePath}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
      );
    }
    return (
      <SpreadsheetViewer
        workbook={xlsxWorkbook ?? { sheets: [{ name: "Sheet1", rows: [[""]] }] }}
        mode={activeMode === "interactive" ? "interactive" : "view"}
        multiSheet
        onChange={onChangeXlsx}
      />
    );
  }

  if (fileKind === "docx") {
    if (activeMode === "raw") {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
            Binary DOCX document — showing read-only extracted HTML structure. Switch to{" "}
            <span className="text-foreground font-medium">Interactive</span> to edit and save back
            to DOCX.
          </div>
          <CodeEditor
            value={docxHtml}
            onValueChange={() => {}}
            readOnly
            language="plain"
            label={activePath}
            aria-label={`Raw HTML view of ${activePath}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
      );
    }
    return (
      <DocumentViewer
        html={docxHtml}
        resetKey={`${fileIdentity}:${docResetCounter}:${docxRevision}`}
        mode={activeMode === "interactive" ? "interactive" : "view"}
        onChange={onChangeDocx}
      />
    );
  }

  if (fileKind === "pptx") {
    if (activeMode === "raw") {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
            Binary PPTX presentation — showing read-only JSON representation. Switch to{" "}
            <span className="text-foreground font-medium">Interactive</span> to edit slides &amp;
            elements.
          </div>
          <CodeEditor
            value={JSON.stringify(pptxDeck ?? createBlankPresentation(), null, 2)}
            onValueChange={() => {}}
            readOnly
            language="json"
            label={activePath}
            aria-label={`Raw JSON view of ${activePath}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
      );
    }
    return (
      <PresentationViewer
        presentation={pptxDeck ?? createBlankPresentation()}
        mode={activeMode === "interactive" ? "interactive" : "view"}
        onChange={onChangePptx}
      />
    );
  }

  if ((fileKind === "csv" || fileKind === "tsv") && activeMode === "split") {
    return (
      <div data-slot="delimited-split" className="flex min-h-0 flex-1 divide-x">
        <div className="flex min-h-0 flex-1 flex-col">
          <CodeEditor
            key={`${fileIdentity}:split`}
            value={buffer}
            onValueChange={onChangeBuffer}
            language="plain"
            label={activePath}
            aria-label={`Raw editor for ${activePath}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          <SpreadsheetViewer
            workbook={
              delimitedWorkbook ?? { sheets: [{ name: fileNameOf(activePath), rows: [[""]] }] }
            }
            mode="view"
          />
        </div>
      </div>
    );
  }

  if ((fileKind === "csv" || fileKind === "tsv") && activeMode !== "raw") {
    return (
      <SpreadsheetViewer
        workbook={delimitedWorkbook ?? { sheets: [{ name: fileNameOf(activePath), rows: [[""]] }] }}
        mode={activeMode === "interactive" ? "interactive" : "view"}
        onChange={(wb) => {
          const delim = fileKind === "tsv" ? "\t" : ",";
          onChangeBuffer(serializeDelimited(wb.sheets[0]?.rows ?? [[""]], delim));
        }}
      />
    );
  }

  if (fileKind === "md" && activeMode !== "raw") {
    return (
      <MarkdownViewer
        path={activePath}
        value={buffer}
        mode={activeMode === "split" ? "split" : "view"}
        onChange={onChangeBuffer}
      />
    );
  }

  if (fileKind === "docs" && activeMode !== "raw") {
    return (
      <DocumentViewer
        html={buffer}
        resetKey={`${fileIdentity}:${docResetCounter}:${textRevision}`}
        mode={
          activeMode === "interactive" ? "interactive" : activeMode === "split" ? "split" : "view"
        }
        onChange={onChangeBuffer}
      />
    );
  }

  return (
    <div ref={editorContainerRef} className="flex min-h-0 flex-1 flex-col">
      <CodeEditor
        key={`${fileIdentity}:${activeMode}`}
        value={buffer}
        onValueChange={activeMode === "view" ? () => {} : onChangeBuffer}
        readOnly={activeMode === "view"}
        language={languageForPath(activePath)}
        label={activePath}
        aria-label={`Editor for ${activePath}`}
        className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
        style={{ height: undefined }}
      />
    </div>
  );
}
