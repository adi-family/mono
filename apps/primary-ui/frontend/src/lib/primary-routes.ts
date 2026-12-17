import { chatRoute } from "./app-chat-queries";

/** Keep existing ADI chat bookmarks usable when the React UI becomes the primary panel. */
export function legacyChatDestination(pathname: string): string | null {
  const parts = pathname.replace(/\/+$/, "").split("/");
  if (parts[0] !== "" || parts[1] !== "chat") return null;
  try {
    const segments = parts.slice(2).map(decodeURIComponent);
    let node: string | undefined;
    if (segments[0]?.startsWith("@")) {
      node = segments.shift()!.slice(1);
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(node)) return null;
    }
    if (segments.length > 2 || segments.some((segment) => !segment)) return null;
    if (segments[1]) {
      return `${chatRoute}/${encodeURIComponent(segments[1])}${node ? `?node=${encodeURIComponent(node)}` : ""}`;
    }
    // An explicit empty run keeps unselected and agent-only bookmarks from resuming history.
    // It also makes /chat select this machine even when only remote sources were saved.
    return `${chatRoute}?${new URLSearchParams({
      ...(segments[0] ? { agent: segments[0] } : {}),
      run: "",
      ...(node ? { node } : {}),
    })}`;
  } catch {
    return null;
  }
}

/** Redirect legacy `/interface` URLs to canonical `/chats` and `/chats/:runId` routes. */
export function legacyInterfaceDestination(search: string): {
  to: string;
  state?: { agent: string };
} {
  const params = new URLSearchParams(search);
  const run = params.get("run");
  const agent = params.get("agent") || undefined;
  const node = params.get("node") || undefined;
  if (run) {
    return {
      to: `${chatRoute}/${encodeURIComponent(run)}${node ? `?node=${encodeURIComponent(node)}` : ""}`,
      ...(agent ? { state: { agent } } : {}),
    };
  }
  return { to: `${chatRoute}${search}` };
}
