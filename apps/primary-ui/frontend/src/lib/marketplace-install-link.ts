import type { MarketplaceState } from "./marketplace";

export const OFFICIAL_MARKETPLACE_NAME = "store";
export const OFFICIAL_MARKETPLACE_URL =
  "https://raw.githubusercontent.com/adi-family/marketplace/main/apps/marketplace.json";

export type InstallLinkIntent = {
  sourceUrl?: string;
  suggestedName?: string;
  marketplaceName?: string;
  slug?: string;
  element?: string;
};

export type InstallLinkValidation =
  { ok: true; intent: InstallLinkIntent } | { ok: false; error: string };

const SAFE_NAME = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

export function isValidMarketplaceUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    (trimmed.startsWith("https://") && trimmed.length > "https://".length) ||
    (trimmed.startsWith("file:///") && trimmed.length > "file:///".length)
  );
}

export function sanitizeMarketplaceName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return cleaned.slice(0, 48);
}

/** Derive a friendly default local marketplace name from a manifest URL. */
export function deriveMarketplaceName(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") {
      const segments = parsed.pathname.split("/").filter(Boolean);
      const candidate = segments.length >= 2 ? segments[segments.length - 2] : segments[0];
      return sanitizeMarketplaceName(candidate ?? "") || "local";
    }
    const host = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (
      (host === "raw.githubusercontent.com" ||
        host === "github.com" ||
        host === "gist.githubusercontent.com") &&
      segments.length >= 1
    ) {
      const owner = sanitizeMarketplaceName(segments[0]);
      if (owner) return owner;
    }
    const hostLabel = host.replace(/^www\./, "").split(".")[0] ?? "";
    return sanitizeMarketplaceName(hostLabel) || "marketplace";
  } catch {
    return "marketplace";
  }
}

/** Pick a unique local name that does not collide with any already-configured source. */
export function uniqueMarketplaceName(preferred: string, existingNames: Iterable<string>): string {
  const taken = new Set(Array.from(existingNames, (name) => name.trim().toLowerCase()));
  const base = sanitizeMarketplaceName(preferred) || "marketplace";
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export function isValidLocalName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed !== "." && trimmed !== ".." && SAFE_NAME.test(trimmed);
}

/** Parse and validate query parameters from `/marketplace/install?...` or `adi://marketplace/install?...`. */
export function parseInstallLinkParams(params: URLSearchParams): InstallLinkValidation {
  const sourceUrl = params.get("source")?.trim() || undefined;
  const suggestedName = params.get("name")?.trim() || undefined;
  const marketplaceName = params.get("marketplace")?.trim() || undefined;
  const slug = params.get("slug")?.trim() || undefined;
  const element = params.get("element")?.trim() || undefined;

  if (sourceUrl && !isValidMarketplaceUrl(sourceUrl)) {
    return {
      ok: false,
      error: "Marketplace source URL must use https:// (or file:/// for local development).",
    };
  }

  if (!sourceUrl && !slug && !marketplaceName) {
    return {
      ok: false,
      error: "This install link is missing a marketplace source URL or package slug.",
    };
  }

  return {
    ok: true,
    intent: {
      sourceUrl,
      suggestedName,
      marketplaceName,
      slug,
      element,
    },
  };
}

export type ResolvedInstallSource =
  | { status: "configured"; localName: string; url: string }
  | { status: "missing"; url: string; suggestedName: string }
  | { status: "unresolvable"; error: string };

/**
 * Determine whether the target marketplace is already configured on this machine.
 * Matches by manifest URL first so a user who added the same marketplace under a custom
 * local name is routed straight to their existing source instead of adding a duplicate.
 */
export function resolveInstallSource(
  intent: InstallLinkIntent,
  sources: MarketplaceState["sources"],
): ResolvedInstallSource {
  const existingNames = sources.map((s) => s.name);

  if (intent.sourceUrl) {
    const normalized = intent.sourceUrl.trim();
    const byUrl = sources.find((s) => s.url.trim() === normalized);
    if (byUrl) {
      return { status: "configured", localName: byUrl.name, url: byUrl.url };
    }
    const preferred =
      intent.suggestedName || intent.marketplaceName || deriveMarketplaceName(normalized);
    return {
      status: "missing",
      url: normalized,
      suggestedName: uniqueMarketplaceName(preferred, existingNames),
    };
  }

  const targetName = intent.marketplaceName || OFFICIAL_MARKETPLACE_NAME;
  const byName = sources.find((s) => s.name === targetName);
  if (byName) {
    return { status: "configured", localName: byName.name, url: byName.url };
  }

  if (targetName === OFFICIAL_MARKETPLACE_NAME) {
    return {
      status: "missing",
      url: OFFICIAL_MARKETPLACE_URL,
      suggestedName: uniqueMarketplaceName(OFFICIAL_MARKETPLACE_NAME, existingNames),
    };
  }

  return {
    status: "unresolvable",
    error: `Marketplace "${targetName}" is not configured on this machine, and this link did not include its manifest URL.`,
  };
}

/** Build the package route that opens the install dialog directly for a resolved bundle/element. */
export function packageInstallHref(localName: string, slug: string, element?: string): string {
  const base = `/marketplace/${encodeURIComponent(localName)}/${encodeURIComponent(slug)}`;
  const query = new URLSearchParams({ install: "1" });
  if (element) query.set("element", element);
  return `${base}?${query.toString()}`;
}
