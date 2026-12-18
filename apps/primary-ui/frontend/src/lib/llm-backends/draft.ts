import { buildDialParams, declaredDials, fieldApplies, splitDials } from "./dials";
import { softwareCategoryForRuntime, suggestUniqueId } from "./presets";
import {
  CLAUDE_SDK_HARNESS,
  backendNamePattern,
  type AgentFormSpec,
  type BackendSetupPreset,
  type BackendStatusFilter,
  type CredentialFieldName,
  type LlmBackend,
  type LlmBackendDraft,
  type SaveLlmBackend,
} from "./types";

// ---- Draft shape & conversion --------------------------------------------------------------

export const emptyDraft: LlmBackendDraft = {
  id: "",
  label: "",
  kind: "single",
  members: [],
  runtime: "",
  model: "",
  contextTokens: "",
  settings: "",
  provider: "",
  baseUrl: "",
  apiKeyEnv: "",
  software: "",
  dials: {},
  extraDials: "",
  rules: [],
  probeOn: false,
  probeModel: "",
  probePrompt: "ok",
  inlineApiKey: "",
};

export function draftOf(backend: LlmBackend, spec?: AgentFormSpec | null): LlmBackendDraft {
  const { dials, extraDials } = splitDials(backend.params, declaredDials(spec));
  return {
    id: backend.id,
    label: backend.label ?? "",
    kind: backend.kind === "group" ? "group" : "single",
    members: [...(backend.members ?? [])],
    runtime: backend.runtime ?? "",
    model: backend.model ?? "",
    contextTokens: backend.context_tokens ? String(backend.context_tokens) : "",
    settings: backend.settings ?? "",
    provider: backend.provider ?? "",
    baseUrl: backend.base_url ?? "",
    apiKeyEnv: backend.api_key_env ?? "",
    software: backend.software ?? "",
    dials,
    extraDials,
    rules: (backend.limit_rules ?? []).map((rule) => ({
      match: rule.match,
      class: rule.class || "quota",
      scope: rule.scope || "model",
      resume: rule.resume || "from_message",
      fixed: rule.fixed ?? null,
    })),
    probeOn: !!backend.probe,
    probeModel: backend.probe?.model ?? "",
    probePrompt: backend.probe?.prompt ?? "ok",
    inlineApiKey: "",
  };
}

/** Duplicate an existing backend into a new draft with a fresh unique id. */
export function cloneDraft(
  backend: LlmBackend,
  existingIds: Iterable<string>,
  spec?: AgentFormSpec | null,
): LlmBackendDraft {
  const base = draftOf(backend, spec);
  return {
    ...base,
    id: suggestUniqueId(backend.id, existingIds),
    label: base.label ? `${base.label} (copy)` : "",
  };
}

/**
 * Apply a setup preset to a draft, keeping a user-typed name unless `autoId` says the previous
 * name was auto-generated (or blank).
 */
export function applyBackendPreset(
  current: LlmBackendDraft,
  preset: BackendSetupPreset,
  existingIds: Iterable<string>,
  autoId: boolean,
): LlmBackendDraft {
  return {
    ...emptyDraft,
    id: autoId ? suggestUniqueId(preset.suggestedId, existingIds) : current.id,
    label: autoId ? preset.suggestedLabel : current.label,
    kind: "single",
    runtime: preset.runtime,
    provider: preset.provider ?? "",
    model: preset.model,
    contextTokens: preset.contextTokens ? String(preset.contextTokens) : "",
    apiKeyEnv: preset.apiKeyEnv ?? "",
    baseUrl: preset.baseUrl ?? "",
    settings: preset.settings ?? "",
    rules: preset.limitRules.map((rule) => ({ ...rule })),
    probeOn: false,
    probeModel: "",
    probePrompt: "ok",
    inlineApiKey: "",
  };
}

/**
 * Derive the hold credential key the same way `LlmBackendManifest::credential` does on the server,
 * so the editor can warn when another backend already shares this subscription.
 */
export function deriveCredential(
  draft: Pick<
    LlmBackendDraft,
    "kind" | "runtime" | "settings" | "provider" | "baseUrl" | "apiKeyEnv"
  >,
): string {
  if (draft.kind === "group") return "";
  const settings = draft.settings.trim();
  if (settings) return `settings:${settings}`;
  const parts = [draft.provider.trim(), draft.baseUrl.trim(), draft.apiKeyEnv.trim()].filter(
    Boolean,
  );
  if (parts.length) return parts.join("|");
  const runtime = draft.runtime.trim();
  return runtime ? `runtime:${runtime}` : "";
}

/** Existing backends that share the same derived credential as this draft. */
export function sharedCredentialBackends(
  draft: LlmBackendDraft,
  backends: LlmBackend[],
  editingId?: string,
): LlmBackend[] {
  const cred = deriveCredential(draft);
  if (!cred) return [];
  const normalize = (value: string) => value.replace(/^settings:~\//, "settings:/").toLowerCase();
  const target = normalize(cred);
  return backends.filter((item) => {
    if (item.kind === "group" || item.id === editingId) return false;
    const other = item.credential ?? "";
    if (!other) return false;
    if (other === cred) return true;
    // Match `~/...` against expanded `/Users/.../` paths by suffix when settings paths align.
    if (draft.settings.trim().startsWith("~/") && other.startsWith("settings:")) {
      const tail = draft.settings.trim().slice(1);
      return other.endsWith(tail);
    }
    return normalize(other) === target;
  });
}

/** Validate a draft before saving or testing (`forTest` relaxes the required id check). */
export function draftProblem(
  draft: LlmBackendDraft,
  spec: AgentFormSpec | null | undefined,
  options: { forTest?: boolean; editingId?: string; existingIds?: string[] } = {},
): string | null {
  const id = draft.id.trim();
  if (!options.forTest) {
    if (!id) return "Give the backend a name.";
    if (!backendNamePattern.test(id)) {
      return "Use ASCII letters, digits, '.', '-' or '_' for the name — it becomes the filename.";
    }
    if (options.existingIds && id !== options.editingId && options.existingIds.includes(id)) {
      return `A backend named “${id}” already exists. Pick a different name or edit that one.`;
    }
  }

  if (draft.kind === "group") {
    if (draft.members.length === 0) return "A group needs at least one member backend.";
    if (id && draft.members.includes(id)) return "A group cannot include itself as a member.";
    return null;
  }

  if (!draft.runtime.trim()) return "Pick a runtime for this backend.";

  const ctx = draft.contextTokens.trim();
  if (ctx && (!/^\d+$/.test(ctx) || !Number.isSafeInteger(Number(ctx)))) {
    return "Context window must be a whole number of tokens (for example 200000).";
  }

  const params = buildDialParams(draft, spec);
  if (!params.ok) return params.error;

  if (draft.inlineApiKey && !draft.apiKeyEnv.trim()) {
    return "Set an API key environment variable name before storing an API key.";
  }
  return null;
}

/** Build the wire payload for `POST /api/llm/backends/save` (and `draft` for `/test`). */
export function saveBody(
  draft: LlmBackendDraft,
  spec: AgentFormSpec | null | undefined,
  editingId?: string,
): SaveLlmBackend {
  const id = draft.id.trim();
  const renaming = !!editingId && editingId !== id;

  if (draft.kind === "group") {
    return {
      id,
      label: draft.label.trim(),
      kind: "group",
      members: draft.members.map((m) => m.trim()).filter(Boolean),
      runtime: "",
      model: "",
      context_tokens: 0,
      settings: "",
      provider: "",
      base_url: "",
      api_key_env: "",
      software: "",
      params: {},
      limit_rules: [],
      probe: null,
      ...(renaming ? { rename_from: editingId } : {}),
    };
  }

  const runtime = draft.runtime.trim();
  const provider = draft.provider.trim();
  const login = (name: CredentialFieldName, value: string): string => {
    const applies =
      spec?.fields.some(
        (field) =>
          field.name === name &&
          field.owner === "credential" &&
          fieldApplies(field, runtime, provider),
      ) ?? false;
    return applies ? value.trim() : "";
  };
  const params = buildDialParams(draft, spec);
  const contextTokens = Number.parseInt(draft.contextTokens.trim(), 10);

  return {
    id,
    label: draft.label.trim(),
    kind: "single",
    members: [],
    runtime,
    model: draft.model.trim(),
    context_tokens: Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0,
    settings: login("settings", draft.settings),
    provider: login("provider", draft.provider),
    base_url: login("base_url", draft.baseUrl),
    api_key_env:
      runtime === CLAUDE_SDK_HARNESS
        ? draft.apiKeyEnv.trim()
        : login("api_key_env", draft.apiKeyEnv),
    software: softwareCategoryForRuntime(runtime) ? draft.software.trim() : "",
    params: params.ok ? params.value : {},
    limit_rules: draft.rules
      .filter((rule) => rule.match.trim().length > 0)
      .map((rule) => ({
        match: rule.match.trim(),
        class: rule.class || "quota",
        scope: rule.scope || "model",
        resume: rule.resume || "from_message",
        ...(rule.fixed?.trim() ? { fixed: rule.fixed.trim() } : {}),
      })),
    probe: draft.probeOn
      ? {
          ...(draft.probeModel.trim() ? { model: draft.probeModel.trim() } : {}),
          prompt: draft.probePrompt.trim() || "ok",
        }
      : null,
    ...(renaming ? { rename_from: editingId } : {}),
  };
}

/**
 * The pasted value a save should store in Secrets, and the name to store it under.
 *
 * Never for a name that is already stored. The paste field is only shown for a name with nothing
 * behind it, so a value still held when the name points at a stored secret was typed for a
 * different name, and writing it would replace a secret other backends rely on.
 */
export function inlineSecretToStore(
  draft: Pick<LlmBackendDraft, "apiKeyEnv" | "inlineApiKey">,
  storedNames: ReadonlySet<string>,
): { name: string; value: string } | undefined {
  const name = draft.apiKeyEnv.trim();
  if (!name || !draft.inlineApiKey || storedNames.has(name)) return undefined;
  return { name, value: draft.inlineApiKey };
}

// ---- Display, sorting & filtering ----------------------------------------------------------

export function displayName(backend: Pick<LlmBackend, "id" | "label">): string {
  return backend.label?.trim() || backend.id;
}

export function formatTokens(n: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.floor(n / 1_000)}k`;
  return String(n);
}

/** Shorten a long credential from the front so the distinguishing tail stays visible. */
export function shortCredential(credential: string): string {
  if (credential.length <= 32) return credential;
  return `…${credential.slice(-31)}`;
}

export function isGroupBackend(backend: Pick<LlmBackend, "kind">): boolean {
  return backend.kind === "group";
}

/** Limited backends sort to the top so live holds are seen immediately; then alphabetical. */
export function sortBackends(backends: LlmBackend[]): LlmBackend[] {
  return [...backends].sort((a, b) => {
    const heldDiff = Number(!!b.hold) - Number(!!a.hold);
    if (heldDiff !== 0) return heldDiff;
    return displayName(a).localeCompare(displayName(b)) || a.id.localeCompare(b.id);
  });
}

export function filterBackends(
  backends: LlmBackend[],
  query: string,
  filter: BackendStatusFilter = "all",
): LlmBackend[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return backends.filter((backend) => {
    if (filter === "limited" && !backend.hold) return false;
    if (!words.length) return true;
    const text = [
      backend.id,
      backend.label,
      backend.kind,
      backend.runtime,
      backend.model,
      backend.provider,
      backend.credential,
      backend.api_key_env,
      ...(backend.used_by ?? []),
      ...(backend.members ?? []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function moveMember(members: readonly string[], from: number, to: number): string[] {
  if (from < 0 || to < 0 || from >= members.length || to >= members.length || from === to) {
    return [...members];
  }
  const next = [...members];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
