import { settingsRequest } from "./settings-api";

/*
 * Installed software: auto-detected CLIs and runtimes on this machine plus user-configured manual
 * entries, organized by slugged category (`claude-code`, `codex`, `antigravity`, `bun`, `node`, or
 * any custom slug). Every read and write targets one machine (`source` is a paired node's petname,
 * or `undefined` for this machine).
 */

export type SoftwareGroupId = "agent-cli" | "llm" | "runtime" | "dev-tool" | "custom";

export type SoftwareCategory = {
  slug: string;
  name: string;
  group: string;
  description?: string;
  binaries?: string[];
  builtin: boolean;
  default_id?: string | null;
};

export type SoftwareInstall = {
  id: string;
  category: string;
  label: string;
  path: string;
  resolved_path?: string | null;
  source: string;
  origin: "detected" | "manual" | string;
  version?: string | null;
  available: boolean;
  is_default: boolean;
  args?: string[];
  env?: Record<string, string>;
  version_args?: string[];
  notes?: string;
};

export type SoftwareState = {
  categories: SoftwareCategory[];
  installs: SoftwareInstall[];
  scanned_at: number;
};

export type SaveSoftware = {
  id: string;
  category: string;
  category_name: string;
  category_description: string;
  label: string;
  path: string;
  args: string[];
  env: Record<string, string>;
  version_args: string[];
  notes: string;
  set_default: boolean;
};

export type SoftwareProbe = {
  path: string;
  expanded_path: string;
  exists: boolean;
  executable: boolean;
  resolved_path?: string | null;
  source: string;
  version?: string | null;
  error?: string | null;
};

// ---- Queries, client cache & URLs ----------------------------------------------------------

const SOFTWARE_CACHE_PREFIX = "adi.software.v1:";

export const SOFTWARE_STALE_TIME_MS = 5 * 60_000;

function softwareStorageKey(source?: string): string {
  return `${SOFTWARE_CACHE_PREFIX}${source?.trim() || "local"}`;
}

function browserStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readCachedSoftware(source?: string): SoftwareState | undefined {
  const storage = browserStorage();
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(softwareStorageKey(source));
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<SoftwareState> | null;
    if (
      !parsed ||
      !Array.isArray(parsed.categories) ||
      !Array.isArray(parsed.installs) ||
      typeof parsed.scanned_at !== "number"
    ) {
      return undefined;
    }
    return parsed as SoftwareState;
  } catch {
    return undefined;
  }
}

export function writeCachedSoftware(source: string | undefined, state: SoftwareState): void {
  const storage = browserStorage();
  if (!storage) return;
  try {
    storage.setItem(softwareStorageKey(source), JSON.stringify(state));
  } catch {
    // Ignore quota / private-mode storage failures.
  }
}

export function formatScannedAt(scannedAtSeconds: number, nowMs = Date.now()): string {
  if (!Number.isFinite(scannedAtSeconds) || scannedAtSeconds <= 0) return "";
  const ageSeconds = Math.max(0, Math.floor(nowMs / 1000 - scannedAtSeconds));
  if (ageSeconds < 60) return "just now";
  const minutes = Math.floor(ageSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export const softwareKey = (source?: string) => ["settings-software", source ?? ""] as const;

export const loadSoftware =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }) => {
    const state = await settingsRequest<SoftwareState>(source, "/software", undefined, signal);
    writeCachedSoftware(source, state);
    return state;
  };

export async function rescanSoftware(source?: string): Promise<SoftwareState> {
  const state = await settingsRequest<SoftwareState>(source, "/software/rescan", {});
  writeCachedSoftware(source, state);
  return state;
}

export type InstallSoftwareResult = {
  ok: boolean;
  category: string;
  installed: boolean;
  output: string;
  error?: string | null;
  state: SoftwareState;
};

export async function installSoftware(
  category: string,
  source?: string,
): Promise<InstallSoftwareResult> {
  const result = await settingsRequest<InstallSoftwareResult>(source, "/software/install", {
    category,
  });
  if (result.state) {
    writeCachedSoftware(source, result.state);
  }
  return result;
}

export type SoftwareAuthStatus = {
  category: string;
  status: "idle" | "starting" | "waiting_browser" | "needs_code" | "completed" | "failed" | string;
  auth_url?: string | null;
  device_code?: string | null;
  needs_code: boolean;
  token_saved: boolean;
  secret_name?: string | null;
  error?: string | null;
};

export async function startSoftwareAuth(
  category: string,
  source?: string,
): Promise<SoftwareAuthStatus> {
  return settingsRequest<SoftwareAuthStatus>(source, "/software/auth/start", { category });
}

export async function getSoftwareAuthStatus(
  category: string,
  source?: string,
): Promise<SoftwareAuthStatus> {
  const query = new URLSearchParams({ category }).toString();
  return settingsRequest<SoftwareAuthStatus>(source, `/software/auth/status?${query}`);
}

export async function submitSoftwareAuthCode(
  category: string,
  code: string,
  source?: string,
): Promise<SoftwareAuthStatus> {
  return settingsRequest<SoftwareAuthStatus>(source, "/software/auth/submit", { category, code });
}

export async function cancelSoftwareAuth(
  category: string,
  source?: string,
): Promise<SoftwareAuthStatus> {
  return settingsRequest<SoftwareAuthStatus>(source, "/software/auth/cancel", { category });
}

export function softwareHref(entryId?: string): string {
  if (!entryId) return "/settings/software";
  return `/settings/software?${new URLSearchParams({ entry: entryId })}`;
}

export function newSoftwareHref(category?: string): string {
  const params = new URLSearchParams({ new: "1" });
  if (category) params.set("category", category);
  return `/settings/software?${params}`;
}

// ---- Groups, slugs & display helpers -------------------------------------------------------

export const CUSTOM_CATEGORY_VALUE = "__custom__";

export const SOFTWARE_GROUPS: readonly { id: SoftwareGroupId; label: string }[] = [
  { id: "agent-cli", label: "AI agent CLIs" },
  { id: "llm", label: "Local LLMs" },
  { id: "runtime", label: "Runtimes" },
  { id: "dev-tool", label: "Developer tools" },
  { id: "custom", label: "Custom" },
];

export function groupLabel(group: string): string {
  return SOFTWARE_GROUPS.find((item) => item.id === group)?.label ?? "Other";
}

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function sourceDisplayLabel(source: string): string {
  switch (source) {
    case "homebrew":
      return "Homebrew";
    case "nvm":
      return "nvm";
    case "fnm":
      return "fnm";
    case "volta":
      return "Volta";
    case "pyenv":
      return "pyenv";
    case "mise":
      return "mise";
    case "asdf":
      return "asdf";
    case "bun":
      return "~/.bun/bin";
    case "cargo":
      return "Cargo";
    case "claude-local":
      return "~/.claude/local";
    case "llama-app":
      return "Llama.app";
    case "local":
      return "~/.local/bin";
    case "app-bundle":
      return "App bundle";
    case "usr-local":
      return "/usr/local/bin";
    case "system":
      return "System";
    case "manual":
      return "Manual";
    default:
      return source || "PATH";
  }
}

export type SoftwareFilter = "all" | "installed" | "missing" | SoftwareGroupId;

export type CategoryWithInstalls = {
  category: SoftwareCategory;
  installs: SoftwareInstall[];
  availableCount: number;
};

export function groupCategories(
  categories: SoftwareCategory[],
  installs: SoftwareInstall[],
  query: string,
  filter: SoftwareFilter = "all",
): { group: string; label: string; items: CategoryWithInstalls[] }[] {
  const byCategory = new Map<string, SoftwareInstall[]>();
  for (const inst of installs) {
    const list = byCategory.get(inst.category);
    if (list) list.push(inst);
    else byCategory.set(inst.category, [inst]);
  }

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matching: CategoryWithInstalls[] = [];

  for (const category of categories) {
    const list = byCategory.get(category.slug) ?? [];
    const availableCount = list.filter((item) => item.available).length;

    if (filter === "installed" && availableCount === 0) continue;
    if (filter === "missing" && availableCount > 0) continue;
    if (
      filter !== "all" &&
      filter !== "installed" &&
      filter !== "missing" &&
      category.group !== filter
    ) {
      continue;
    }

    if (words.length > 0) {
      const text = [
        category.slug,
        category.name,
        category.description,
        ...(category.binaries ?? []),
        ...list.flatMap((inst) => [
          inst.id,
          inst.label,
          inst.path,
          inst.resolved_path,
          inst.source,
          inst.version,
          inst.notes,
        ]),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!words.every((word) => text.includes(word))) continue;
    }

    matching.push({ category, installs: list, availableCount });
  }

  const order = SOFTWARE_GROUPS.map((g) => g.id as string);
  const grouped = new Map<string, CategoryWithInstalls[]>();
  for (const entry of matching) {
    const g = entry.category.group || "custom";
    const bucket = grouped.get(g);
    if (bucket) bucket.push(entry);
    else grouped.set(g, [entry]);
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
    })
    .map(([group, items]) => ({
      group,
      label: groupLabel(group),
      items,
    }));
}

// ---- Manual entry draft, parsing & validation ----------------------------------------------

export type SoftwareDraft = {
  id: string;
  /** Selected category slug, or `CUSTOM_CATEGORY_VALUE` when defining a new custom slug. */
  categoryChoice: string;
  customSlug: string;
  customName: string;
  customDescription: string;
  label: string;
  path: string;
  argsText: string;
  envText: string;
  versionArgsText: string;
  notes: string;
  setDefault: boolean;
};

export function emptySoftwareDraft(
  initialCategory?: string,
  knownSlugs: string[] = [],
): SoftwareDraft {
  const known = initialCategory && knownSlugs.includes(initialCategory);
  return {
    id: "",
    categoryChoice: known
      ? initialCategory
      : initialCategory
        ? CUSTOM_CATEGORY_VALUE
        : knownSlugs[0] || CUSTOM_CATEGORY_VALUE,
    customSlug: known ? "" : normalizeSlug(initialCategory ?? ""),
    customName: "",
    customDescription: "",
    label: "",
    path: "",
    argsText: "",
    envText: "",
    versionArgsText: "",
    notes: "",
    setDefault: false,
  };
}

export function draftOfInstall(
  entry: SoftwareInstall,
  categories: SoftwareCategory[],
): SoftwareDraft {
  const known = categories.some((c) => c.slug === entry.category);
  const envText = Object.entries(entry.env ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  return {
    id: entry.id,
    categoryChoice: known ? entry.category : CUSTOM_CATEGORY_VALUE,
    customSlug: known ? "" : entry.category,
    customName: "",
    customDescription: "",
    label: entry.label ?? "",
    path: entry.path,
    argsText: (entry.args ?? []).join("\n"),
    envText,
    versionArgsText: (entry.version_args ?? []).join(" "),
    notes: entry.notes ?? "",
    setDefault: entry.is_default,
  };
}

export function parseArgsLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function parseVersionArgs(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

export function parseEnvLines(
  text: string,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const env: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      return {
        ok: false,
        error: `Environment variable “${line}” must be in KEY=VALUE form.`,
      };
    }
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return {
        ok: false,
        error: `“${key}” is not a valid environment variable name.`,
      };
    }
    env[key] = val;
  }
  return { ok: true, value: env };
}

export function resolvedCategorySlug(draft: SoftwareDraft): string {
  return draft.categoryChoice === CUSTOM_CATEGORY_VALUE
    ? normalizeSlug(draft.customSlug)
    : draft.categoryChoice;
}

export function softwareDraftProblem(draft: SoftwareDraft): string | null {
  const slug = resolvedCategorySlug(draft);
  if (!slug) return "Choose a category or enter a custom category slug.";
  if (!slugPattern.test(slug)) {
    return "Category slug must use lowercase letters, digits and hyphens (e.g. cursor-cli).";
  }
  if (!draft.path.trim()) return "Enter the executable path.";
  const env = parseEnvLines(draft.envText);
  if (!env.ok) return env.error;
  return null;
}

export function saveSoftwareBody(draft: SoftwareDraft): SaveSoftware {
  const slug = resolvedCategorySlug(draft);
  const env = parseEnvLines(draft.envText);
  const isCustom = draft.categoryChoice === CUSTOM_CATEGORY_VALUE;
  return {
    id: draft.id.trim(),
    category: slug,
    category_name: isCustom ? draft.customName.trim() : "",
    category_description: isCustom ? draft.customDescription.trim() : "",
    label: draft.label.trim(),
    path: draft.path.trim(),
    args: parseArgsLines(draft.argsText),
    env: env.ok ? env.value : {},
    version_args: parseVersionArgs(draft.versionArgsText),
    notes: draft.notes.trim(),
    set_default: draft.setDefault,
  };
}
