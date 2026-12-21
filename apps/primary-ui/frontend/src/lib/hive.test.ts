/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildNewServiceBody,
  canControlService,
  dashboardPath,
  emptyServiceDraft,
  filterHiveRows,
  fleetNodeFromHost,
  formatBytes,
  formatCpu,
  formatPorts,
  frontDoorBanner,
  hiveDashboardsKey,
  hiveKey,
  hiveSummaryText,
  parseEnvMap,
  parseLines,
  parseOptionalPort,
  projectPath,
  resolveHiveSource,
  serviceHostForNode,
  sortHiveRows,
  totalHiveUsage,
  type HiveDashboard,
  type HiveRow,
  type HiveService,
  type SettingsProject,
} from "./hive";

function svc(name: string, overrides: Partial<HiveService> = {}): HiveService {
  return {
    project: null,
    dashboard: null,
    name,
    host: null,
    ports: [],
    run: null,
    restart: null,
    start: null,
    idle_stop: null,
    primary_port: null,
    running: false,
    state: "stopped",
    usage: null,
    ...overrides,
  };
}

const projects: SettingsProject[] = [
  { id: "p1", name: "proj1", parent: null },
  { id: "p2", name: "subproj", parent: "p1" },
  { id: "p3", name: "subproj2", parent: "p2" },
];

test("hive query keys isolate each machine", () => {
  assert.deepEqual(hiveKey(), ["settings-hive", ""]);
  assert.deepEqual(hiveKey("studio"), ["settings-hive", "studio"]);
  assert.deepEqual(hiveDashboardsKey("studio"), ["settings-hive-dashboards", "studio"]);
});

test("projectPath walks ancestors and guards against unknown ids and cycles", () => {
  assert.equal(projectPath(projects, "p3"), "proj1 > subproj > subproj2");
  assert.equal(projectPath(projects, "p1"), "proj1");
  assert.equal(projectPath([], "3156da92"), "3156da92");

  const cyclic: SettingsProject[] = [
    { id: "a", name: "A", parent: "b" },
    { id: "b", name: "B", parent: "a" },
  ];
  assert.ok(projectPath(cyclic, "a").length > 0);
});

test("dashboardPath prefixes with project path unless eponymous", () => {
  const board: HiveDashboard = { id: "d1", name: "Metrics", project: "p1" };
  assert.equal(dashboardPath(board, projects), "proj1 > Metrics");
  assert.equal(dashboardPath({ ...board, project: null }, projects), "Metrics");
  assert.equal(dashboardPath({ ...board, name: "proj1" }, projects), "proj1");
});

test("sortHiveRows preserves source grouping and sorts memory, cpu, status, and start policy", () => {
  const mkRows = (services: HiveService[]): HiveRow[] =>
    services.map((service) => ({
      service,
      source: resolveHiveSource(service, projects, [{ id: "board", name: "Board", project: null }]),
    }));

  const grouped = mkRows([
    svc("web", { project: "p1" }),
    svc("app"),
    svc("frontend", { dashboard: "board" }),
    svc("api"),
  ]);
  assert.deepEqual(
    sortHiveRows(grouped, { col: "Source", desc: false }).map((r) => r.service.name),
    ["api", "app", "frontend", "web"],
  );

  const memRows = mkRows([
    svc("small", {
      project: "p1",
      running: true,
      state: "running",
      usage: { pid: 1, cpu_percent: 0.5, memory_bytes: 900_000, processes: 1, uptime_secs: 1 },
    }),
    svc("huge", {
      project: "p1",
      running: true,
      state: "running",
      usage: { pid: 2, cpu_percent: 45, memory_bytes: 4_000_000_000, processes: 1, uptime_secs: 1 },
    }),
    svc("stopped", { project: "p1" }),
  ]);
  assert.deepEqual(
    sortHiveRows(memRows, { col: "Memory", desc: true }).map((r) => r.service.name),
    ["huge", "small", "stopped"],
  );
  assert.deepEqual(
    sortHiveRows(memRows, { col: "CPU", desc: false }).map((r) => r.service.name),
    ["stopped", "small", "huge"],
  );

  const statusRows = mkRows([
    svc("up", { project: "p1", running: true, state: "running" }),
    svc("down", { project: "p1", state: "stopped" }),
    svc("waiting", { project: "p1", state: "idle-stopped" }),
    svc("coming", { project: "p1", state: "starting" }),
  ]);
  assert.deepEqual(
    sortHiveRows(statusRows, { col: "Status", desc: false }).map((r) => r.service.name),
    ["down", "waiting", "coming", "up"],
  );
});

test("canControlService restricts Start/Stop to project services with a runner", () => {
  assert.equal(canControlService(svc("api", { project: "p1", run: "bun start" })), true);
  assert.equal(canControlService(svc("api", { project: "p1", run: null })), false);
  assert.equal(canControlService(svc("app", { project: null, run: "adi-app" })), false);
  assert.equal(canControlService(svc("fe", { dashboard: "d1", run: "bun dev" })), false);
});

test("frontDoorBanner covers all four routed/answering combinations", () => {
  assert.equal(frontDoorBanner({ routed: true, answering: true }).tone, "ok");
  assert.equal(frontDoorBanner({ routed: true, answering: false }).tone, "warn");
  assert.equal(frontDoorBanner({ routed: false, answering: true }).tone, "warn");
  assert.equal(frontDoorBanner({ routed: false, answering: false }).tone, "muted");

  const remoteWarn = frontDoorBanner({ routed: false, answering: true }, "hetzner-nosh");
  assert.equal(remoteWarn.tone, "warn");
  assert.match(remoteWarn.detail, /hetzner-nosh's front door/);
  assert.doesNotMatch(remoteWarn.detail, /This machine/);

  const remoteOff = frontDoorBanner({ routed: false, answering: false }, "hetzner-nosh");
  assert.equal(remoteOff.tone, "muted");
  assert.match(remoteOff.detail, /hetzner-nosh's front door is off/);
});

test("formatting and usage totals match expectations", () => {
  assert.equal(formatPorts([]), "—");
  assert.equal(
    formatPorts([
      { key: "http", port: 8080 },
      { key: "grpc", port: 9090 },
    ]),
    "http:8080, grpc:9090",
  );
  assert.equal(formatBytes(512_000), "512 KB");
  assert.equal(formatBytes(12_500_000), "12.5 MB");
  assert.equal(formatBytes(2_500_000_000), "2.50 GB");
  assert.equal(formatCpu(0.5), "0.5%");
  assert.equal(formatCpu(14.6), "15%");

  const list = [
    svc("a", {
      running: true,
      state: "running",
      usage: { pid: 1, cpu_percent: 2.5, memory_bytes: 1_000_000, processes: 1, uptime_secs: 10 },
    }),
    svc("b", { running: false, state: "idle-stopped" }),
  ];
  assert.equal(hiveSummaryText(list), "2 declared · 1 running · 1 idle-stopped");
  assert.deepEqual(totalHiveUsage(list), { cpuPercent: 2.5, memoryBytes: 1_000_000 });
});

test("fleetNodeFromHost and serviceHostForNode map .adi names across the mesh", () => {
  assert.equal(fleetNodeFromHost("app.zomro-de1.n.adi"), "zomro-de1");
  assert.equal(fleetNodeFromHost("APP.Laptop-B.N.ADI:8443"), "laptop-b");
  assert.equal(fleetNodeFromHost("app.adi"), null);
  assert.equal(serviceHostForNode("nosh.adi", null), "nosh.adi");
  assert.equal(serviceHostForNode("nosh.adi", "zomro-de1"), "nosh.zomro-de1.n.adi");
  assert.equal(serviceHostForNode("status.example.com", "zomro-de1"), "status.example.com");
  assert.equal(serviceHostForNode("nosh.other.n.adi", "zomro-de1"), null);
});

test("filterHiveRows matches words across service metadata and source group", () => {
  const rows: HiveRow[] = [
    {
      service: svc("api", { project: "p1", host: "api.adi", run: "bun run api" }),
      source: resolveHiveSource(svc("api", { project: "p1" }), projects, []),
    },
    {
      service: svc("front", { host: "app.adi" }),
      source: resolveHiveSource(svc("front"), projects, []),
    },
  ];
  assert.deepEqual(
    filterHiveRows(rows, "proj1 bun").map((r) => r.service.name),
    ["api"],
  );
  assert.deepEqual(
    filterHiveRows(rows, "", "front-door").map((r) => r.service.name),
    ["front"],
  );
});

test("buildNewServiceBody validates and builds script and docker payloads", () => {
  assert.equal(parseOptionalPort("").ok, true);
  assert.equal(parseOptionalPort("0").ok, false);
  assert.equal(parseOptionalPort("70000").ok, false);
  assert.deepEqual(parseLines(" ./a:/a \n\n ./b:/b "), ["./a:/a", "./b:/b"]);
  assert.deepEqual(parseEnvMap("A=1\nBADLINE\n B = two "), { A: "1", B: "two" });

  const missingProject = buildNewServiceBody({
    ...emptyServiceDraft,
    name: "api",
    run: "bun start",
  });
  assert.equal(missingProject.ok, false);

  const script = buildNewServiceBody({
    ...emptyServiceDraft,
    project: "p1",
    name: "api",
    kind: "script",
    run: "bun start",
    host: "api.adi",
    start: "on-demand",
    idleStop: "30m",
  });
  assert.equal(script.ok, true);
  if (script.ok) {
    assert.equal(script.body.project, "p1");
    assert.equal(script.body.start, null); // on-demand is default when host is set
    assert.equal(script.body.idle_stop, "30m");
    assert.equal(script.body.docker, null);
  }

  const docker = buildNewServiceBody({
    ...emptyServiceDraft,
    project: "p1",
    name: "web",
    kind: "docker",
    image: "nginx:1.27",
    containerPort: "80",
    volumes: "./html:/usr/share/nginx/html",
    env: "MODE=prod",
    pull: "missing",
    start: "always",
    host: "web.adi",
  });
  assert.equal(docker.ok, true);
  if (docker.ok) {
    assert.equal(docker.body.run, "");
    assert.equal(docker.body.start, "always"); // explicitly differs from host default
    assert.deepEqual(docker.body.docker, {
      image: "nginx:1.27",
      container_port: 80,
      volumes: ["./html:/usr/share/nginx/html"],
      environment: { MODE: "prod" },
      pull: "missing",
      args: [],
      command: [],
    });
  }
});
