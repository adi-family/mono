/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";

import { appApiBase } from "./app-api";
import {
  buildFileBreadcrumbs,
  buildProjectQuickLinks,
  codeLanguageForPath,
  filterProjects,
  formatBytes,
  formatRenameSummary,
  formatServicePorts,
  hookRelPath,
  isProjectArchived,
  joinRelPath,
  parseEnvMap,
  parseLines,
  parseOptionalPort,
  parseProjectTab,
  projectDetailKey,
  projectFilesKey,
  projectHref,
  projectsKey,
  projectTreeRows,
  projectWorkspacesKey,
  readProjectFile,
  validateProjectSlug,
  writeProjectFile,
  type Project,
  type ProjectRenamed,
} from "./projects";

const proj = (id: string, name: string, extra: Partial<Project> = {}): Project => ({
  id,
  name,
  created_at: 1_700_000_000,
  ...extra,
});

test("query keys isolate cached project data per machine and target", () => {
  assert.deepEqual(projectsKey(), ["settings-projects-all", ""]);
  assert.deepEqual(projectsKey("studio"), ["settings-projects-all", "studio"]);
  assert.deepEqual(projectDetailKey("studio", "alpha"), [
    "settings-project-detail",
    "studio",
    "alpha",
  ]);
  assert.deepEqual(projectWorkspacesKey(undefined, "alpha"), [
    "settings-project-workspaces",
    "",
    "alpha",
  ]);
  assert.deepEqual(projectFilesKey("studio", "alpha", ".adi"), [
    "settings-project-files",
    "studio",
    "alpha",
    ".adi",
  ]);
});

test("projectHref and parseProjectTab handle project selection and tabs", () => {
  assert.equal(projectHref(), "/settings/projects");
  assert.equal(projectHref("my-app"), "/settings/projects?project=my-app");
  assert.equal(projectHref("my-app", "overview"), "/settings/projects?project=my-app");
  assert.equal(projectHref("my-app", "services"), "/settings/projects?project=my-app&tab=services");
  assert.equal(
    projectHref("my-app", "workspaces"),
    "/settings/projects?project=my-app&tab=workspaces",
  );
  assert.equal(projectHref("my-app", "files"), "/settings/projects?project=my-app&tab=files");

  assert.equal(parseProjectTab(null), "overview");
  assert.equal(parseProjectTab("overview"), "overview");
  assert.equal(parseProjectTab("services"), "services");
  assert.equal(parseProjectTab("workspaces"), "workspaces");
  assert.equal(parseProjectTab("files"), "files");
  assert.equal(parseProjectTab("unknown"), "overview");
});

test("projectTreeRows flattens hierarchy, sorts siblings, promotes orphans, and handles cycles", () => {
  const list = [
    proj("sub-b", "Beta Sub", { parent: "root-a" }),
    proj("root-b", "Zeta Root"),
    proj("root-a", "Alpha Root"),
    proj("sub-a", "Alpha Sub", { parent: "root-a" }),
    proj("grandchild", "Deep Leaf", { parent: "sub-a" }),
    proj("orphan", "Orphan Project", { parent: "missing-parent" }),
  ];

  assert.deepEqual(
    projectTreeRows(list).map((r) => `${r.depth}:${r.project.id}`),
    ["0:root-a", "1:sub-a", "2:grandchild", "1:sub-b", "0:orphan", "0:root-b"],
  );

  // Cycle guard: two projects pointing at each other must not loop forever or disappear.
  const cyclic = [proj("a", "A", { parent: "b" }), proj("b", "B", { parent: "a" })];
  const cycleResult = projectTreeRows(cyclic);
  assert.equal(cycleResult.length, 2);
  assert.deepEqual(cycleResult.map((r) => r.project.id).sort(), ["a", "b"]);
});

test("filterProjects matches multi-word queries across name, id, description, and parent", () => {
  const list = [
    proj("web-app", "Marketing Site", { description: "Public landing pages" }),
    proj("api-core", "Core API", { parent: "web-app", description: "GraphQL backend" }),
    proj("ml-lab", "ML Lab", { archived_at: 1_700_000_100 }),
  ];

  assert.equal(isProjectArchived(list[0]), false);
  assert.equal(isProjectArchived(list[2]), true);
  assert.equal(filterProjects(list, "").length, 3);
  assert.deepEqual(
    filterProjects(list, "graphql core").map((p) => p.id),
    ["api-core"],
  );
  assert.deepEqual(
    filterProjects(list, "web-app").map((p) => p.id),
    ["web-app", "api-core"],
  );
  assert.deepEqual(filterProjects(list, "nonexistent"), []);
});

test("validateProjectSlug enforces valid single directory segment slugs", () => {
  for (const ok of ["my-app", "app_v2.1", "A1", "  trimmed-ok  "]) {
    assert.equal(validateProjectSlug(ok), null, ok);
  }
  assert.equal(validateProjectSlug("   "), "A project slug is required.");
  assert.match(validateProjectSlug("..") ?? "", /path traversal/);
  assert.match(validateProjectSlug("a..b") ?? "", /path traversal/);
  for (const bad of ["has space", "a/b", "proj:1", "café"]) {
    assert.match(validateProjectSlug(bad) ?? "", /letters, digits/, bad);
  }
});

test("formatRenameSummary reports moved resources and warnings", () => {
  const report: ProjectRenamed = {
    id: "new-slug",
    from: "old-slug",
    subprojects: 1,
    tools: 2,
    agents: 0,
    triggers: 1,
    secrets: 3,
    knowledge: 0,
    database: true,
    warnings: [],
    projects: { projects: [] },
  };
  assert.deepEqual(formatRenameSummary(report), {
    notice:
      "Renamed old-slug to new-slug — 1 sub-project, 2 tools, 1 trigger, 3 secrets, 1 database moved with it.",
    warning: null,
  });

  const withWarn = formatRenameSummary({
    ...report,
    subprojects: 0,
    tools: 0,
    triggers: 0,
    secrets: 0,
    database: false,
    warnings: ["Could not move legacy folder."],
  });
  assert.equal(withWarn.notice, "Renamed old-slug to new-slug.");
  assert.equal(withWarn.warning, "Could not move legacy folder.");
});

test("service form parsers validate ports, lines, and env maps", () => {
  assert.deepEqual(parseOptionalPort(""), { ok: true, value: null });
  assert.deepEqual(parseOptionalPort(" 8080 "), { ok: true, value: 8080 });
  assert.equal(parseOptionalPort("0").ok, false);
  assert.equal(parseOptionalPort("70000").ok, false);
  assert.equal(parseOptionalPort("abc").ok, false);

  assert.deepEqual(parseLines("./data:/data\n\n  cache:/var/cache  \n"), [
    "./data:/data",
    "cache:/var/cache",
  ]);
  assert.deepEqual(parseEnvMap("LOG_LEVEL=debug\ninvalid-line\n =empty\nFOO = bar=baz "), {
    LOG_LEVEL: "debug",
    FOO: "bar=baz",
  });

  assert.equal(formatServicePorts([]), "—");
  assert.equal(
    formatServicePorts([
      { key: "http", port: 3000 },
      { key: "metrics", port: 9090 },
    ]),
    "http:3000, metrics:9090",
  );
});

test("file path, breadcrumb, byte formatting, language, and quick link helpers", () => {
  assert.equal(hookRelPath("init"), ".adi/hooks/init");
  assert.equal(joinRelPath("", "hive.yaml"), "hive.yaml");
  assert.equal(joinRelPath(".adi", "hive.yaml"), ".adi/hive.yaml");
  assert.equal(joinRelPath("/.adi/", "/hooks"), ".adi/hooks");

  assert.deepEqual(buildFileBreadcrumbs("demo", ""), [{ label: "demo", path: "" }]);
  assert.deepEqual(buildFileBreadcrumbs("demo", ".adi/hooks"), [
    { label: "demo", path: "" },
    { label: ".adi", path: ".adi" },
    { label: "hooks", path: ".adi/hooks" },
  ]);

  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB");

  assert.equal(codeLanguageForPath(".adi/hive.yaml"), "yaml");
  assert.equal(codeLanguageForPath("config.toml"), "toml");
  assert.equal(codeLanguageForPath("src/app.tsx"), "tsx");
  assert.equal(codeLanguageForPath("script.sh"), "sh");
  assert.equal(codeLanguageForPath("README.md"), "plain");

  const links = buildProjectQuickLinks("alpha");
  assert.deepEqual(
    links.map((l) => l.to),
    [
      "/tasks?project=alpha",
      "/settings/agents?project=alpha",
      "/settings/triggers?project=alpha",
      "/settings/secrets?project=alpha",
      "/knowledge?project=alpha",
      "/settings/workflows?project=alpha",
      "/settings/tools?project=alpha",
      "/files/projects/alpha",
    ],
  );
});

test("a project file is read and saved on the machine that has it, and a refusal keeps its status", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const asked: [string, unknown][] = [];
  const message = "one.txt changed on disk";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    asked.push([url, JSON.parse(String(init?.body))]);
    return Response.json({ error: message }, { status: 409 });
  }) as typeof fetch;

  const refused = { name: "AppChatError", status: 409, message };
  const file = { id: "alpha", path: "one.txt" };
  await assert.rejects(readProjectFile("studio", file.id, file.path), refused);
  await assert.rejects(writeProjectFile("studio", file.id, file.path, "text", "v1"), refused);
  await assert.rejects(writeProjectFile(undefined, file.id, file.path, "text"), refused);
  assert.deepEqual(asked, [
    [`${appApiBase("studio")}/projects/file/read`, file],
    [
      `${appApiBase("studio")}/projects/file/write`,
      { ...file, content: "text", base_version: "v1" },
    ],
    [`${appApiBase()}/projects/file/write`, { ...file, content: "text" }],
  ]);
});
