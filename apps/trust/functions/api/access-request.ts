import { TRUST_DOCUMENTS, TRUST_META } from "../../src/data/trust";

export interface AccessRequestEnv {
  TRUST_REQUEST_WEBHOOK_URL?: string;
  TRUST_REQUEST_WEBHOOK_SECRET?: string;
  SECURITY_EMAIL?: string;
}

export interface ValidatedAccessRequest {
  name: string;
  email: string;
  company: string;
  role: string;
  notes: string;
  documents: string[];
  ndaAccepted: true;
  isHoneypot: boolean;
}

const VALID_GATED_IDS = new Set(
  TRUST_DOCUMENTS.filter((d) => d.access === "gated").map((d) => d.id),
);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function validateAccessRequest(
  input: unknown,
): { ok: true; data: ValidatedAccessRequest } | { ok: false; error: string } {
  if (!input || typeof input !== "object") {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const body = input as Record<string, unknown>;

  const honeypot = typeof body.website === "string" ? body.website.trim() : "";
  if (honeypot.length > 0) {
    return {
      ok: true,
      data: {
        name: "",
        email: "",
        company: "",
        role: "",
        notes: "",
        documents: [],
        ndaAccepted: true,
        isHoneypot: true,
      },
    };
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const company = typeof body.company === "string" ? body.company.trim() : "";
  const role = typeof body.role === "string" ? body.role.trim() : "";
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";

  if (name.length < 2 || name.length > 120) {
    return { ok: false, error: "Please provide your full name (2–120 characters)." };
  }
  if (!EMAIL_RE.test(email) || email.length > 180) {
    return { ok: false, error: "Please provide a valid work email address." };
  }
  if (company.length < 2 || company.length > 140) {
    return { ok: false, error: "Please provide your organization name (2–140 characters)." };
  }
  if (role.length > 120) {
    return { ok: false, error: "Role must be 120 characters or fewer." };
  }
  if (notes.length > 2000) {
    return { ok: false, error: "Notes must be 2000 characters or fewer." };
  }

  if (!Array.isArray(body.documents) || body.documents.length === 0) {
    return { ok: false, error: "Select at least one document." };
  }
  const documents = Array.from(
    new Set(
      body.documents
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => VALID_GATED_IDS.has(id)),
    ),
  );
  if (documents.length === 0) {
    return { ok: false, error: "No recognized enterprise document IDs were selected." };
  }

  if (body.ndaAccepted !== true) {
    return { ok: false, error: "Confidentiality acknowledgment is required." };
  }

  return {
    ok: true,
    data: {
      name,
      email,
      company,
      role,
      notes,
      documents,
      ndaAccepted: true,
      isHoneypot: false,
    },
  };
}

function makeReferenceId(now = new Date()): string {
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, "");
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `TR-${ymd}-${hex}`;
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function handleAccessRequest(
  request: Request,
  env: AccessRequestEnv,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON request body." }, 400);
  }

  const parsed = validateAccessRequest(raw);
  if (!parsed.ok) {
    return jsonResponse({ ok: false, error: parsed.error }, 400);
  }

  const referenceId = makeReferenceId();

  // Silently accept honeypot submissions without forwarding or alerting.
  if (parsed.data.isHoneypot) {
    return jsonResponse(
      {
        ok: true,
        referenceId,
        delivery: "accepted",
        message: "Request received.",
      },
      202,
    );
  }

  const webhookUrl = env.TRUST_REQUEST_WEBHOOK_URL?.trim();
  const securityEmail = env.SECURITY_EMAIL?.trim() || TRUST_META.securityEmail;

  if (webhookUrl) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "adi-trust-center/1.0",
    };
    if (env.TRUST_REQUEST_WEBHOOK_SECRET) {
      headers["x-adi-hook-secret"] = env.TRUST_REQUEST_WEBHOOK_SECRET;
    }
    try {
      const res = await fetchFn(webhookUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          event: "trust_center.access_request",
          reference_id: referenceId,
          submitted_at: new Date().toISOString(),
          requester: {
            name: parsed.data.name,
            email: parsed.data.email,
            company: parsed.data.company,
            role: parsed.data.role || null,
          },
          documents: parsed.data.documents,
          notes: parsed.data.notes || null,
          nda_acknowledged: parsed.data.ndaAccepted,
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        return jsonResponse(
          {
            ok: true,
            referenceId,
            delivery: "webhook",
            message: `Our security team (${securityEmail}) has been notified and will follow up by email.`,
          },
          202,
        );
      }
    } catch {
      // Fall through to graceful email fallback so the requester is never stranded.
    }
  }

  return jsonResponse(
    {
      ok: true,
      referenceId,
      delivery: "fallback",
      message: `Automated webhook dispatch is not configured on this preview; please email ${securityEmail} with reference ${referenceId}.`,
    },
    202,
  );
}

export const onRequestPost: PagesFunction<AccessRequestEnv> = async (context) => {
  return handleAccessRequest(context.request, context.env);
};
