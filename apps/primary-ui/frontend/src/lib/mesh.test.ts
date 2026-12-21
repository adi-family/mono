import assert from "node:assert/strict";
import test from "node:test";

import {
  addMeshForward,
  allowMeshPeer,
  allowMeshPort,
  denyMeshPeer,
  denyMeshPort,
  loadMesh,
  meshKey,
  meshStatusInfo,
  parsePort,
  removeMeshForward,
  shortPeerId,
  startMesh,
  stopMesh,
  type MeshState,
} from "./mesh";

const sampleState: MeshState = {
  id: "0123456789abcdef0123456789abcdef",
  ticket: "adimesh:sample-ticket",
  running: true,
  enabled: true,
  allow: [3000, 8080],
  authorized_peers: ["abcdef0123456789abcdef0123456789"],
  forwards: [{ name: "web", listen: 5000, peer: "abcdef0123456789abcdef0123456789", port: 3000 }],
};

test("meshKey is a stable local query key", () => {
  assert.deepEqual(meshKey, ["settings-mesh"]);
});

test("parsePort accepts 1..=65535 and rejects invalid inputs", () => {
  assert.equal(parsePort("1"), 1);
  assert.equal(parsePort(" 3000 "), 3000);
  assert.equal(parsePort("65535"), 65535);

  for (const invalid of ["", "   ", "0", "-1", "65536", "3000.5", "3000abc", "abc"]) {
    assert.equal(parsePort(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }
});

test("shortPeerId matches Rust mesh page formatting", () => {
  assert.equal(shortPeerId("adimesh:eyJmb28iOiJiYXIifQ"), "ticket");
  assert.equal(shortPeerId("short-id"), "short-id");
  assert.equal(shortPeerId("1234567890123456"), "1234567890123456");
  assert.equal(shortPeerId("abcdefghijklmnopqrstuvwxyz123456"), "abcdefgh…3456");
});

test("meshStatusInfo distinguishes online, off, down, and unknown", () => {
  assert.deepEqual(meshStatusInfo(undefined), { state: "unknown", label: "Loading…" });
  assert.deepEqual(meshStatusInfo({ ...sampleState, running: true, enabled: true }), {
    state: "online",
    label: "Daemon up",
  });
  assert.deepEqual(meshStatusInfo({ ...sampleState, running: false, enabled: false }), {
    state: "off",
    label: "Mesh is off",
  });
  assert.deepEqual(meshStatusInfo({ ...sampleState, running: false, enabled: true }), {
    state: "down",
    label: "Daemon down",
  });
});

test("mesh API functions send exact local routes and DTO payloads", async () => {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify(sampleState), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    assert.deepEqual(await loadMesh(), sampleState);
    await startMesh();
    await stopMesh();
    await allowMeshPort(3000);
    await denyMeshPort(3000);
    await allowMeshPeer("  peer-abc  ");
    await denyMeshPeer("  peer-abc  ");
    await addMeshForward({ listen: 5000, peer: " peer-abc ", port: 3000, name: "  web  " });
    await addMeshForward({ listen: 5001, peer: "peer-abc", port: 3001, name: "   " });
    await removeMeshForward(5000);

    assert.deepEqual(calls, [
      { url: "/api/app/mesh", method: "GET", body: undefined },
      { url: "/api/app/mesh/start", method: "POST", body: {} },
      { url: "/api/app/mesh/stop", method: "POST", body: {} },
      { url: "/api/app/mesh/allow", method: "POST", body: { port: 3000 } },
      { url: "/api/app/mesh/deny", method: "POST", body: { port: 3000 } },
      { url: "/api/app/mesh/peers/allow", method: "POST", body: { peer: "peer-abc" } },
      { url: "/api/app/mesh/peers/deny", method: "POST", body: { peer: "peer-abc" } },
      {
        url: "/api/app/mesh/forwards/add",
        method: "POST",
        body: { listen: 5000, peer: "peer-abc", port: 3000, name: "web" },
      },
      {
        url: "/api/app/mesh/forwards/add",
        method: "POST",
        body: { listen: 5001, peer: "peer-abc", port: 3001, name: null },
      },
      { url: "/api/app/mesh/forwards/remove", method: "POST", body: { listen: 5000 } },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
