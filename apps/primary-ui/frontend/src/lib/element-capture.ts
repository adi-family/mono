export type CapturePickerMode = "element" | "area";

interface AppCaptureApi {
  start(mode?: CapturePickerMode): void;
  stop(): void;
  isActive(): boolean;
}

interface CaptureWindow extends Window {
  __adiAppCapture?: AppCaptureApi;
}

let loadPromise: Promise<AppCaptureApi> | null = null;

function ensureCaptureOverlay(): Promise<AppCaptureApi> {
  const win = window as CaptureWindow;
  if (win.__adiAppCapture) {
    return Promise.resolve(win.__adiAppCapture);
  }
  if (loadPromise) return loadPromise;

  loadPromise = new Promise<AppCaptureApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/capture-overlay.js?v=5";
    script.async = true;
    script.onload = () => {
      if (win.__adiAppCapture) {
        resolve(win.__adiAppCapture);
      } else {
        loadPromise = null;
        reject(new Error("Capture overlay loaded without initializing"));
      }
    };
    script.onerror = () => {
      loadPromise = null;
      reject(new Error("Could not load /capture-overlay.js"));
    };
    document.head.appendChild(script);
  });

  return loadPromise;
}

/** Lazy-load the shared ADI capture overlay and begin selecting an element or page area. */
export async function startElementCapture(mode: CapturePickerMode = "element"): Promise<void> {
  const api = await ensureCaptureOverlay();
  api.start(mode);
}
