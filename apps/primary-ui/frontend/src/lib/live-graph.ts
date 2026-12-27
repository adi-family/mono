import { formatAdiRefsAsText } from "./adi-refs";
import type { AgentDto } from "./agents";
import type { AgentRunInfo, AgentRunsGroup, AllAgentRuns } from "./analytics";

/*
 * Live Graph causality model & viewport transform.
 *
 * Faithful TypeScript port of `crates/adi-webapp/src/pages/live_graph/model.rs` and `view.rs`:
 * - Left-to-right is causation (not time): who launched which conversation.
 * - `launched_by: agent:<name>` resolves to the latest conversation of `<name>` that had already
 *   started (`started_at <= child.started_at`), or falls back to an `origin:agent:<name>` pill
 *   when none was open yet (avoiding forward-in-time attribution).
 * - Each subtree owns a contiguous band of rows; childless leaves wrap into balanced columns of
 *   at most `MAX_ROWS` rows.
 * - Clicking a card roots the graph at that node plus its immediate ancestor (and builds a
 *   parent breadcrumb chain so the user can step back up).
 */

const LAUNCHED_BY_HUMAN = "human";
const AUTOMATION = "automation";
const AGENT_PREFIX = "agent:";

export const CHATS_PER_AGENT = 6;
export const CHATS_DRAWN = 80;
export const LAUNCHERS_DRAWN = 40;
export const MAX_ROWS = 12;
export const SIBLING_GAP = 0.5;

export const CHAT_W = 250;
export const CHAT_H = 46;
export const ORIGIN_W = 150;
export const ORIGIN_H = 34;

export const COL_GAP = 70;
export const ROW_PITCH = 60;

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 4.0;
export const FIT_MARGIN = 0.06;
export const LABEL_SCALE = 0.34;
export const ARROW_SCALE = 0.2;

export type LiveGraphKind = "origin" | "chat";
export type LiveGraphMark = "none" | "running" | "waiting" | "failed";
export type LiveGraphRole = "plain" | "focus" | "ancestor";

export type LiveGraphChatRef = {
  agent: string;
  runId: string;
  interactive: boolean;
  answerable: boolean;
};

export type LiveGraphNode = {
  id: string;
  label: string;
  agent: string;
  meta: string;
  kind: LiveGraphKind;
  mark: LiveGraphMark;
  chat: LiveGraphChatRef | null;
  role: LiveGraphRole;
  layer: number;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type LiveGraphEdge = {
  from: number;
  to: number;
};

export type LiveGraphBreadcrumb = {
  id: string;
  label: string;
  kind: LiveGraphKind;
};

export type LiveGraphExtent = [number, number, number, number];

export type LiveGraph = {
  nodes: LiveGraphNode[];
  edges: LiveGraphEdge[];
  shownChats: number;
  totalChats: number;
  sampled: boolean;
  agents: number;
  focus: number | null;
  under: number;
  extent: LiveGraphExtent;
  breadcrumbs: LiveGraphBreadcrumb[];
};

export type Viewport = {
  scale: number;
  panX: number;
  panY: number;
};

export const VIEWPORT_HOME: Viewport = { scale: 1, panX: 0, panY: 0 };

function launchedByIsHuman(value: string): boolean {
  return value === LAUNCHED_BY_HUMAN || value.startsWith(`${LAUNCHED_BY_HUMAN}:`);
}

function launchedByUser(value: string): string | null {
  if (!value.startsWith(`${LAUNCHED_BY_HUMAN}:`)) return null;
  const user = value.slice(LAUNCHED_BY_HUMAN.length + 1).trim();
  return user.length > 0 ? user : null;
}

function nodeWidth(kind: LiveGraphKind): number {
  return kind === "origin" ? ORIGIN_W : CHAT_W;
}

function nodeHeight(kind: LiveGraphKind): number {
  return kind === "origin" ? ORIGIN_H : CHAT_H;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function liveGraphSummary(graph: LiveGraph): string {
  if (graph.focus !== null) {
    const root = graph.nodes[graph.focus];
    if (root) {
      if (graph.under === 0) {
        return `${root.label} · started nothing`;
      }
      const under = plural(graph.under, "conversation", "conversations");
      const how = graph.sampled ? "drawn under it" : "under it";
      return `${root.label} · ${under} ${how}`;
    }
  }
  const agents = plural(graph.agents, "agent", "agents");
  const chats = plural(graph.totalChats, "conversation", "conversations");
  if (graph.totalChats === 0) return chats;
  if (graph.shownChats < graph.totalChats) {
    return `${agents} · ${graph.shownChats} of ${chats}`;
  }
  return `${agents} · ${chats}`;
}

export function hitTestNode(graph: LiveGraph, wx: number, wy: number): number | null {
  for (let i = graph.nodes.length - 1; i >= 0; i -= 1) {
    const n = graph.nodes[i];
    if (Math.abs(wx - n.x) <= n.w / 2 && Math.abs(wy - n.y) <= n.h / 2) {
      return i;
    }
  }
  return null;
}

function recency(run: AgentRunInfo): number {
  return Math.max(run.last_activity ?? 0, run.started_at ?? 0);
}

function markOf(run: AgentRunInfo): LiveGraphMark {
  if (run.running) return "running";
  if (run.pending_question != null) return "waiting";
  if (run.outcome?.is_error) return "failed";
  return "none";
}

function titleOf(run: AgentRunInfo): string {
  const raw = formatAdiRefsAsText(
    run.title && run.title.trim() ? run.title : (run.message ?? ""),
  ).trim();
  if (!raw) return "Untitled";
  return raw.split(/\s+/).join(" ");
}

function scopeOf(agent: AgentDto): string {
  return agent.project ? `project ${agent.project}` : "global";
}

function chatMeta(agentName: string, defined: AgentDto | undefined, run: AgentRunInfo): string {
  const whose = defined
    ? `Chat of ${agentName} · ${scopeOf(defined)}`
    : `Chat of ${agentName} · no longer defined`;
  const launchedBy = run.launched_by ?? "";
  const user = launchedByUser(launchedBy);
  let who: string;
  if (user) {
    who = `started by ${user}`;
  } else if (launchedBy === LAUNCHED_BY_HUMAN) {
    who = "started by you";
  } else if (launchedBy === AUTOMATION) {
    who = "started by automation";
  } else if (launchedBy === "") {
    who = "nobody recorded who started it";
  } else if (launchedBy.startsWith(AGENT_PREFIX)) {
    who = `started by ${launchedBy.slice(AGENT_PREFIX.length)}`;
  } else {
    who = `started by ${launchedBy}`;
  }
  const mark = markOf(run);
  const state =
    mark === "running"
      ? "running"
      : mark === "waiting"
        ? "waiting on an answer"
        : mark === "failed"
          ? "ended in an error"
          : "finished";
  return `${whose} · ${who} · ${state}`;
}

type PickedRun = {
  entry: AgentRunsGroup;
  run: AgentRunInfo;
};

function pickRuns(chats: AllAgentRuns): PickedRun[] {
  const picked: PickedRun[] = [];
  for (const entry of chats.agents ?? []) {
    const runs = [...(entry.runs ?? [])].sort((a, b) => recency(b) - recency(a));
    for (const run of runs.slice(0, CHATS_PER_AGENT)) {
      picked.push({ entry, run });
    }
  }
  picked.sort((a, b) => recency(b.run) - recency(a.run));
  if (picked.length > CHATS_DRAWN) {
    picked.length = CHATS_DRAWN;
  }

  let at = 0;
  let rescued = 0;
  while (at < picked.length) {
    const { run } = picked[at];
    at += 1;
    const launchedBy = run.launched_by ?? "";
    if (!launchedBy.startsWith(AGENT_PREFIX)) continue;
    const name = launchedBy.slice(AGENT_PREFIX.length);
    if (picked.some((p) => p.entry.name === name && p.run.started_at <= run.started_at)) {
      continue;
    }
    if (rescued >= LAUNCHERS_DRAWN) continue;
    const entry = (chats.agents ?? []).find((a) => a.name === name);
    if (!entry) continue;

    let parent: AgentRunInfo | null = null;
    for (const candidate of entry.runs ?? []) {
      if (candidate.started_at <= run.started_at) {
        if (parent === null || candidate.started_at >= parent.started_at) {
          parent = candidate;
        }
      }
    }
    if (!parent) continue;
    if (picked.some((p) => p.run.run_id === parent.run_id && p.entry.name === entry.name)) {
      continue;
    }
    rescued += 1;
    picked.push({ entry, run: parent });
  }

  return picked;
}

function startedBy(
  candidates: number[] | undefined,
  starts: Map<number, number>,
  to: number,
): number | null {
  if (!candidates || candidates.length === 0) return null;
  const child = starts.get(to) ?? 0;
  let best: number | null = null;
  let bestStart = -1;
  for (const i of candidates) {
    if (i === to) continue;
    const s = starts.get(i) ?? 0;
    if (s <= child && (best === null || s >= bestStart)) {
      best = i;
      bestStart = s;
    }
  }
  return best;
}

class GraphBuilder {
  nodes: LiveGraphNode[] = [];
  edges: LiveGraphEdge[] = [];
  private byId = new Map<string, number>();

  node(node: LiveGraphNode): number {
    const existing = this.byId.get(node.id);
    if (existing !== undefined) return existing;
    const idx = this.nodes.length;
    this.byId.set(node.id, idx);
    this.nodes.push(node);
    return idx;
  }

  origin(launchedBy: string): number {
    let id: string;
    let label: string;
    let meta: string;
    if (launchedByIsHuman(launchedBy)) {
      id = "origin:human";
      label = "You";
      meta = "Conversations a person asked for";
    } else if (launchedBy === AUTOMATION) {
      id = "origin:automation";
      label = "Automation";
      meta = "Conversations a trigger or a script started";
    } else if (launchedBy === "") {
      id = "origin:unknown";
      label = "Unrecorded";
      meta = "Conversations opened before the store recorded who asked";
    } else {
      id = `origin:${launchedBy}`;
      label = launchedBy;
      meta = `Started work here, and called itself ${launchedBy}`;
    }
    return this.node({
      id,
      label,
      agent: "",
      meta,
      kind: "origin",
      mark: "none",
      chat: null,
      role: "plain",
      layer: 0,
      x: 0,
      y: 0,
      w: nodeWidth("origin"),
      h: nodeHeight("origin"),
    });
  }

  agentOrigin(name: string): number {
    return this.node({
      id: `origin:agent:${name}`,
      label: name,
      agent: "",
      meta: `${name} started this work; which of its conversations is not recorded`,
      kind: "origin",
      mark: "none",
      chat: null,
      role: "plain",
      layer: 0,
      x: 0,
      y: 0,
      w: nodeWidth("origin"),
      h: nodeHeight("origin"),
    });
  }

  edge(from: number, to: number): void {
    if (from === to) return;
    if (this.edges.some((e) => e.from === from && e.to === to)) return;
    this.edges.push({ from, to });
  }
}

function buildTree(
  nodesCount: number,
  edges: LiveGraphEdge[],
): { kids: number[][]; roots: number[] } {
  const parent: Array<number | null> = Array(nodesCount).fill(null);
  for (const e of edges) {
    if (e.from !== e.to && parent[e.to] === null) {
      parent[e.to] = e.from;
    }
  }

  // Break cycles at lowest-numbered member, matching `tree` in model.rs.
  const state = new Uint8Array(nodesCount); // 0=unseen, 1=walking, 2=settled
  for (let i = 0; i < nodesCount; i += 1) {
    if (state[i] !== 0) continue;
    const chain: number[] = [];
    let step: number | null = i;
    while (step !== null) {
      if (state[step] === 1) {
        const fromIdx = chain.indexOf(step);
        let lowest = step;
        for (let k = Math.max(0, fromIdx); k < chain.length; k += 1) {
          if (chain[k] < lowest) lowest = chain[k];
        }
        parent[lowest] = null;
        break;
      }
      if (state[step] === 2) break;
      state[step] = 1;
      chain.push(step);
      step = parent[step];
    }
    for (const p of chain) {
      state[p] = 2;
    }
  }

  const kids: number[][] = Array.from({ length: nodesCount }, () => []);
  const roots: number[] = [];
  for (let i = 0; i < nodesCount; i += 1) {
    const p = parent[i];
    if (p !== null) {
      kids[p].push(i);
    } else {
      roots.push(i);
    }
  }
  return { kids, roots };
}

function arrange(i: number, top: number, kids: number[][], row: number[], col: number[]): number {
  const children = kids[i];
  if (children.length === 0) {
    row[i] = top;
    return 1;
  }

  const leaves: number[] = [];
  const branches: number[] = [];
  for (const k of children) {
    if (kids[k].length === 0) leaves.push(k);
    else branches.push(k);
  }

  let used = 0;
  if (leaves.length > 0) {
    const columns = Math.max(1, Math.ceil(leaves.length / MAX_ROWS));
    const per = Math.max(1, Math.ceil(leaves.length / columns));
    for (let at = 0; at < leaves.length; at += 1) {
      const k = leaves[at];
      col[k] = Math.floor(at / per);
      row[k] = top + (at % per);
    }
    used = per;
  }

  for (const k of branches) {
    if (used > 0) used += SIBLING_GAP;
    col[k] = 0;
    used += arrange(k, top + used, kids, row, col);
  }

  row[i] = top + (used - 1) / 2;
  return used;
}

function extentOf(nodes: LiveGraphNode[]): LiveGraphExtent {
  if (nodes.length === 0) return [0, 0, 0, 0];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const n of nodes) {
    x0 = Math.min(x0, n.x - n.w / 2);
    y0 = Math.min(y0, n.y - n.h / 2);
    x1 = Math.max(x1, n.x + n.w / 2);
    y1 = Math.max(y1, n.y + n.h / 2);
  }
  return [x0, y0, x1, y1];
}

function place(graph: LiveGraph): void {
  const n = graph.nodes.length;
  if (n === 0) {
    graph.extent = [0, 0, 0, 0];
    return;
  }
  const { kids, roots } = buildTree(n, graph.edges);

  const row = new Array<number>(n).fill(0);
  const col = new Array<number>(n).fill(0);
  let top = 0;
  for (const r of roots) {
    col[r] = 0;
    top += arrange(r, top, kids, row, col) + SIBLING_GAP;
  }

  const depth = new Array<number>(n).fill(0);
  const queue = [...roots];
  for (let at = 0; at < queue.length; at += 1) {
    const i = queue[at];
    for (const k of kids[i]) {
      depth[k] = depth[i] + 1;
      queue.push(k);
    }
  }

  const bands = Math.max(0, ...depth) + 1;
  const bandLeft = new Array<number>(bands).fill(0);
  const bandPitch = new Array<number>(bands).fill(0);
  let spent = 0;
  for (let band = 0; band < bands; band += 1) {
    let maxW = 0;
    let maxCols = 1;
    for (let i = 0; i < n; i += 1) {
      if (depth[i] !== band) continue;
      if (graph.nodes[i].w > maxW) maxW = graph.nodes[i].w;
      if (col[i] + 1 > maxCols) maxCols = col[i] + 1;
    }
    const pitch = maxW + COL_GAP;
    bandLeft[band] = spent;
    bandPitch[band] = pitch;
    spent += maxCols * pitch;
  }

  for (let i = 0; i < n; i += 1) {
    const node = graph.nodes[i];
    node.layer = depth[i];
    node.x = bandLeft[depth[i]] + bandPitch[depth[i]] * (col[i] + 0.5);
    node.y = row[i] * ROW_PITCH;
  }

  const raw = extentOf(graph.nodes);
  const dx = -((raw[0] + raw[2]) / 2);
  const dy = -((raw[1] + raw[3]) / 2);
  for (const node of graph.nodes) {
    node.x += dx;
    node.y += dy;
  }
  graph.extent = extentOf(graph.nodes);
}

function focusOn(graph: LiveGraph, focusId: string): void {
  const root = graph.nodes.findIndex((n) => n.id === focusId);
  if (root < 0) return;

  const n = graph.nodes.length;
  const kids: number[][] = Array.from({ length: n }, () => []);
  const parent: Array<number | null> = Array(n).fill(null);
  for (const e of graph.edges) {
    kids[e.from].push(e.to);
    if (parent[e.to] === null) parent[e.to] = e.from;
  }

  // Build parent breadcrumb trail from root up to topmost ancestor (cycle-safe).
  const trail: LiveGraphBreadcrumb[] = [];
  const seenTrail = new Set<number>();
  let cur: number | null = root;
  while (cur !== null && !seenTrail.has(cur)) {
    seenTrail.add(cur);
    const node = graph.nodes[cur];
    trail.push({ id: node.id, label: node.label, kind: node.kind });
    cur = parent[cur];
  }
  trail.reverse();

  // Descendants via BFS.
  const keep = new Array<boolean>(n).fill(false);
  keep[root] = true;
  const queue = [root];
  for (let at = 0; at < queue.length; at += 1) {
    const i = queue[at];
    for (const k of kids[i]) {
      if (!keep[k]) {
        keep[k] = true;
        queue.push(k);
      }
    }
  }

  const up = parent[root] !== null && !keep[parent[root]] ? parent[root] : null;
  if (up !== null) keep[up] = true;

  const indexMap = new Array<number>(n).fill(-1);
  const nextNodes: LiveGraphNode[] = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i]) {
      indexMap[i] = nextNodes.length;
      nextNodes.push(graph.nodes[i]);
    }
  }

  const nextEdges: LiveGraphEdge[] = [];
  for (const e of graph.edges) {
    if (keep[e.from] && keep[e.to]) {
      nextEdges.push({ from: indexMap[e.from], to: indexMap[e.to] });
    }
  }

  graph.nodes = nextNodes;
  graph.edges = nextEdges;

  const focusIdx = indexMap[root];
  graph.nodes[focusIdx].meta = `${graph.nodes[focusIdx].meta} · click again for the whole machine`;
  graph.nodes[focusIdx].role = "focus";
  if (up !== null) {
    const upIdx = indexMap[up];
    graph.nodes[upIdx].meta = `Go up · ${graph.nodes[upIdx].meta}`;
    graph.nodes[upIdx].role = "ancestor";
  }

  graph.focus = focusIdx;
  graph.under = queue.length - 1;
  graph.shownChats = graph.nodes.filter(
    (node) => node.kind === "chat" && node.role !== "ancestor",
  ).length;
  graph.breadcrumbs = trail;
}

/**
 * Build and lay out the causality graph from `/api/agents` and `/api/agents/runs/all`.
 * When `focusId` names a node in the graph, focuses on its subtree plus immediate ancestor.
 */
export function buildLiveGraph(
  agents: readonly AgentDto[],
  chats: AllAgentRuns | null | undefined,
  focusId?: string | null,
): LiveGraph {
  const b = new GraphBuilder();
  const defined = new Map<string, AgentDto>();
  for (const a of agents) defined.set(a.name, a);

  const safeChats: AllAgentRuns = chats ?? { agents: [], total: 0 };
  let totalChats = 0;
  for (const entry of safeChats.agents ?? []) {
    totalChats += entry.runs?.length ?? 0;
  }

  const drawn = pickRuns(safeChats);
  const cards: Array<{ index: number; run: AgentRunInfo }> = [];
  const byAgent = new Map<string, number[]>();

  for (const { entry, run } of drawn) {
    const runCaps = (
      run as AgentRunInfo & { caps?: { interactive?: boolean; answerable?: boolean } }
    ).caps;
    const i = b.node({
      id: `chat:${entry.name}/${run.run_id}`,
      label: titleOf(run),
      agent: entry.name,
      meta: chatMeta(entry.name, defined.get(entry.name), run),
      kind: "chat",
      mark: markOf(run),
      chat: {
        agent: entry.name,
        runId: run.run_id,
        interactive: runCaps?.interactive ?? Boolean(entry.interactive),
        answerable: runCaps?.answerable ?? Boolean(entry.answerable),
      },
      role: "plain",
      layer: 0,
      x: 0,
      y: 0,
      w: nodeWidth("chat"),
      h: nodeHeight("chat"),
    });
    cards.push({ index: i, run });
    const list = byAgent.get(entry.name);
    if (list) list.push(i);
    else byAgent.set(entry.name, [i]);
  }

  const answersTo = new Map<string, string>();
  for (const entry of safeChats.agents ?? []) {
    const tally = new Map<string, number>();
    for (const r of entry.runs ?? []) {
      const lb = r.launched_by ?? "";
      if (lb.startsWith(AGENT_PREFIX)) continue;
      tally.set(lb, (tally.get(lb) ?? 0) + 1);
    }
    let bestWord = "";
    let bestCount = 0;
    for (const [word, count] of tally.entries()) {
      if (count > bestCount || (count === bestCount && word < bestWord)) {
        bestWord = word;
        bestCount = count;
      }
    }
    answersTo.set(entry.name, bestWord);
  }

  const starts = new Map<number, number>();
  for (const { index, run } of cards) {
    starts.set(index, run.started_at);
  }

  for (const { index: to, run } of cards) {
    const launchedBy = run.launched_by ?? "";
    let from: number;
    if (launchedBy.startsWith(AGENT_PREFIX)) {
      const parentAgent = launchedBy.slice(AGENT_PREFIX.length);
      const found = startedBy(byAgent.get(parentAgent), starts, to);
      if (found !== null) {
        from = found;
      } else {
        const pill = b.agentOrigin(parentAgent);
        const source = b.origin(answersTo.get(parentAgent) ?? "");
        b.edge(source, pill);
        from = pill;
      }
    } else {
      from = b.origin(launchedBy);
    }
    b.edge(from, to);
  }

  const graph: LiveGraph = {
    nodes: b.nodes,
    edges: b.edges,
    shownChats: cards.length,
    totalChats,
    sampled: cards.length < totalChats,
    agents: byAgent.size,
    focus: null,
    under: 0,
    extent: [0, 0, 0, 0],
    breadcrumbs: [],
  };

  if (focusId) {
    focusOn(graph, focusId);
  }
  place(graph);
  return graph;
}

// ---- Viewport math -------------------------------------------------------------------------

export function viewportScreen(
  v: Viewport,
  w: number,
  h: number,
  wx: number,
  wy: number,
): [number, number] {
  return [w / 2 + wx * v.scale + v.panX, h / 2 + wy * v.scale + v.panY];
}

export function viewportWorld(
  v: Viewport,
  w: number,
  h: number,
  sx: number,
  sy: number,
): [number, number] {
  return [(sx - w / 2 - v.panX) / v.scale, (sy - h / 2 - v.panY) / v.scale];
}

export function viewportZoomed(
  v: Viewport,
  w: number,
  h: number,
  sx: number,
  sy: number,
  factor: number,
): Viewport {
  const [wx, wy] = viewportWorld(v, w, h, sx, sy);
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * factor));
  return {
    scale,
    panX: sx - w / 2 - wx * scale,
    panY: sy - h / 2 - wy * scale,
  };
}

export function viewportFit(extent: LiveGraphExtent, w: number, h: number): Viewport {
  const [x0, y0, x1, y1] = extent;
  const gw = x1 - x0;
  const gh = y1 - y0;
  if (!Number.isFinite(gw) || !Number.isFinite(gh) || gw <= 0 || gh <= 0 || w <= 0 || h <= 0) {
    return { ...VIEWPORT_HOME };
  }
  const rawScale = Math.min((w * (1 - FIT_MARGIN * 2)) / gw, (h * (1 - FIT_MARGIN * 2)) / gh);
  const scale = Math.min(1, Math.max(MIN_SCALE, rawScale));
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return {
    scale,
    panX: -cx * scale,
    panY: -cy * scale,
  };
}

export function viewportFitReadable(
  extent: LiveGraphExtent,
  w: number,
  h: number,
  floor = LABEL_SCALE,
): Viewport {
  const fitted = viewportFit(extent, w, h);
  if (!Number.isFinite(floor) || fitted.scale >= floor) {
    return fitted;
  }
  const [x0, y0, , y1] = extent;
  return {
    scale: floor,
    panX: w * (FIT_MARGIN - 0.5) - x0 * floor,
    panY: -((y0 + y1) / 2) * floor,
  };
}

/** SVG cubic bezier path from `from` node's right edge to `to` node's left edge. */
export function edgeBezierPath(from: LiveGraphNode, to: LiveGraphNode, arrow = 8): string {
  const x0 = from.x + from.w / 2;
  const x1 = to.x - to.w / 2 - arrow;
  const y0 = from.y;
  const y1 = to.y;
  const reach = x1 > x0 ? Math.max((x1 - x0) * 0.5, 30) : (x0 - x1) * 0.25 + 60;
  return `M ${x0} ${y0} C ${x0 + reach} ${y0}, ${x1 - reach} ${y1}, ${x1} ${y1}`;
}
