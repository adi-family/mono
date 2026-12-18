import { useLocation, useSearchParams } from "react-router-dom";

import { normalizeFilePath, type FileViewMode } from "../../lib/files";

export function useRequestedPath(): {
  path: string;
  comparePath: string | null;
  gitRef: string | null;
  invalid: boolean;
  requestedMode: FileViewMode | null;
} {
  const [searchParams] = useSearchParams();
  const { pathname } = useLocation();
  const rawCompare = searchParams.get("compare");
  const normalizedCompare = rawCompare ? normalizeFilePath(rawCompare) : "";
  const comparePath = normalizedCompare || null;
  const rawRef = searchParams.get("ref")?.trim();
  const gitRef = rawRef || null;
  const rawMode = searchParams.get("mode");
  const requestedMode: FileViewMode | null =
    rawMode === "interactive" ||
    rawMode === "split" ||
    rawMode === "view" ||
    rawMode === "raw" ||
    rawMode === "diff"
      ? rawMode
      : comparePath || gitRef
        ? "diff"
        : null;

  const fromQuery = searchParams.get("path");
  if (fromQuery !== null) {
    const normalized = normalizeFilePath(fromQuery);
    return normalized === null
      ? { path: "", comparePath: null, gitRef: null, invalid: true, requestedMode }
      : { path: normalized, comparePath, gitRef, invalid: false, requestedMode };
  }
  if (pathname.startsWith("/files/")) {
    try {
      const raw = decodeURIComponent(pathname.slice("/files/".length));
      const normalized = normalizeFilePath(raw);
      return normalized === null
        ? { path: "", comparePath: null, gitRef: null, invalid: true, requestedMode }
        : { path: normalized, comparePath, gitRef, invalid: false, requestedMode };
    } catch {
      return { path: "", comparePath: null, gitRef: null, invalid: true, requestedMode };
    }
  }
  return { path: "", comparePath: null, gitRef: null, invalid: false, requestedMode };
}
