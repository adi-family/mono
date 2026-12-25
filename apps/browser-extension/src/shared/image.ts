import type { CaptureRect, CopyResult } from "./types";

export interface PixelCropBox {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Map a CSS-pixel viewport rectangle onto the actual captured image pixels.
 * Deriving scale from `imageWidth / viewportWidth` handles Retina DPR and browser zoom accurately
 * across Chrome, Firefox, and Safari.
 */
export function computeCropBox(
  rect: CaptureRect,
  imageWidth: number,
  imageHeight: number,
): PixelCropBox {
  const vw = Math.max(1, rect.viewportWidth);
  const vh = Math.max(1, rect.viewportHeight);
  const scaleX = imageWidth / vw;
  const scaleY = imageHeight / vh;

  const left = Math.max(0, Math.min(vw, rect.x));
  const top = Math.max(0, Math.min(vh, rect.y));
  const right = Math.max(left, Math.min(vw, rect.x + rect.width));
  const bottom = Math.max(top, Math.min(vh, rect.y + rect.height));

  const sx = Math.max(0, Math.min(imageWidth - 1, Math.round(left * scaleX)));
  const sy = Math.max(0, Math.min(imageHeight - 1, Math.round(top * scaleY)));
  const sw = Math.max(1, Math.min(imageWidth - sx, Math.round((right - left) * scaleX)));
  const sh = Math.max(1, Math.min(imageHeight - sy, Math.round((bottom - top) * scaleY)));

  return { sx, sy, sw, sh };
}

export function dataUrlToBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) {
    throw new Error("Invalid data URL");
  }
  const b64 = dataUrl.slice(comma + 1);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function dataUrlToBlob(dataUrl: string, mime = "image/png"): Blob {
  const bytes = dataUrlToBytes(dataUrl);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: mime });
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return 0;
  const b64Len = dataUrl.length - (comma + 1);
  const padding = dataUrl.endsWith("==") ? 2 : dataUrl.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64Len * 3) / 4) - padding);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/** Load an image data URL and crop it to the selected viewport rectangle. */
export async function cropScreenshotDataUrl(
  fullDataUrl: string,
  rect: CaptureRect,
): Promise<{ dataUrl: string; width: number; height: number; bytes: number }> {
  const img = await loadImage(fullDataUrl);
  const { sx, sy, sw, sh } = computeCropBox(rect, img.naturalWidth, img.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not create 2D canvas context to crop screenshot");
  }
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  const dataUrl = canvas.toDataURL("image/png");
  return {
    dataUrl,
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
    bytes: estimateDataUrlBytes(dataUrl),
  };
}

export async function measureDataUrl(
  dataUrl: string,
  fallbackWidth: number,
  fallbackHeight: number,
): Promise<{ width: number; height: number; bytes: number }> {
  try {
    const img = await loadImage(dataUrl);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    return {
      width: Math.max(1, Math.round(img.naturalWidth / dpr)),
      height: Math.max(1, Math.round(img.naturalHeight / dpr)),
      bytes: estimateDataUrlBytes(dataUrl),
    };
  } catch {
    return {
      width: Math.max(1, Math.round(fallbackWidth)),
      height: Math.max(1, Math.round(fallbackHeight)),
      bytes: estimateDataUrlBytes(dataUrl),
    };
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode captured screenshot"));
    img.src = src;
  });
}

/**
 * Write a PNG screenshot to the clipboard when supported by the page's secure context, falling
 * back to downloading the PNG file so the Copy action never dead-ends on plain HTTP sites.
 */
export async function copyPngToClipboardOrDownload(
  dataUrl: string,
  filename: string,
): Promise<CopyResult> {
  const blob = dataUrlToBlob(dataUrl, "image/png");
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === "function" &&
    typeof ClipboardItem !== "undefined"
  ) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return { method: "clipboard" };
    } catch {
      // Non-HTTPS origin, browser policy, or focus restriction: fall back to file download.
    }
  }
  triggerPngDownload(blob, filename);
  return { method: "download" };
}

export function triggerPngDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
