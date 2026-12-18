import { useEffect, useRef } from "react";

/**
 * Cmd+S / Ctrl+S saves; Cmd+Z / Ctrl+Z undoes; Cmd+Shift+Z / Ctrl+Y redoes across all editors.
 * Also handles `beforeinput` (`historyUndo` / `historyRedo`) so macOS WKWebView's native
 * Edit > Undo / Redo menu items drive the exact same undo/redo stack.
 */
export function useFileShortcuts(params: {
  enabled: boolean;
  isEditableMode: boolean;
  dirty: boolean;
  saving: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onSave: () => void | Promise<void>;
  onUndo: () => void;
  onRedo: () => void;
}) {
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    if (!params.enabled) return;

    const shouldHandleUndoTarget = (target: EventTarget | null) => {
      if (!latestRef.current.isEditableMode) return false;
      const el = target instanceof HTMLElement ? target : null;
      if (el?.dataset.noFileUndo === "true") return false;
      if (el && !el.closest('[data-slot="files-page"]')) return false;
      return true;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();

      if (key === "s" && !event.shiftKey) {
        event.preventDefault();
        if (latestRef.current.dirty && !latestRef.current.saving) {
          void latestRef.current.onSave();
        }
        return;
      }

      if (!shouldHandleUndoTarget(event.target)) return;

      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          latestRef.current.onRedo();
        } else {
          latestRef.current.onUndo();
        }
      } else if (key === "y" && event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        latestRef.current.onRedo();
      }
    };

    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      if (!shouldHandleUndoTarget(event.target)) return;
      if (event.inputType === "historyUndo" && latestRef.current.canUndo) {
        event.preventDefault();
        latestRef.current.onUndo();
      } else if (event.inputType === "historyRedo" && latestRef.current.canRedo) {
        event.preventDefault();
        latestRef.current.onRedo();
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("beforeinput", onBeforeInput, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("beforeinput", onBeforeInput, { capture: true });
    };
  }, [params.enabled]);
}
