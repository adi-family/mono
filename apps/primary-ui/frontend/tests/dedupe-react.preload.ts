import { mock } from "bun:test";
import { createRequire } from "node:module";
import * as frontendReact from "react";
import * as frontendReactJsxRuntime from "react/jsx-runtime";
import * as frontendReactJsxDevRuntime from "react/jsx-dev-runtime";

// Mirror vite.config.ts's `resolve.dedupe: ["react", "react-dom"]` so `@design-system/ui`
// components imported from `../packages/ui/src` share this app's single React instance
// instead of loading `../packages/ui/node_modules/react` (which triggers invalid hook calls).
const uiRequire = createRequire(new URL("../../packages/ui/package.json", import.meta.url));
const aliases: ReadonlyArray<[specifier: string, target: unknown]> = [
  ["react", frontendReact],
  ["react/jsx-runtime", frontendReactJsxRuntime],
  ["react/jsx-dev-runtime", frontendReactJsxDevRuntime],
];

for (const [specifier, target] of aliases) {
  try {
    const duplicatePath = uiRequire.resolve(specifier);
    mock.module(duplicatePath, () => target);
  } catch {
    // Package not installed under packages/ui/node_modules — nothing to dedupe.
  }
}
