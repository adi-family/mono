import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentDto } from "./agents";
import type { AgentRunInfo, AgentRunsGroup, AllAgentRuns } from "./analytics";
import {
  FIT_MARGIN,
  LABEL_SCALE,
  MAX_SCALE,
  MIN_SCALE,
  VIEWPORT_HOME,
  buildLiveGraph,
  hitTestNode,
  liveGraphSummary,
  viewportFit,
  viewportFitReadable,
  viewportScreen,
  viewportWorld,
  viewportZoomed,
  type LiveGraph,
  type LiveGraphNode,
} from "./live-graph";

function makeAgent(name: string, project: string | null = null): AgentDto {
  return {
    name,
    backend: "claude",
    executor: "process",
    project,
    created_at: 0,
    updated_at: 0,
  };
}

function makeRun(
  run_id: string,
  launched_by: string,
  overrides: Partial<AgentRunInfo> = {},
): AgentRunInfo {
  return {
    run_id,
    started_at: 1,
    last_activity: 1,
    message: `do ${run_id}`,
    title: null,
    running: false,
    launched_by,
    ...overrides,
  };
}

function makeGroup(name: string, runs: AgentRunInfo[]): AgentRunsGroup {
  return { name, interactive: false, answerable: true, runs };
}

function findNode(graph: LiveGraph, id: string): LiveGraphNode {
  const n = graph.nodes.find((node) => node.id === id);
  assert.ok(n, `expected node ${id} in [${graph.nodes.map((x) => x.id).join(", ")}]`);
  return n;
}

function hasEdge(graph: LiveGraph, fromId: string, toId: string): boolean {
  const from = graph.nodes.findIndex((n) => n.id === fromId);
  const to = graph.nodes.findIndex((n) => n.id === toId);
  if (from < 0 || to < 0) return false;
  return graph.edges.some((e) => e.from === from && e.to === to);
}

test("buildLiveGraph builds left-to-right causality chain with one card per conversation", () => {
  const agents = [makeAgent("one"), makeAgent("two"), makeAgent("three")];
  const all: AllAgentRuns = {
    total: 3,
    agents: [
      makeGroup("one", [makeRun("r1", "human")]),
      makeGroup("two", [makeRun("r2", "agent:one")]),
      makeGroup("three", [makeRun("r3", "agent:two")]),
    ],
  };

  const g = buildLiveGraph(agents, all);
  assert.equal(findNode(g, "origin:human").layer, 0);
  assert.equal(findNode(g, "chat:one/r1").layer, 1);
  assert.equal(findNode(g, "chat:two/r2").layer, 2);
  assert.equal(findNode(g, "chat:three/r3").layer, 3);
  assert.equal(findNode(g, "chat:two/r2").agent, "two");
  assert.equal(findNode(g, "chat:two/r2").meta, "Chat of two · global · started by one · finished");
  assert.equal(hasEdge(g, "origin:human", "chat:one/r1"), true);
  assert.equal(hasEdge(g, "chat:one/r1", "chat:two/r2"), true);
  assert.equal(hasEdge(g, "chat:two/r2", "chat:three/r3"), true);
  assert.equal(liveGraphSummary(g), "3 agents · 3 conversations");
});

test("named human launch folds into You pill and names user in metadata", () => {
  const agents = [makeAgent("one", "acme")];
  const all: AllAgentRuns = {
    total: 1,
    agents: [makeGroup("one", [makeRun("r1", "human:igor")])],
  };

  const g = buildLiveGraph(agents, all);
  assert.equal(
    g.nodes.some((n) => n.id === "origin:human:igor"),
    false,
  );
  assert.ok(findNode(g, "origin:human"));
  assert.equal(
    findNode(g, "chat:one/r1").meta,
    "Chat of one · project acme · started by igor · finished",
  );
});

test("children stay together in unbroken column runs and parent sits at their vertical midpoint", () => {
  const agents = [makeAgent("hub"), makeAgent("mid"), makeAgent("kid")];
  const at = (id: string, lb: string, t: number) =>
    makeRun(id, lb, { started_at: t, last_activity: t });

  const all: AllAgentRuns = {
    total: 6,
    agents: [
      makeGroup("hub", [at("h", "human", 10)]),
      makeGroup("mid", [at("m", "human", 15)]),
      makeGroup("kid", [
        at("k1", "agent:hub", 20),
        at("j1", "agent:mid", 25),
        at("k2", "agent:hub", 30),
        at("j2", "agent:mid", 35),
      ]),
    ],
  };

  const g = buildLiveGraph(agents, all);
  const k1 = findNode(g, "chat:kid/k1");
  const column = g.nodes
    .filter((n) => Math.abs(n.x - k1.x) < 1)
    .sort((a, b) => a.y - b.y)
    .map((n) => n.id);

  assert.deepEqual(column, ["chat:kid/j2", "chat:kid/j1", "chat:kid/k2", "chat:kid/k1"]);

  const midY = (a: string, b: string) => (findNode(g, a).y + findNode(g, b).y) / 2;
  assert.ok(Math.abs(findNode(g, "chat:mid/m").y - midY("chat:kid/j2", "chat:kid/j1")) < 1e-9);
  assert.ok(Math.abs(findNode(g, "chat:hub/h").y - midY("chat:kid/k2", "chat:kid/k1")) < 1e-9);
});

test("agent with no open conversation at child start gets an agent origin pill instead of a later chat", () => {
  const agents = [makeAgent("launcher"), makeAgent("worker")];
  const all: AllAgentRuns = {
    total: 2,
    agents: [
      makeGroup("launcher", [makeRun("later", "human", { started_at: 100, last_activity: 100 })]),
      makeGroup("worker", [
        makeRun("early", "agent:launcher", { started_at: 50, last_activity: 50 }),
      ]),
    ],
  };

  const g = buildLiveGraph(agents, all);
  assert.equal(hasEdge(g, "chat:launcher/later", "chat:worker/early"), false);
  assert.equal(hasEdge(g, "origin:human", "origin:agent:launcher"), true);
  assert.equal(hasEdge(g, "origin:agent:launcher", "chat:worker/early"), true);
});

test("focusing a node keeps its subtree plus immediate ancestor and computes breadcrumbs", () => {
  const agents = [makeAgent("one"), makeAgent("two"), makeAgent("three")];
  const all: AllAgentRuns = {
    total: 4,
    agents: [
      makeGroup("one", [
        makeRun("r1", "human", { started_at: 10, last_activity: 10 }),
        makeRun("sibling", "human", { started_at: 25, last_activity: 25 }),
      ]),
      makeGroup("two", [makeRun("r2", "agent:one", { started_at: 20, last_activity: 20 })]),
      makeGroup("three", [makeRun("r3", "agent:two", { started_at: 30, last_activity: 30 })]),
    ],
  };

  const g = buildLiveGraph(agents, all, "chat:two/r2");
  assert.equal(
    g.nodes.some((n) => n.id === "chat:one/sibling"),
    false,
  );
  assert.equal(findNode(g, "chat:two/r2").role, "focus");
  assert.equal(findNode(g, "chat:one/r1").role, "ancestor");
  assert.equal(findNode(g, "chat:three/r3").role, "plain");
  assert.equal(g.under, 1);
  assert.deepEqual(
    g.breadcrumbs.map((b) => b.id),
    ["origin:human", "chat:one/r1", "chat:two/r2"],
  );
  assert.equal(liveGraphSummary(g), "do r2 · 1 conversation under it");

  // Hit-testing finds centered node
  const focusNode = findNode(g, "chat:two/r2");
  assert.equal(hitTestNode(g, focusNode.x, focusNode.y), g.focus);
});

test("viewport zoom keeps cursor anchor fixed, clamps scale, and fits cleanly", () => {
  const w = 1200;
  const h = 800;
  const start = { scale: 0.7, panX: -140, panY: 96 };

  for (const [x, y] of [
    [0, 0],
    [640, 410],
    [1200, 800],
  ]) {
    for (const factor of [0.5, 0.9, 1.0, 1.4, 3.0]) {
      const before = viewportWorld(start, w, h, x, y);
      const after = viewportWorld(viewportZoomed(start, w, h, x, y, factor), w, h, x, y);
      assert.ok(Math.abs(before[0] - after[0]) < 1e-9);
      assert.ok(Math.abs(before[1] - after[1]) < 1e-9);
    }
  }

  let v = VIEWPORT_HOME;
  for (let i = 0; i < 200; i += 1) v = viewportZoomed(v, 800, 600, 400, 300, 0.5);
  assert.ok(Math.abs(v.scale - MIN_SCALE) < 1e-9);
  for (let i = 0; i < 200; i += 1) v = viewportZoomed(v, 800, 600, 400, 300, 2.0);
  assert.ok(Math.abs(v.scale - MAX_SCALE) < 1e-9);

  const [sx, sy] = viewportScreen({ scale: 2.5, panX: 33, panY: -71 }, 1024, 768, -18, 42);
  const [wx, wy] = viewportWorld({ scale: 2.5, panX: 33, panY: -71 }, 1024, 768, sx, sy);
  assert.ok(Math.abs(wx + 18) < 1e-9 && Math.abs(wy - 42) < 1e-9);

  // Never magnifies past 1.0
  assert.equal(viewportFit([-100, -20, 100, 20], 1600, 900).scale, 1);

  // Fit readable clamps at LABEL_SCALE aligned to left margin
  const big: [number, number, number, number] = [-2000, -1300, 2000, 1300];
  const readable = viewportFitReadable(big, 1160, 690, LABEL_SCALE);
  assert.ok(Math.abs(readable.scale - LABEL_SCALE) < 1e-9);
  const [left] = viewportScreen(readable, 1160, 690, big[0], 0);
  assert.ok(Math.abs(left - 1160 * FIT_MARGIN) < 1e-6);
});
