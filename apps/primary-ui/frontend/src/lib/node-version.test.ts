/// <reference types="node" />
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { APP_API_BASE } from "./app-api";
import {
  fetchNodeVersion,
  getCachedNodeVersion,
  isCachedNodeAtLeast,
  nodeSupportsMinVersion,
  parseAdiVersion,
  resetNodeVersionCache,
  versionAtLeast,
} from "./node-version";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetNodeVersionCache();
});

test("parseAdiVersion parses SemVer, CalVer, v-prefixed, and partial versions", () => {
  assert.deepEqual(parseAdiVersion("1.59.0"), [1, 59, 0]);
  assert.deepEqual(parseAdiVersion("v1.59.2"), [1, 59, 2]);
  assert.deepEqual(parseAdiVersion("1.59"), [1, 59, 0]);
  assert.deepEqual(parseAdiVersion("2026.39.0"), [2026, 39, 0]);
  assert.deepEqual(parseAdiVersion("1.59.0-rc.1"), [1, 59, 0]);
  assert.equal(parseAdiVersion(""), null);
  assert.equal(parseAdiVersion("abc"), null);
  assert.equal(parseAdiVersion(null), null);
});

test("versionAtLeast gates regular SemVer, Enterprise CalVer, and allows dev 0.1.0", () => {
  const minBoth = { regular: "1.59.0", enterprise: "2026.41.0" };

  assert.equal(versionAtLeast("1.59.0", minBoth), true);
  assert.equal(versionAtLeast("1.60.0", minBoth), true);
  assert.equal(versionAtLeast("2.0.0", minBoth), true);
  assert.equal(versionAtLeast("v1.59.1", minBoth), true);

  assert.equal(versionAtLeast("1.58.0", minBoth), false);
  assert.equal(versionAtLeast("1.58.9", minBoth), false);
  assert.equal(versionAtLeast("1.0.0", minBoth), false);

  // Enterprise CalVer builds: 2026.39.0 / 2026.40.0 are blocked, 2026.41.0+ are allowed.
  assert.equal(versionAtLeast("2026.39.0", minBoth), false);
  assert.equal(versionAtLeast("2026.40.0", minBoth), false);
  assert.equal(versionAtLeast("2026.41.0", minBoth), true);
  assert.equal(versionAtLeast("2026.50.1", minBoth), true);

  // Plain regular SemVer string rejects Enterprise CalVer builds.
  assert.equal(versionAtLeast("2026.41.0", "1.59.0"), false);

  // Local dev builds report 0.1.0 and remain eligible.
  assert.equal(versionAtLeast("0.1.0", minBoth), true);

  assert.equal(versionAtLeast(null, minBoth), false);
  assert.equal(versionAtLeast("unknown", minBoth), false);
});

test("nodeSupportsMinVersion probes /health once, deduplicates concurrent calls, and caches result", async () => {
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return new Response(
      JSON.stringify({ ok: true, service: "adi-app", version: "2026.39.0", uptime_secs: 100 }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  assert.equal(await nodeSupportsMinVersion(undefined, "1.59.0"), true);
  assert.equal(seenUrls.length, 0);

  const [a, b, c] = await Promise.all([
    nodeSupportsMinVersion("hetzner-adi", "1.59.0"),
    nodeSupportsMinVersion("hetzner-adi", "1.59.0"),
    fetchNodeVersion("hetzner-adi"),
  ]);

  assert.equal(a, false);
  assert.equal(b, false);
  assert.equal(c, "2026.39.0");
  assert.deepEqual(seenUrls, [`${APP_API_BASE}/node/hetzner-adi/api/health`]);
  assert.equal(getCachedNodeVersion("hetzner-adi"), "2026.39.0");
  assert.equal(isCachedNodeAtLeast("hetzner-adi", "1.59.0"), false);

  // Subsequent call uses cache without hitting /health again.
  assert.equal(await nodeSupportsMinVersion("hetzner-adi", "1.59.0"), false);
  assert.equal(seenUrls.length, 1);
});

test("nodeSupportsMinVersion returns true when /health is unreachable so callers fall back normally", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: false, error: "unreachable" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  assert.equal(await nodeSupportsMinVersion("offline-node", "1.59.0"), true);
  assert.equal(getCachedNodeVersion("offline-node"), undefined);
});
