import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  buildTrustManifest,
  COMPLIANCE_ITEMS,
  LIVE_ENDPOINTS,
  OUTBOUND_CONNECTIONS,
  SECURITY_CONTROLS,
  TRUST_DOCUMENTS,
  VDP_POLICY,
} from "../src/data/trust";
import { handleAccessRequest, validateAccessRequest } from "../functions/api/access-request";
import { handleStatusRequest, onRequestGet, type StatusPayload } from "../functions/api/status";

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
  const STATUS_URL = "https://trust.withadi.dev/api/status";

  /**
   * Answers every probe and counts it. The count is also the version in the release manifest, so a
   * second round of probes cannot pass for the first one's answer.
   */
  function countingServices() {
    const services = {
      probes: 0,
      fetch: (async () => {
        services.probes += 1;
        return Response.json({ version: `1.0.${services.probes}` });
      }) as unknown as typeof fetch,
    };
    return services;
  }

  /**
   * What the handler relies on in Cloudflare's `caches.default`: an entry lives for the `s-maxage`
   * it was stored with, here on a clock that the test moves. A hit has the browser lifetime that the
   * withadi.dev zone puts on cached files (crates/adi-mesh-client/DEPLOY.md), not the stored one.
   */
  class FakeEdgeCache {
    seconds = 0;
    private readonly entries = new Map<string, { body: string; expires: number }>();

    async match(key: string): Promise<Response | undefined> {
      const entry = this.entries.get(new URL(key).href);
      if (!entry || this.seconds >= entry.expires) return undefined;
      return new Response(entry.body, { headers: { "cache-control": "max-age=14400" } });
    }

    async put(key: string, response: Response): Promise<void> {
      const lifetime = /s-maxage=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1];
      this.entries.set(new URL(key).href, {
        body: await response.text(),
        expires: this.seconds + Number(lifetime ?? 0),
      });
    }
  }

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

    const res = await handleStatusRequest(new Request(STATUS_URL), {}, mockFetch);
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

  test("answers from the edge cache for a minute, then probes again", async () => {
    const services = countingServices();
    const cache = new FakeEdgeCache();
    const visit = () => handleStatusRequest(new Request(STATUS_URL), {}, services.fetch, cache);

    const first = await visit();
    const body = await first.text();
    expect(services.probes).toBe(LIVE_ENDPOINTS.length);

    cache.seconds = 59;
    const second = await visit();
    expect(services.probes).toBe(LIVE_ENDPOINTS.length);
    expect(await second.text()).toBe(body);
    expect(second.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");
    expect(Object.fromEntries(second.headers)).toEqual(Object.fromEntries(first.headers));

    cache.seconds = 60;
    const third = await visit();
    expect(services.probes).toBe(2 * LIVE_ENDPOINTS.length);
    expect(await third.text()).not.toBe(body);
  });

  test("other spellings of the URL do not buy more probes", async () => {
    const services = countingServices();
    const cache = new FakeEdgeCache();
    const bodies = new Set<string>();
    for (const url of [
      STATUS_URL,
      `${STATUS_URL}?t=1`,
      `${STATUS_URL}?t=2`,
      `${STATUS_URL}/`,
      `${STATUS_URL}/?t=3`,
      "http://trust.withadi.dev/api/status",
      "https://trust.withadi.dev:8443/api/status",
      "https://trust.withadi.dev:1001/api/status",
    ]) {
      const res = await handleStatusRequest(new Request(url), {}, services.fetch, cache);
      bodies.add(await res.text());
    }
    expect(services.probes).toBe(LIVE_ENDPOINTS.length);
    expect(bodies.size).toBe(1);
  });

  test("a preview deployment does not get the production site's answer", async () => {
    const services = countingServices();
    const cache = new FakeEdgeCache();
    const visit = async (host: string) => {
      const request = new Request(`https://${host}/api/status`);
      return (await handleStatusRequest(request, {}, services.fetch, cache)).text();
    };
    const production = await visit("trust.withadi.dev");
    expect(await visit("some-branch.adi-trust.pages.dev")).not.toBe(production);
    expect(services.probes).toBe(2 * LIVE_ENDPOINTS.length);
  });

  test("an outage is probed once a minute as well, not by every visit", async () => {
    let probes = 0;
    const unreachable = (async () => {
      probes += 1;
      throw new TypeError("connection refused");
    }) as unknown as typeof fetch;
    const cache = new FakeEdgeCache();
    const visit = async () => {
      const res = await handleStatusRequest(new Request(STATUS_URL), {}, unreachable, cache);
      return (await res.json()) as StatusPayload;
    };

    const first = await visit();
    expect(first.services.map((s) => s.ok)).toEqual(LIVE_ENDPOINTS.map(() => false));
    expect(await visit()).toEqual(first);
    expect(probes).toBe(LIVE_ENDPOINTS.length);
  });

  test("a cache that throws costs probes, not the answer", async () => {
    const services = countingServices();
    const unavailable = async (): Promise<never> => {
      throw new Error("no cache in this preview");
    };
    const cache = { match: unavailable, put: unavailable };
    for (const round of [1, 2]) {
      const res = await handleStatusRequest(new Request(STATUS_URL), {}, services.fetch, cache);
      expect(res.status).toBe(200);
      const body = (await res.json()) as StatusPayload;
      expect(body.services.every((s) => s.ok)).toBe(true);
      expect(services.probes).toBe(round * LIVE_ENDPOINTS.length);
    }
  });

  describe("as Cloudflare runs it", () => {
    const runtime = globalThis as { fetch: typeof fetch; caches?: unknown };
    const real = { fetch: runtime.fetch, caches: runtime.caches };
    let services = countingServices();
    let keptRunning: Promise<unknown>[] = [];

    beforeEach(() => {
      services = countingServices();
      keptRunning = [];
      Object.assign(runtime, { fetch: services.fetch, caches: { default: new FakeEdgeCache() } });
    });
    afterEach(() => {
      Object.assign(runtime, real);
    });

    const visit = async () => {
      const context = {
        request: new Request(STATUS_URL),
        env: {},
        waitUntil: (work: Promise<unknown>) => keptRunning.push(work),
      };
      const res = await onRequestGet(context as unknown as Parameters<typeof onRequestGet>[0]);
      return res.text();
    };

    test("visitors share the answer in caches.default", async () => {
      const first = await visit();
      expect(services.probes).toBe(LIVE_ENDPOINTS.length);
      expect(await visit()).toBe(first);
      expect(services.probes).toBe(LIVE_ENDPOINTS.length);
    });

    test("a visitor who hangs up leaves the answer for the next one", async () => {
      void visit();
      // Once the client has gone, Cloudflare runs only the work that was given to `waitUntil`.
      await Promise.all(keptRunning);
      await visit();
      expect(services.probes).toBe(LIVE_ENDPOINTS.length);
    });
  });
});
