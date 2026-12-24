import { useRef, type MouseEvent, type PointerEvent, type RefObject } from "react";

/**
 * Handlers that close a modal dialog at a click on its backdrop. For the browser that is the dialog
 * element itself, and so is the dialog's own padding: pad what is in it instead.
 *
 * The click alone does not tell. When text is selected past the edge of the dialog, the press and
 * the release are on different elements, and the browser sends the click to the one around both:
 * the dialog again. So the press has to have been on the backdrop too.
 */
export function useBackdropClose(ref: RefObject<HTMLDialogElement | null>, onClose: () => void) {
  const pressed = useRef(false);
  return {
    onPointerDown: (event: PointerEvent) => {
      pressed.current = event.target === ref.current;
    },
    onClick: (event: MouseEvent) => {
      if (pressed.current && event.target === ref.current) onClose();
    },
  };
}
