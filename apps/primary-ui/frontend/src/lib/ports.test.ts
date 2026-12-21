import assert from "node:assert/strict";
import test from "node:test";

import {
  annotateUsedPorts,
  filterLeases,
  filterUsedPorts,
  formatMemoryBytes,
  isAdiManagedPort,
  loadPorts,
  loadUsedPorts,
  portsKey,
  releasePort,
  reservePort,
  usedPortsKey,
  type PortLease,
  type UsedPort,
} from "./ports";

const leases: PortLease[] = [
  { service: "web", key: "http", port: 8100 },
  { service: "api", key: "grpc", port: 8050 },
];

const used: UsedPort[] = [
  { port: 8100, process: "bun", pid: 1234 },
  { port: 8000, process: "adi-app", pid: 42 },
  { port: 5432, process: "postgres", pid: 999 },
];

test("query keys isolate paired machines", () => {
  assert.deepEqual(portsKey(), ["settings-ports", ""]);
  assert.deepEqual(portsKey("studio"), ["settings-ports", "studio"]);
  assert.deepEqual(usedPortsKey(), ["settings-ports-used", ""]);
  assert.deepEqual(usedPortsKey("studio"), ["settings-ports-used", "studio"]);
});

test("isAdiManagedPort matches leases or adi* processes", () => {
  assert.equal(isAdiManagedPort({ port: 8100, process: "bun", pid: 1 }, leases[0]!), true);
  assert.equal(isAdiManagedPort({ port: 8000, process: "adi-hive", pid: 2 }, null), true);
  assert.equal(isAdiManagedPort({ port: 5432, process: "postgres", pid: 3 }, null), false);
  assert.equal(isAdiManagedPort({ port: 9000, process: null, pid: null }, null), false);
});

test("annotateUsedPorts joins leases, sorts by port, and filters cleanly", () => {
  const annotated = annotateUsedPorts(used, leases);
  assert.deepEqual(
    annotated.map((r) => [r.port, r.isAdiManaged, r.lease?.service ?? null]),
    [
      [5432, false, null],
      [8000, true, null],
      [8100, true, "web"],
    ],
  );

  assert.deepEqual(
    filterUsedPorts(annotated, { managedOnly: true }).map((r) => r.port),
    [8000, 8100],
  );
  assert.deepEqual(
    filterUsedPorts(annotated, { query: "web/http" }).map((r) => r.port),
    [8100],
  );
  assert.deepEqual(
    filterUsedPorts(annotated, { query: "999" }).map((r) => r.port),
    [5432],
  );
  assert.deepEqual(filterUsedPorts(annotated, { managedOnly: true, query: "postgres" }), []);
});

test("filterLeases sorts ascending by port and matches service, key, and port", () => {
  assert.deepEqual(
    filterLeases(leases, "").map((l) => l.port),
    [8050, 8100],
  );
  assert.deepEqual(
    filterLeases(leases, "grpc").map((l) => l.service),
    ["api"],
  );
  assert.deepEqual(
    filterLeases(leases, "8100").map((l) => l.service),
    ["web"],
  );
});

test("formatMemoryBytes formats byte ranges", () => {
  assert.equal(formatMemoryBytes(512), "512 B");
  assert.equal(formatMemoryBytes(2048), "2.0 KB");
  assert.equal(formatMemoryBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatMemoryBytes(2 * 1024 * 1024 * 1024), "2.00 GB");
});

test("ports API helpers hit exact routes and trim inputs", async () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const payload = url.endsWith("/used")
      ? { ports: used }
      : url.endsWith("/reserve")
        ? { service: "web", key: "http", port: 8100 }
        : url.endsWith("/release")
          ? { service: "web", key: "http", freed: 8100 }
          : { range: { start: 8000, end: 8999 }, reserved: [], leases };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await loadPorts()();
    await loadUsedPorts("studio")();
    await reservePort({ service: " web ", key: " http " });
    await releasePort({ service: " web ", key: " http " }, "studio");

    assert.deepEqual(calls, [
      { url: "/api/app/ports", method: "GET", body: undefined },
      { url: "/api/app/node/studio/api/ports/used", method: "GET", body: undefined },
      { url: "/api/app/ports/reserve", method: "POST", body: { service: "web", key: "http" } },
      {
        url: "/api/app/node/studio/api/ports/release",
        method: "POST",
        body: { service: "web", key: "http" },
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
