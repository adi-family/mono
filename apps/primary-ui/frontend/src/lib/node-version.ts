import { appApiBase } from "./app-api";

export type AdiVersionTuple = readonly [major: number, minor: number, patch: number];

/**
 * Minimum version requirement, either a single SemVer string (regular track) or an explicit pair
 * for regular (`1.x.y`) and Enterprise (`2026.x.y`) release trains.
 */
export type MinVersionSpec =
  | string
  | {
      regular: string;
      enterprise: string;
    };

interface CachedNodeVersion {
  version: string;
  expiresAt: number;
}

/** Cache remote node versions for 10 minutes so updates are picked up without polling `/health`. */
export const NODE_VERSION_TTL_MS = 10 * 60_000;

const nodeVersionCache = new Map<string, CachedNodeVersion>();
const inFlightVersionProbes = new Map<string, Promise<string | null>>();

/**
 * Parse an ADI version string (`v1.59.0`, `1.59`, `2026.39.0`, `0.1.0`) into `[major, minor, patch]`.
 * Strips an optional leading `v` and any `-prerelease` / `+build` suffix.
 */
export function parseAdiVersion(raw: string | null | undefined): AdiVersionTuple | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^v/i, "").split(/[-+]/, 1)[0] ?? "";
  if (!cleaned) return null;
  const parts = cleaned.split(".");
  if (parts.length < 1 || parts.length > 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
}

/**
 * Enterprise ADI releases use CalVer (`2026.40.0`, `2026.41.0`, ...), whereas regular ADI
 * releases use SemVer (`1.58.0`, `1.59.0`, ...).
 */
export function isEnterpriseVersion(version: AdiVersionTuple): boolean {
  return version[0] >= 2000;
}

/**
 * Local/dev builds without `ADI_VERSION` stamped report the workspace default `0.1.0`.
 */
export function isDevAdiVersion(version: AdiVersionTuple): boolean {
  return version[0] === 0 && version[1] === 1 && version[2] === 0;
}

/**
 * Returns `true` when `version` meets `minVersion` (e.g. `"1.59.0"` or
 * `{ regular: "1.59.0", enterprise: "2026.41.0" }`).
 *
 * - Dev builds (`0.1.0`) are treated as meeting the minimum version (runtime fallback still guards
 *   against stale dev binaries).
 * - Enterprise CalVer builds (`20xx.y.z`) are compared against `minVersion.enterprise` when given;
 *   if only a regular SemVer string is passed, Enterprise builds return `false`.
 * - Unparseable or missing versions return `false`.
 */
export function versionAtLeast(
  version: string | null | undefined,
  minVersion: MinVersionSpec,
): boolean {
  const actual = parseAdiVersion(version);
  if (actual === null) return false;
  if (isDevAdiVersion(actual)) return true;

  const targetRaw =
    typeof minVersion === "string"
      ? minVersion
      : isEnterpriseVersion(actual)
        ? minVersion.enterprise
        : minVersion.regular;
  const minimum = parseAdiVersion(targetRaw);
  if (minimum === null) return false;

  if (isEnterpriseVersion(actual) !== isEnterpriseVersion(minimum)) {
    return false;
  }

  if (actual[0] !== minimum[0]) return actual[0] > minimum[0];
  if (actual[1] !== minimum[1]) return actual[1] > minimum[1];
  return actual[2] >= minimum[2];
}

/** Return the cached version for a paired node if still fresh, or `undefined` if unknown. */
export function getCachedNodeVersion(source: string | undefined): string | undefined {
  if (source === undefined) return undefined;
  const entry = nodeVersionCache.get(source);
  if (!entry) return undefined;
  if (Date.now() < entry.expiresAt) return entry.version;
  nodeVersionCache.delete(source);
  return undefined;
}

/** Explicitly seed a node's cached version (useful when already known or in tests). */
export function setCachedNodeVersion(source: string, version: string): void {
  nodeVersionCache.set(source, {
    version,
    expiresAt: Date.now() + NODE_VERSION_TTL_MS,
  });
}

/** Clear cached remote node versions and in-flight probes (primarily for tests). */
export function resetNodeVersionCache(): void {
  nodeVersionCache.clear();
  inFlightVersionProbes.clear();
}

/**
 * Fetch and cache a paired node's ADI version from `GET /api/node/<source>/api/health`.
 * Concurrent callers for the same node share a single in-flight request.
 * Returns `null` if the probe fails or returns no version string.
 */
export async function fetchNodeVersion(source: string): Promise<string | null> {
  const cached = getCachedNodeVersion(source);
  if (cached !== undefined) return cached;

  const existing = inFlightVersionProbes.get(source);
  if (existing) return existing;

  const probe = (async (): Promise<string | null> => {
    try {
      const response = await fetch(`${appApiBase(source)}/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { version?: unknown } | null;
      if (typeof body?.version === "string" && body.version.trim().length > 0) {
        const version = body.version.trim();
        setCachedNodeVersion(source, version);
        return version;
      }
      return null;
    } catch {
      return null;
    } finally {
      inFlightVersionProbes.delete(source);
    }
  })();

  inFlightVersionProbes.set(source, probe);
  return probe;
}

/**
 * Synchronous check against the cached version of a paired node.
 * Returns `undefined` when the node's version hasn't been probed yet.
 */
export function isCachedNodeAtLeast(
  source: string | undefined,
  minVersion: MinVersionSpec,
): boolean | undefined {
  if (source === undefined) return true;
  const cached = getCachedNodeVersion(source);
  if (cached === undefined) return undefined;
  return versionAtLeast(cached, minVersion);
}

/**
 * Check whether `source` supports a feature introduced in `minVersion` (e.g. `"1.59.0"` or
 * `{ regular: "1.59.0", enterprise: "2026.41.0" }`).
 *
 * - Local node (`source === undefined`) always returns `true`.
 * - Remote nodes are probed once via `/health` and cached for `NODE_VERSION_TTL_MS`.
 * - If `/health` cannot be reached or returns no version, returns `true` so callers fall back
 *   to normal request error handling rather than falsely blocking on transient errors.
 */
export async function nodeSupportsMinVersion(
  source: string | undefined,
  minVersion: MinVersionSpec,
): Promise<boolean> {
  if (source === undefined) return true;
  const version = await fetchNodeVersion(source);
  if (version === null) return true;
  return versionAtLeast(version, minVersion);
}
