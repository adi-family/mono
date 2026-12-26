/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { focusComposerInput, getFocusableElements, handleRovingFocusKeyDown } from "./focus";

interface MockNode {
  tagName: string;
  tabIndex: number;
  hidden: boolean;
  disabled?: boolean;
  isContentEditable?: boolean;
  value?: string;
  attrs: Map<string, string>;
  focused: number;
  selectionRange?: [number, number];
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => MockNode | null;
  focus: () => void;
  setSelectionRange?: (start: number, end: number) => void;
}

function makeMockEl(
  tagName: string,
  opts?: {
    tabIndex?: number;
    hidden?: boolean;
    disabled?: boolean;
    ariaHidden?: boolean;
    inertAncestor?: boolean;
    isContentEditable?: boolean;
    value?: string;
  },
): MockNode {
  const attrs = new Map<string, string>();
  if (opts?.ariaHidden) attrs.set("aria-hidden", "true");
  const node: MockNode = {
    tagName,
    tabIndex: opts?.tabIndex ?? 0,
    hidden: opts?.hidden ?? false,
    disabled: opts?.disabled ?? false,
    isContentEditable: opts?.isContentEditable ?? false,
    value: opts?.value,
    attrs,
    focused: 0,
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    closest() {
      return opts?.inertAncestor ? node : null;
    },
    focus(this: MockNode) {
      this.focused += 1;
      (globalThis as Record<string, unknown>).document = {
        activeElement: this,
      };
    },
  };
  if (tagName === "TEXTAREA" || tagName === "INPUT") {
    node.setSelectionRange = (start: number, end: number) => {
      node.selectionRange = [start, end];
    };
  }
  return node;
}

describe("focus utilities", () => {
  test("getFocusableElements filters hidden, disabled, negative-tabindex, and inert elements", () => {
    const prevWindow = globalThis.window;
    Object.assign(globalThis, { window: {} });
    try {
      const btnOk = makeMockEl("BUTTON");
      const btnDisabled = makeMockEl("BUTTON", { disabled: true });
      const btnHidden = makeMockEl("BUTTON", { hidden: true });
      const btnAriaHidden = makeMockEl("BUTTON", { ariaHidden: true });
      const btnInert = makeMockEl("BUTTON", { inertAncestor: true });
      const divNegTab = makeMockEl("DIV", { tabIndex: -1 });
      const editor = makeMockEl("DIV", { tabIndex: 0, isContentEditable: true });

      const container = {
        querySelectorAll: () => [
          btnOk,
          btnDisabled,
          btnHidden,
          btnAriaHidden,
          btnInert,
          divNegTab,
          editor,
        ],
      } as unknown as ParentNode;

      const focusables = getFocusableElements(container);
      assert.deepEqual(focusables as unknown[], [btnOk, editor]);
    } finally {
      Object.assign(globalThis, { window: prevWindow });
    }
  });

  test("focusComposerInput respects touch devices unless forced and skips disabled inputs", () => {
    const prevWindow = globalThis.window;
    const prevDoc = globalThis.document;
    try {
      const input = makeMockEl("DIV", { tabIndex: 0, isContentEditable: true });
      const container = {
        querySelector: () => input,
      } as unknown as ParentNode;

      // On touch devices (pointer: coarse), automatic focus is skipped.
      Object.assign(globalThis, {
        window: { matchMedia: () => ({ matches: true }) },
      });
      assert.equal(focusComposerInput(container), false);
      assert.equal(input.focused, 0);

      // Explicit user action (force: true) focuses even on touch devices.
      assert.equal(focusComposerInput(container, { force: true }), true);
      assert.equal(input.focused, 1);

      // On desktop (pointer: fine), automatic focus succeeds.
      Object.assign(globalThis, {
        window: { matchMedia: () => ({ matches: false }) },
      });
      assert.equal(focusComposerInput(container), true);
      assert.equal(input.focused, 2);

      // Disabled composer is skipped.
      const disabledInput = makeMockEl("TEXTAREA", { disabled: true });
      const disabledContainer = {
        querySelector: () => disabledInput,
      } as unknown as ParentNode;
      assert.equal(focusComposerInput(disabledContainer, { force: true }), false);
      assert.equal(disabledInput.focused, 0);
    } finally {
      Object.assign(globalThis, { window: prevWindow, document: prevDoc });
    }
  });

  test("handleRovingFocusKeyDown navigates horizontally with wrap-around, Home, and End", () => {
    const prevDoc = globalThis.document;
    const prevHtmlEl = globalThis.HTMLElement;
    class FakeHTMLElement {}
    Object.assign(globalThis, { HTMLElement: FakeHTMLElement });
    try {
      const items = [0, 1, 2].map(() => {
        const el = Object.assign(new FakeHTMLElement(), makeMockEl("BUTTON"));
        return el as unknown as HTMLElement & MockNode;
      });
      items[0]!.focus();

      const selected: number[] = [];
      const press = (key: string) => {
        let prevented = false;
        const handled = handleRovingFocusKeyDown(
          { key, preventDefault: () => (prevented = true) } as unknown as KeyboardEvent,
          items,
          { orientation: "horizontal", onSelectIndex: (idx) => selected.push(idx) },
        );
        return { handled, prevented };
      };

      assert.deepEqual(press("ArrowRight"), { handled: true, prevented: true });
      assert.equal(items[1]!.focused, 1);
      assert.deepEqual(press("End"), { handled: true, prevented: true });
      assert.equal(items[2]!.focused, 1);
      assert.deepEqual(press("ArrowRight"), { handled: true, prevented: true });
      assert.equal(items[0]!.focused, 2);
      assert.deepEqual(press("ArrowLeft"), { handled: true, prevented: true });
      assert.equal(items[2]!.focused, 2);
      assert.deepEqual(press("Home"), { handled: true, prevented: true });
      assert.equal(items[0]!.focused, 3);
      assert.deepEqual(selected, [1, 2, 0, 2, 0]);

      // Unhandled keys do not call preventDefault.
      assert.deepEqual(press("ArrowDown"), { handled: false, prevented: false });
    } finally {
      Object.assign(globalThis, { document: prevDoc, HTMLElement: prevHtmlEl });
    }
  });
});
