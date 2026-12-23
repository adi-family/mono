import { LIVE_ENDPOINTS, RELEASE_MANIFEST_URL } from "../../src/data/trust";

export interface StatusEnv {
  RELEASE_MANIFEST_URL?: string;
}

export interface ServiceProbeResult {
  id: string;
  name: string;
  host: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
}

export interface ReleaseArtifactSummary {
  url: string;
  sha256: string;
  size?: number;
}

export interface ReleaseSummary {
  version: string;
  pub_date?: string;
  dmg?: ReleaseArtifactSummary;
  artifacts: Record<string, ReleaseArtifactSummary>;
}

export interface StatusPayload {
  checkedAt: string;
  services: ServiceProbeResult[];
  release: ReleaseSummary | null;
}

type FetchLike = typeof fetch;

interface EndpointTarget {
  readonly id: string;
  readonly name: string;
  readonly host: string;
  readonly url: string;
}

async function probeEndpoint(
  ep: EndpointTarget,
  fetchFn: FetchLike,
  timeoutMs = 4500,
): Promise<{ probe: ServiceProbeResult; manifestBody?: unknown }> {
  const started = Date.now();
  try {
    const isManifest = ep.id === "release-manifest";
    const res = await fetchFn(ep.url, {
      method: isManifest ? "GET" : "GET",
      redirect: "follow",
      headers: {
        "user-agent": "adi-trust-center-status/1.0",
        accept: isManifest ? "application/json" : "*/*",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    let manifestBody: unknown;
    if (isManifest && res.ok) {
      try {
        manifestBody = await res.json();
      } catch {
        manifestBody = undefined;
      }
    }
    // Any 2xx/3xx/401/404 from an edge router root proves the service is answering; for
    // health/well-known/docs/manifest we expect 2xx.
    const ok = ep.id === "oauth-router" ? res.status < 500 : res.ok;
    return {
      probe: {
        id: ep.id,
        name: ep.name,
        host: ep.host,
        ok,
        status: res.status,
        latencyMs,
      },
      manifestBody,
    };
  } catch {
    return {
      probe: {
        id: ep.id,
        name: ep.name,
        host: ep.host,
        ok: false,
        status: null,
        latencyMs: Date.now() - started,
      },
    };
  }
}

function parseReleaseSummary(raw: unknown): ReleaseSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== "string" || !obj.version.trim()) return null;

  const artifacts: Record<string, ReleaseArtifactSummary> = {};
  if (obj.artifacts && typeof obj.artifacts === "object") {
    for (const [k, v] of Object.entries(obj.artifacts as Record<string, unknown>)) {
      if (v && typeof v === "object") {
        const a = v as Record<string, unknown>;
        if (typeof a.url === "string" && typeof a.sha256 === "string") {
          artifacts[k] = {
            url: a.url,
            sha256: a.sha256,
            size: typeof a.size === "number" ? a.size : undefined,
          };
        }
      }
    }
  }

  let dmg: ReleaseArtifactSummary | undefined;
  if (obj.dmg && typeof obj.dmg === "object") {
    const d = obj.dmg as Record<string, unknown>;
    if (typeof d.url === "string" && typeof d.sha256 === "string") {
      dmg = {
        url: d.url,
        sha256: d.sha256,
        size: typeof d.size === "number" ? d.size : undefined,
      };
    }
  }

  return {
    version: obj.version.trim(),
    pub_date: typeof obj.pub_date === "string" ? obj.pub_date : undefined,
    dmg,
    artifacts,
  };
}

export async function handleStatusRequest(
  env: StatusEnv,
  fetchFn: FetchLike = fetch,
): Promise<Response> {
  const manifestUrl = env.RELEASE_MANIFEST_URL || RELEASE_MANIFEST_URL;
  const targets = LIVE_ENDPOINTS.map((ep) =>
    ep.id === "release-manifest" ? { ...ep, url: manifestUrl } : ep,
  );

  const results = await Promise.all(targets.map((ep) => probeEndpoint(ep, fetchFn)));
  const services = results.map((r) => r.probe);
  const manifestRaw = results.find((r) => r.probe.id === "release-manifest")?.manifestBody;
  const release = parseReleaseSummary(manifestRaw);

  const payload: StatusPayload = {
    checkedAt: new Date().toISOString(),
    services,
    release,
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60, s-maxage=60",
      "x-content-type-options": "nosniff",
    },
  });
}

export const onRequestGet: PagesFunction<StatusEnv> = async (context) => {
  return handleStatusRequest(context.env);
};
