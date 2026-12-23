import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  buildTrustManifest,
  COMPLIANCE_ITEMS,
  OUTBOUND_CONNECTIONS,
  SECURITY_CONTROLS,
  TRUST_DOCUMENTS,
  VDP_POLICY,
} from "../src/data/trust";
import { handleAccessRequest, validateAccessRequest } from "../functions/api/access-request";
import { handleStatusRequest } from "../functions/api/status";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const APP_ROOT = resolve(import.meta.dir, "..");

describe("Trust Center data integrity", () => {
  test("every security control has a unique sequential ID and points to a real file in the repo", () => {
    const seen = new Set<string>();
    for (const control of SECURITY_CONTROLS) {
      expect(control.id).toMatch(/^SEC-\d{2}$/);
      expect(seen.has(control.id)).toBe(false);
      seen.add(control.id);

      const fullPath = resolve(REPO_ROOT, control.sourcePath);
      expect(existsSync(fullPath)).toBe(true);
    }
  });

  test("planned certifications are never misrepresented as active", () => {
    const soc2 = COMPLIANCE_ITEMS.find((i) => i.id === "soc2");
    const iso = COMPLIANCE_ITEMS.find((i) => i.id === "iso27001");
    expect(soc2?.status).toBe("planned");
    expect(iso?.status).toBe("planned");
  });

  test("all public documents have hrefs and all gated documents omit public hrefs", () => {
    for (const doc of TRUST_DOCUMENTS) {
      if (doc.access === "public") {
        expect(typeof doc.href).toBe("string");
        expect((doc.href ?? "").length).toBeGreaterThan(0);
      } else {
        expect(doc.href).toBeUndefined();
      }
    }
  });

  test("outbound network table documents telemetry opt-out and update disable", () => {
    const switches = OUTBOUND_CONNECTIONS.map((c) => c.offSwitch).join("\n");
    expect(switches).toContain("DO_NOT_TRACK=1");
    expect(switches).toContain("adi-mono update disable");
    expect(switches).toContain("adi-mono mesh disable");
  });

  test("machine-readable trust manifest serializes cleanly", () => {
    const manifest = buildTrustManifest();
    expect(manifest.schema_version).toBe("1.0");
    expect(manifest.posture_summary.customer_data_stored_on_adi_servers_bytes).toBe(0);
    expect(manifest.controls.length).toBe(SECURITY_CONTROLS.length);
    expect(manifest.vulnerability_disclosure.contactEmail).toBe(VDP_POLICY.contactEmail);
  });
});

describe("RFC 9116 security.txt", () => {
  test("both /.well-known/security.txt and /security.txt exist, match, and follow RFC 9116", () => {
    const wellKnown = readFileSync(resolve(APP_ROOT, "public/.well-known/security.txt"), "utf8");
    const rootCopy = readFileSync(resolve(APP_ROOT, "public/security.txt"), "utf8");
    expect(wellKnown).toBe(rootCopy);
    expect(wellKnown).toContain("Contact: mailto:security@withadi.dev");
    expect(wellKnown).toContain("Canonical: https://trust.withadi.dev/.well-known/security.txt");
    expect(wellKnown).toContain("Policy: https://trust.withadi.dev/#vdp");

    const expiresMatch = wellKnown.match(/^Expires:\s*(.+)$/m);
    expect(expiresMatch).not.toBeNull();
    const expiresDate = new Date(expiresMatch![1].trim());
    expect(Number.isNaN(expiresDate.getTime())).toBe(false);
    expect(expiresDate.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("POST /api/access-request handler", () => {
  test("rejects invalid payloads cleanly", () => {
    expect(validateAccessRequest(null).ok).toBe(false);
    expect(
      validateAccessRequest({
        name: "A",
        email: "bad-email",
        company: "Acme",
        documents: ["sig-caiq"],
        ndaAccepted: true,
      }).ok,
    ).toBe(false);
    expect(
      validateAccessRequest({
        name: "Alex Rivera",
        email: "alex@acme.com",
        company: "Acme Corp",
        documents: ["not-a-real-doc"],
        ndaAccepted: true,
      }).ok,
    ).toBe(false);
    expect(
      validateAccessRequest({
        name: "Alex Rivera",
        email: "alex@acme.com",
        company: "Acme Corp",
        documents: ["sig-caiq"],
        ndaAccepted: false,
      }).ok,
    ).toBe(false);
  });

  test("forwards valid requests to webhook with X-ADI-Hook-Secret header", async () => {
    let capturedUrl = "";
    let capturedSecret = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = new Headers(init?.headers);
      capturedSecret = headers.get("x-adi-hook-secret") || "";
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response("ok", { status: 202 });
    }) as typeof fetch;

    const req = new Request("https://trust.withadi.dev/api/access-request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Alex Rivera",
        email: "alex@acme.com",
        company: "Acme Corp",
        role: "CISO",
        documents: ["sig-caiq", "dpa-enterprise"],
        ndaAccepted: true,
      }),
    });

    const res = await handleAccessRequest(
      req,
      {
        TRUST_REQUEST_WEBHOOK_URL: "https://eu.webhooks.withadi.dev/h/test-endpoint",
        TRUST_REQUEST_WEBHOOK_SECRET: "hook-secret-123",
      },
      mockFetch,
    );

    expect(res.status).toBe(202);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.delivery).toBe("webhook");
    expect(String(json.referenceId)).toMatch(/^TR-\d{8}-[0-9A-F]{6}$/);
    expect(capturedUrl).toBe("https://eu.webhooks.withadi.dev/h/test-endpoint");
    expect(capturedSecret).toBe("hook-secret-123");
    expect(capturedBody.event).toBe("trust_center.access_request");
  });

  test("swallows honeypot submissions without calling webhook", async () => {
    let called = false;
    const mockFetch: typeof fetch = (async () => {
      called = true;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const req = new Request("https://trust.withadi.dev/api/access-request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Bot",
        email: "bot@spam.example",
        company: "Spam",
        website: "https://spam.example",
        documents: ["sig-caiq"],
        ndaAccepted: true,
      }),
    });

    const res = await handleAccessRequest(
      req,
      { TRUST_REQUEST_WEBHOOK_URL: "https://eu.webhooks.withadi.dev/h/test" },
      mockFetch,
    );
    expect(res.status).toBe(202);
    expect(called).toBe(false);
  });

  test("returns graceful fallback when no webhook secret is configured", async () => {
    const req = new Request("https://trust.withadi.dev/api/access-request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Alex Rivera",
        email: "alex@acme.com",
        company: "Acme Corp",
        documents: ["sig-caiq"],
        ndaAccepted: true,
      }),
    });
    const res = await handleAccessRequest(req, {});
    expect(res.status).toBe(202);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.delivery).toBe("fallback");
  });
});

describe("GET /api/status handler", () => {
  test("probes all endpoints and parses release manifest checksums", async () => {
    const fakeSha = "a".repeat(64);
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("manifest.json")) {
        return new Response(
          JSON.stringify({
            version: "1.67.0",
            pub_date: "2026-12-22T00:00:00Z",
            artifacts: {
              macos: { url: "https://example.com/ADI.dmg", sha256: fakeSha, size: 42000000 },
              "linux-x86_64": {
                url: "https://example.com/adi-linux.tar.gz",
                sha256: "b".repeat(64),
                size: 18000000,
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const res = await handleStatusRequest({}, mockFetch);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      services: Array<{ id: string; ok: boolean; status: number }>;
      release: { version: string; artifacts: Record<string, { sha256: string }> };
    };
    expect(body.services.length).toBe(5);
    expect(body.services.every((s) => s.ok && s.status === 200)).toBe(true);
    expect(body.release.version).toBe("1.67.0");
    expect(body.release.artifacts.macos.sha256).toBe(fakeSha);
  });
});
