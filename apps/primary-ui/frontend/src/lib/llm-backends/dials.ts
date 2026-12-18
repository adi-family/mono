import { PROVIDER_KEY_DEFAULTS } from "./presets";
import {
  ADI_HARNESS,
  CREDENTIAL_FIELDS,
  type AgentFieldOwner,
  type AgentFormField,
  type AgentFormFieldKind,
  type AgentFormSpec,
  type LlmBackendDraft,
} from "./types";

// ---- Schema helpers (mirroring crates/adi-webapp/src/pages/llm_backends.rs) ----------------

export function backendExecutor(runtime: string): string {
  const index = runtime.indexOf(":");
  return index >= 0 ? runtime.slice(0, index) : runtime;
}

export function fieldApplies(field: AgentFormField, runtime: string, provider: string): boolean {
  const ids = field.backend_ids ?? [];
  const executors = field.executors ?? [];
  const providers = field.providers ?? [];
  if (ids.length === 0 && executors.length === 0 && providers.length === 0) return true;
  if (!runtime) return false;
  return (
    ids.includes(runtime) ||
    executors.includes(backendExecutor(runtime)) ||
    (runtime === ADI_HARNESS && !!provider && providers.includes(provider))
  );
}

export function fieldsFor(
  spec: AgentFormSpec,
  owner: AgentFieldOwner,
  runtime: string,
  provider: string,
): AgentFormField[] {
  return spec.fields.filter(
    (field) => field.owner === owner && fieldApplies(field, runtime, provider),
  );
}

export function declaredDials(spec?: AgentFormSpec | null): Set<string> {
  if (!spec) return new Set();
  return new Set(spec.fields.filter((field) => field.owner === "dial").map((field) => field.name));
}

export function modelSuggestionsFor(
  spec: AgentFormSpec,
  runtime: string,
  provider: string,
): string[] {
  const option = spec.backends.find((item) => item.id === runtime);
  const fromSpec = option?.model_suggestions ?? [];
  if (runtime === ADI_HARNESS && provider && PROVIDER_KEY_DEFAULTS[provider]) {
    return PROVIDER_KEY_DEFAULTS[provider].models;
  }
  return fromSpec;
}

/**
 * Split a backend's stored `params` into typed form controls (`dials`) and raw JSON (`extraDials`).
 * Mirrors `crates/adi-webapp/src/state.rs::split_dials` so no round-trip silently retypes a value.
 */
export function splitDials(
  params: Record<string, unknown> | undefined,
  declared: Set<string>,
): { dials: Record<string, string>; extraDials: string } {
  const dials: Record<string, string> = {};
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    const isScalar =
      typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    if (declared.has(key) && isScalar) {
      dials[key] = typeof value === "boolean" ? (value ? "true" : "") : String(value);
    } else {
      extra[key] = value;
    }
  }
  return {
    dials,
    extraDials: Object.keys(extra).length ? JSON.stringify(extra, null, 2) : "",
  };
}

export function parseExtraDials(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'Extra dials must be a JSON object, like { "stop": ["\\n\\n"] }.',
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "invalid JSON";
    return { ok: false, error: `Extra dials are not valid JSON: ${detail}` };
  }
}

export function dialValue(
  kind: AgentFormFieldKind | undefined,
  text: string,
): { ok: true; value: unknown } | { ok: false } {
  if (kind === "checkbox") return { ok: true, value: text === "true" };
  if (kind === "number") {
    const trimmed = text.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { ok: false };
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return { ok: false };
    return { ok: true, value: parsed };
  }
  return { ok: true, value: text };
}

export function buildDialParams(
  draft: Pick<LlmBackendDraft, "dials" | "extraDials">,
  spec?: AgentFormSpec | null,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const extra = parseExtraDials(draft.extraDials);
  if (!extra.ok) return extra;
  const params: Record<string, unknown> = { ...extra.value };
  for (const [name, raw] of Object.entries(draft.dials)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const field = spec?.fields.find((item) => item.name === name);
    const converted = dialValue(field?.type, trimmed);
    if (!converted.ok) {
      return { ok: false, error: `${name} takes a number, and “${trimmed}” is not one.` };
    }
    params[name] = converted.value;
  }
  for (const key of CREDENTIAL_FIELDS) {
    if (key in params) {
      return {
        ok: false,
        error: `“${key}” is a login field, not a dial — set it in Login instead of Extra dials.`,
      };
    }
  }
  if ("model" in params) {
    return {
      ok: false,
      error: "“model” has its own field — set it in Model instead of Extra dials.",
    };
  }
  return { ok: true, value: params };
}
