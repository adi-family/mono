import { parseSync, type Plugin } from "vite";

const COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9_$]*$/;
const TSX_OR_JSX_RE = /\.[tj]sx$/;

const REACT_WRAPPERS = new Set(["memo", "forwardRef"]);
const PORTAL_CALLS = new Set(["createPortal"]);
const SKIP_COMPONENTS = new Set([
  "Fragment",
  "React.Fragment",
  "Suspense",
  "React.Suspense",
  "StrictMode",
  "React.StrictMode",
  "Profiler",
  "React.Profiler",
]);

// Minimal structural AST type for Oxc / ESTree nodes returned by Vite's `parseSync`.
interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string" &&
    typeof (value as AstNode).start === "number"
  );
}

function unwrapExpr(node: AstNode | null | undefined): AstNode | null {
  let cur = node ?? null;
  while (cur) {
    if (
      cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion"
    ) {
      cur = isAstNode(cur.expression) ? cur.expression : null;
      continue;
    }
    break;
  }
  return cur;
}

function calleeName(callee: AstNode | null | undefined): string | null {
  const node = unwrapExpr(callee);
  if (!node) return null;
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    isAstNode(node.property) &&
    node.property.type === "Identifier" &&
    typeof node.property.name === "string"
  ) {
    return node.property.name;
  }
  return null;
}

function unwrapComponentFunction(init: AstNode | null | undefined): AstNode | null {
  let cur = unwrapExpr(init);
  while (cur) {
    if (cur.type === "ArrowFunctionExpression" || cur.type === "FunctionExpression") {
      return cur;
    }
    if (cur.type === "CallExpression") {
      const name = calleeName(isAstNode(cur.callee) ? cur.callee : null);
      const args = Array.isArray(cur.arguments) ? cur.arguments : [];
      if (name && REACT_WRAPPERS.has(name) && isAstNode(args[0])) {
        cur = unwrapExpr(args[0]);
        continue;
      }
    }
    return null;
  }
  return null;
}

function jsxElementName(nameNode: AstNode | null | undefined): string | null {
  if (!nameNode) return null;
  if (nameNode.type === "JSXIdentifier" && typeof nameNode.name === "string") {
    return nameNode.name;
  }
  if (nameNode.type === "JSXMemberExpression") {
    const obj = jsxElementName(isAstNode(nameNode.object) ? nameNode.object : null);
    const prop = jsxElementName(isAstNode(nameNode.property) ? nameNode.property : null);
    return obj && prop ? `${obj}.${prop}` : null;
  }
  return null;
}

function hasDataComponentAttr(opening: AstNode): boolean {
  const attrs = Array.isArray(opening.attributes) ? opening.attributes : [];
  for (const attr of attrs) {
    if (
      isAstNode(attr) &&
      attr.type === "JSXAttribute" &&
      isAstNode(attr.name) &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === "data-component"
    ) {
      return true;
    }
  }
  return false;
}

function collectLocalVars(block: AstNode): Map<string, AstNode> {
  const locals = new Map<string, AstNode>();
  const body = Array.isArray(block.body) ? block.body : [];
  for (const stmt of body) {
    if (!isAstNode(stmt) || stmt.type !== "VariableDeclaration") continue;
    const decls = Array.isArray(stmt.declarations) ? stmt.declarations : [];
    for (const decl of decls) {
      if (
        isAstNode(decl) &&
        isAstNode(decl.id) &&
        decl.id.type === "Identifier" &&
        typeof decl.id.name === "string" &&
        isAstNode(decl.init)
      ) {
        locals.set(decl.id.name, decl.init);
      }
    }
  }
  return locals;
}

function tagJsxExpression(
  expr: AstNode | null | undefined,
  componentName: string,
  locals: Map<string, AstNode>,
  insertions: Map<number, string>,
  seenVars: Set<string>,
): void {
  const node = unwrapExpr(expr);
  if (!node) return;

  if (node.type === "Identifier" && typeof node.name === "string") {
    if (seenVars.has(node.name)) return;
    const init = locals.get(node.name);
    if (init) {
      seenVars.add(node.name);
      tagJsxExpression(init, componentName, locals, insertions, seenVars);
    }
    return;
  }

  if (node.type === "ConditionalExpression") {
    tagJsxExpression(
      isAstNode(node.consequent) ? node.consequent : null,
      componentName,
      locals,
      insertions,
      seenVars,
    );
    tagJsxExpression(
      isAstNode(node.alternate) ? node.alternate : null,
      componentName,
      locals,
      insertions,
      seenVars,
    );
    return;
  }

  if (node.type === "LogicalExpression") {
    if (node.operator === "||" || node.operator === "??") {
      tagJsxExpression(
        isAstNode(node.left) ? node.left : null,
        componentName,
        locals,
        insertions,
        seenVars,
      );
    }
    tagJsxExpression(
      isAstNode(node.right) ? node.right : null,
      componentName,
      locals,
      insertions,
      seenVars,
    );
    return;
  }

  if (node.type === "CallExpression") {
    const name = calleeName(isAstNode(node.callee) ? node.callee : null);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    if (name && PORTAL_CALLS.has(name) && isAstNode(args[0])) {
      tagJsxExpression(args[0], componentName, locals, insertions, seenVars);
    }
    return;
  }

  if (node.type === "JSXFragment") {
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      if (!isAstNode(child)) continue;
      if (child.type === "JSXElement" || child.type === "JSXFragment") {
        tagJsxExpression(child, componentName, locals, insertions, seenVars);
      } else if (child.type === "JSXExpressionContainer" && isAstNode(child.expression)) {
        tagJsxExpression(child.expression, componentName, locals, insertions, seenVars);
      }
    }
    return;
  }

  if (node.type === "JSXElement" && isAstNode(node.openingElement)) {
    const opening = node.openingElement;
    const tagName = jsxElementName(isAstNode(opening.name) ? opening.name : null);
    if (!tagName) return;

    // Fragments cannot carry attributes — tag their direct children instead.
    if (tagName === "Fragment" || tagName === "React.Fragment") {
      const children = Array.isArray(node.children) ? node.children : [];
      for (const child of children) {
        if (!isAstNode(child)) continue;
        if (child.type === "JSXElement" || child.type === "JSXFragment") {
          tagJsxExpression(child, componentName, locals, insertions, seenVars);
        } else if (child.type === "JSXExpressionContainer" && isAstNode(child.expression)) {
          tagJsxExpression(child.expression, componentName, locals, insertions, seenVars);
        }
      }
      return;
    }

    // Never attach DOM data attributes to React built-in wrappers or Context providers/consumers.
    if (
      SKIP_COMPONENTS.has(tagName) ||
      tagName.endsWith(".Provider") ||
      tagName.endsWith(".Consumer")
    ) {
      return;
    }

    if (hasDataComponentAttr(opening)) return;

    const anchor = isAstNode(opening.typeArguments)
      ? opening.typeArguments
      : isAstNode(opening.name)
        ? opening.name
        : null;
    if (!anchor) return;

    if (!insertions.has(anchor.end)) {
      insertions.set(anchor.end, ` data-component="${componentName}"`);
    }
  }
}

function visitFunctionReturns(
  node: AstNode,
  componentName: string,
  locals: Map<string, AstNode>,
  insertions: Map<number, string>,
): void {
  if (node.type === "ReturnStatement") {
    tagJsxExpression(
      isAstNode(node.argument) ? node.argument : null,
      componentName,
      locals,
      insertions,
      new Set(),
    );
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!isAstNode(item)) continue;
        // Stop at nested functions/classes so callbacks (e.g. `.map(...)`) aren't treated as root returns.
        if (
          item.type === "FunctionDeclaration" ||
          item.type === "FunctionExpression" ||
          item.type === "ArrowFunctionExpression" ||
          item.type === "ClassDeclaration" ||
          item.type === "ClassExpression"
        ) {
          continue;
        }
        visitFunctionReturns(item, componentName, locals, insertions);
      }
    } else if (isAstNode(value)) {
      if (
        value.type === "FunctionDeclaration" ||
        value.type === "FunctionExpression" ||
        value.type === "ArrowFunctionExpression" ||
        value.type === "ClassDeclaration" ||
        value.type === "ClassExpression"
      ) {
        continue;
      }
      visitFunctionReturns(value, componentName, locals, insertions);
    }
  }
}

function processComponentFunction(
  fn: AstNode,
  componentName: string,
  insertions: Map<number, string>,
): void {
  const body = isAstNode(fn.body) ? fn.body : null;
  if (!body) return;

  if (body.type === "BlockStatement") {
    const locals = collectLocalVars(body);
    visitFunctionReturns(body, componentName, locals, insertions);
  } else {
    // Concise arrow function body: `const Foo = () => <div />`
    tagJsxExpression(body, componentName, new Map(), insertions, new Set());
  }
}

function collectTopLevelComponents(
  stmt: AstNode,
  insertions: Map<number, string>,
  componentNames: Set<string>,
): void {
  if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") {
    if (isAstNode(stmt.declaration)) {
      collectTopLevelComponents(stmt.declaration, insertions, componentNames);
    }
    return;
  }

  if (stmt.type === "FunctionDeclaration") {
    const name =
      isAstNode(stmt.id) && stmt.id.type === "Identifier" && typeof stmt.id.name === "string"
        ? stmt.id.name
        : null;
    if (name && COMPONENT_NAME_RE.test(name)) {
      componentNames.add(name);
      processComponentFunction(stmt, name, insertions);
    }
    return;
  }

  if (stmt.type === "VariableDeclaration") {
    const decls = Array.isArray(stmt.declarations) ? stmt.declarations : [];
    for (const decl of decls) {
      if (!isAstNode(decl)) continue;
      const name =
        isAstNode(decl.id) && decl.id.type === "Identifier" && typeof decl.id.name === "string"
          ? decl.id.name
          : null;
      if (!name || !COMPONENT_NAME_RE.test(name)) continue;
      const fn = unwrapComponentFunction(isAstNode(decl.init) ? decl.init : null);
      if (fn) {
        componentNames.add(name);
        processComponentFunction(fn, name, insertions);
      }
    }
  }
}

export function injectComponentNames(code: string, id: string): string | null {
  const cleanId = id.split("?", 1)[0] ?? id;
  if (!TSX_OR_JSX_RE.test(cleanId)) return null;
  if (cleanId.includes("/node_modules/") || cleanId.includes("\\node_modules\\")) return null;
  if (cleanId.endsWith(".test.tsx") || cleanId.endsWith(".spec.tsx")) return null;

  let program: AstNode;
  try {
    const parsed = parseSync(cleanId, code);
    if (parsed.errors.length > 0) return null;
    program = parsed.program as unknown as AstNode;
  } catch {
    return null;
  }

  const insertions = new Map<number, string>();
  const componentNames = new Set<string>();
  const body = Array.isArray(program.body) ? program.body : [];
  for (const stmt of body) {
    if (isAstNode(stmt)) {
      collectTopLevelComponents(stmt, insertions, componentNames);
    }
  }

  if (insertions.size === 0 && componentNames.size === 0) return null;

  const sorted = [...insertions.entries()].sort((a, b) => b[0] - a[0]);
  let result = code;
  for (const [pos, text] of sorted) {
    result = result.slice(0, pos) + text + result.slice(pos);
  }

  if (componentNames.size > 0) {
    const displayNames = [...componentNames]
      .map((name) => `${name}.displayName ??= "${name}";`)
      .join("\n");
    result = `${result}\n${displayNames}\n`;
  }

  return result;
}

/**
 * Automatically injects `data-component="<ComponentName>"` onto each React component's
 * root JSX element so components are easy to identify in browser DevTools.
 */
export function componentNamesPlugin(): Plugin {
  return {
    name: "primary-ui-component-names",
    enforce: "pre",
    transform(code, id) {
      const transformed = injectComponentNames(code, id);
      if (!transformed) return null;
      return { code: transformed, map: null };
    },
  };
}
