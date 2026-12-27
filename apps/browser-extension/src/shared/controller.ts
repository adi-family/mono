import { cropScreenshotDataUrl, measureDataUrl } from "./image";
import { openCaptureModal, type CaptureModalHandle } from "./modal";
import { OVERLAY_CSS } from "./overlay-styles";
import { startElementPicker, type PickerSession } from "./picker";
import { buildCaptureFilename } from "./selector";
import type { CaptureHostBridge, CapturedImage, PickerMode } from "./types";

const HOST_ELEMENT_ID = "adi-capture-overlay-host";

export class CaptureController {
  private host: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private picker: PickerSession | null = null;
  private modal: CaptureModalHandle | null = null;
  private capturing = false;
  private lastMode: PickerMode = "element";

  constructor(private readonly bridge: CaptureHostBridge) {}

  isActive(): boolean {
    return this.picker !== null || this.modal !== null || this.capturing;
  }

  start(mode: PickerMode = "element"): void {
    this.stop();
    this.lastMode = mode;
    const { host, shadow } = this.ensureMount();

    this.picker = startElementPicker(
      shadow,
      host,
      (picked) => {
        this.picker = null;
        this.lastMode = picked.mode;
        void this.captureAndOpenModal(picked.rect, picked.meta, picked.element);
      },
      () => {
        this.picker = null;
        this.unmount();
      },
      { initialMode: mode },
    );
  }

  stop(): void {
    this.capturing = false;
    if (this.picker) {
      this.picker.cancel();
      this.picker = null;
    }
    if (this.modal) {
      this.modal.close();
      this.modal = null;
    }
    this.unmount();
  }

  private ensureMount(): { host: HTMLElement; shadow: ShadowRoot } {
    if (this.host && this.shadow && document.documentElement.contains(this.host)) {
      return { host: this.host, shadow: this.shadow };
    }
    const existing = document.getElementById(HOST_ELEMENT_ID);
    existing?.remove();

    const host = document.createElement("div");
    host.id = HOST_ELEMENT_ID;
    host.style.position = "fixed";
    host.style.inset = "0";
    host.style.zIndex = "2147483647";
    host.style.pointerEvents = "none";

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = OVERLAY_CSS;
    shadow.appendChild(style);

    document.documentElement.appendChild(host);
    this.host = host;
    this.shadow = shadow;
    return { host, shadow };
  }

  private unmount(): void {
    this.host?.remove();
    this.host = null;
    this.shadow = null;
  }

  private showErrorToast(message: string): void {
    const { shadow } = this.ensureMount();
    const toast = document.createElement("div");
    toast.className = "picker-bar";
    toast.innerHTML = `<span class="dot-err"></span><strong>Capture failed</strong><span></span>`;
    const detail = toast.querySelector("span:last-child");
    if (detail) detail.textContent = message;
    shadow.appendChild(toast);
    setTimeout(() => {
      toast.remove();
      if (!this.isActive()) this.unmount();
    }, 3500);
  }

  private async captureAndOpenModal(
    rect: Parameters<CaptureHostBridge["captureRegion"]>[0],
    meta: CapturedImage["meta"],
    element: Element | null,
  ): Promise<void> {
    this.capturing = true;
    try {
      const captured = await this.bridge.captureRegion(rect, element);
      let image: CapturedImage;
      const filename = buildCaptureFilename(meta);

      if (captured.cropped) {
        const dims = await measureDataUrl(captured.dataUrl, rect.width, rect.height);
        image = {
          dataUrl: captured.dataUrl,
          width: dims.width,
          height: dims.height,
          bytes: dims.bytes,
          filename,
          meta: { ...meta, width: dims.width, height: dims.height },
        };
      } else {
        const cropped = await cropScreenshotDataUrl(captured.dataUrl, rect);
        image = {
          dataUrl: cropped.dataUrl,
          width: cropped.width,
          height: cropped.height,
          bytes: cropped.bytes,
          filename,
          meta: { ...meta, width: cropped.width, height: cropped.height },
        };
      }

      if (!this.capturing) return;
      this.capturing = false;

      const { host, shadow } = this.ensureMount();
      host.style.pointerEvents = "auto";
      this.modal = openCaptureModal(shadow, image, this.bridge, {
        onRetake: () => {
          this.modal = null;
          this.start(this.lastMode);
        },
        onClose: () => {
          this.modal = null;
          this.unmount();
        },
      });
    } catch (error) {
      this.capturing = false;
      this.showErrorToast(error instanceof Error ? error.message : "Could not capture screenshot");
    }
  }
}
