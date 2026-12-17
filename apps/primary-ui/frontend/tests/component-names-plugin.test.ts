import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { parseSync } from "vite";

import { injectComponentNames } from "../vite-plugin-component-names";

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsx(full));
    } else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("componentNamesPlugin", () => {
  it("tags function, arrow, memo, and forwardRef components", () => {
    const input = `
export function ChatComposerDock() {
  return <div className="dock"><span /></div>;
}
export const Badge = () => <span>hi</span>;
export const MemoCard = memo(function MemoCard() {
  return <section />;
});
export const RefInput = React.forwardRef((props, ref) => <input ref={ref} {...props} />);
`;
    const out = injectComponentNames(input, "/src/Example.tsx");
    expect(out).not.toBeNull();
    expect(out).toContain('<div data-component="ChatComposerDock" className="dock"><span /></div>');
    expect(out).toContain('<span data-component="Badge">hi</span>');
    expect(out).toContain('<section data-component="MemoCard" />');
    expect(out).toContain('<input data-component="RefInput" ref={ref} {...props} />');
    expect(out).toContain('ChatComposerDock.displayName ??= "ChatComposerDock";');
    expect(out).toContain('Badge.displayName ??= "Badge";');
    expect(out).toContain('MemoCard.displayName ??= "MemoCard";');
    expect(out).toContain('RefInput.displayName ??= "RefInput";');
  });

  it("handles conditionals, portals, fragments, local vars, and generic JSX", () => {
    const input = `
export function Multi({ loading, ok }: { loading: boolean; ok: boolean }) {
  if (loading) return <div className="loading" />;
  return ok ? <Select<string> value="a" /> : createPortal(<svg />, document.body);
}
export function Frag() {
  return <>
    <header />
    <main />
  </>;
}
export function LocalVar({ disabled }: { disabled: boolean }) {
  const btn = <button type="button" />;
  if (!disabled) return btn;
  return <span>{btn}</span>;
}
`;
    const out = injectComponentNames(input, "/src/Multi.tsx");
    expect(out).not.toBeNull();
    expect(out).toContain('<div data-component="Multi" className="loading" />');
    expect(out).toContain('<Select<string> data-component="Multi" value="a" />');
    expect(out).toContain('createPortal(<svg data-component="Multi" />, document.body)');
    expect(out).toContain('<header data-component="Frag" />');
    expect(out).toContain('<main data-component="Frag" />');
    expect(out).toContain('<button data-component="LocalVar" type="button" />');
    expect(out).toContain('<span data-component="LocalVar">{btn}</span>');
  });

  it("does not override explicit data-component or tag nested callbacks or providers", () => {
    const input = `
export function List({ items }: { items: string[] }) {
  return (
    <ul data-component="CustomList">
      {items.map((item) => {
        return <li key={item}>{item}</li>;
      })}
    </ul>
  );
}
export function Wrapper({ children }: { children: React.ReactNode }) {
  return <Ctx.Provider value={1}>{children}</Ctx.Provider>;
}
`;
    const out = injectComponentNames(input, "/src/Skip.tsx");
    expect(out).not.toBeNull();
    expect(out).toContain('<ul data-component="CustomList">');
    expect(out).toContain("<li key={item}>{item}</li>");
    expect(out).toContain("<Ctx.Provider value={1}>");
    expect(out).toContain('List.displayName ??= "List";');
    expect(out).toContain('Wrapper.displayName ??= "Wrapper";');
  });

  it("produces valid TSX for every component file in frontend/src and packages/ui/src", () => {
    const frontendSrc = path.resolve(import.meta.dirname, "../src");
    const uiSrc = path.resolve(import.meta.dirname, "../../packages/ui/src");
    const files = [...walkTsx(frontendSrc), ...walkTsx(uiSrc)];
    expect(files.length).toBeGreaterThan(50);

    let transformedCount = 0;
    for (const file of files) {
      const code = readFileSync(file, "utf8");
      const out = injectComponentNames(code, file);
      if (out === null) continue;
      transformedCount += 1;
      const parsed = parseSync(file, out);
      expect(parsed.errors).toEqual([]);
    }
    expect(transformedCount).toBeGreaterThan(50);
  });
});
