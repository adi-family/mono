export interface ParsedAgentReactor {
  id: string;
  source?: string;
}

/**
 * Parse an agent reactor id (`"agent:<id>"` or `"agent:<source>:<id>"`).
 * Returns `null` for human viewer ids (`"local"` or mesh peer petnames).
 */
export function parseAgentReactorId(raw: string): ParsedAgentReactor | null {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("agent:")) return null;
  const rest = trimmed.slice("agent:".length).trim();
  if (!rest) return null;
  const colon = rest.indexOf(":");
  if (colon > 0 && colon < rest.length - 1) {
    return {
      source: rest.slice(0, colon).trim(),
      id: rest.slice(colon + 1).trim(),
    };
  }
  return { id: rest };
}

export function isAgentReactorId(raw: string): boolean {
  return parseAgentReactorId(raw) !== null;
}

export function hasAgentReactor(users: readonly string[]): boolean {
  return users.some((u) => isAgentReactorId(u));
}

export function formatAgentReactorLabel(
  parsed: ParsedAgentReactor,
  displayName?: string | null,
): string {
  const label = displayName?.trim() || parsed.id;
  return parsed.source ? `${label} (@${parsed.source}) · agent` : `${label} · agent`;
}
