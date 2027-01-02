/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";

import {
  ancestorDirs,
  defaultModeForKind,
  detectStoreFileLink,
  detectStoreFilePath,
  fileKindForPath,
  fileNameOf,
  filesHref,
  formatFileSize,
  FsRequestError,
  isMissingFileError,
  isNotAFileError,
  joinFilePath,
  languageForPath,
  normalizeFilePath,
  parentFilePath,
  parseStoreFileHref,
  pathBreadcrumbs,
  sortFsEntries,
  supportedModesForKind,
  writeStoreFile,
  writeStoreFileBinary,
  type FsEntry,
} from "./files";

describe("files path helpers", () => {
  test("normalizes relative store paths and rejects parent traversal", () => {
    assert.equal(normalizeFilePath(""), "");
    assert.equal(normalizeFilePath("   /  "), "");
    assert.equal(normalizeFilePath("/projects//demo/./config.toml/"), "projects/demo/config.toml");
    assert.equal(normalizeFilePath("projects\\demo\\config.toml"), "projects/demo/config.toml");
    assert.equal(normalizeFilePath("../etc/passwd"), null);
    assert.equal(normalizeFilePath("projects/../secrets"), null);
  });

  test("computes parent paths and minimal ancestor chains without going deeper", () => {
    assert.equal(parentFilePath(""), null);
    assert.equal(parentFilePath("config.toml"), "");
    assert.equal(parentFilePath("projects/demo/config.toml"), "projects/demo");

    assert.deepEqual(ancestorDirs(""), []);
    assert.deepEqual(ancestorDirs("config.toml"), [""]);
    assert.deepEqual(ancestorDirs("projects/demo/config.toml"), ["", "projects", "projects/demo"]);
  });

  test("joins paths, extracts names, and builds breadcrumbs", () => {
    assert.equal(joinFilePath("", "projects"), "projects");
    assert.equal(joinFilePath("projects", "demo"), "projects/demo");
    assert.equal(fileNameOf(""), "store");
    assert.equal(fileNameOf("projects/demo/config.toml"), "config.toml");
    assert.deepEqual(pathBreadcrumbs("projects/demo/config.toml"), [
      { label: "projects", path: "projects" },
      { label: "demo", path: "projects/demo" },
      { label: "config.toml", path: "projects/demo/config.toml" },
    ]);
  });

  test("builds canonical /files hrefs", () => {
    assert.equal(filesHref(""), "/files");
    assert.equal(filesHref(null), "/files");
    assert.equal(
      filesHref("projects/demo/config.toml"),
      "/files?path=projects%2Fdemo%2Fconfig.toml",
    );
    assert.equal(
      filesHref("samples/v2.md", null, { compare: "samples/v1.md", mode: "diff" }),
      "/files?path=samples%2Fv2.md&compare=samples%2Fv1.md&mode=diff",
    );
    assert.equal(
      filesHref("projects/demo/README.md", null, { ref: "HEAD~1", mode: "diff" }),
      "/files?path=projects%2Fdemo%2FREADME.md&ref=HEAD%7E1&mode=diff",
    );
  });
});

describe("files display helpers", () => {
  test("maps file extensions to CodeEditor languages", () => {
    assert.equal(languageForPath("src/app.tsx"), "tsx");
    assert.equal(languageForPath("src/widget.jsx"), "tsx");
    assert.equal(languageForPath("script.mjs"), "ts");
    assert.equal(languageForPath("data/meta.json"), "json");
    assert.equal(languageForPath("tools/run.py"), "py");
    assert.equal(languageForPath("hooks/setup.sh"), "sh");
    assert.equal(languageForPath(".env.local"), "sh");
    assert.equal(languageForPath("Cargo.toml"), "toml");
    assert.equal(languageForPath("config.yaml"), "yaml");
    assert.equal(languageForPath(".github/workflows/ci.yml"), "yaml");
    assert.equal(languageForPath("README.md"), "plain");
  });

  test("sorts folders before files alphabetically", () => {
    const entry = (name: string, is_dir: boolean): FsEntry => ({
      name,
      is_dir,
      is_symlink: false,
      size: 0,
      modified: 0,
    });
    const sorted = sortFsEntries([
      entry("README.md", false),
      entry("tasks", true),
      entry("agents", true),
      entry("app.json", false),
    ]);
    assert.deepEqual(
      sorted.map((item) => item.name),
      ["agents", "tasks", "app.json", "README.md"],
    );
  });

  test("formats file sizes", () => {
    assert.equal(formatFileSize(512), "512 B");
    assert.equal(formatFileSize(1536), "1.5 KB");
    assert.equal(formatFileSize(24 * 1024), "24 KB");
    assert.equal(formatFileSize(2 * 1024 * 1024), "2.0 MB");
  });

  test("classifies presentation files and enables interactive/view/raw/diff modes", () => {
    assert.equal(fileKindForPath("samples/q4-review.pptx"), "pptx");
    assert.equal(fileKindForPath("decks/launch.PPSX"), "pptx");
    assert.equal(fileKindForPath("templates/brand.potx"), "pptx");
    assert.equal(defaultModeForKind("pptx"), "interactive");
    assert.deepEqual(supportedModesForKind("pptx"), {
      interactive: true,
      split: false,
      view: true,
      raw: true,
      diff: true,
      rawReadOnly: true,
    });
    assert.equal(detectStoreFilePath("samples/q4-review.pptx"), "samples/q4-review.pptx");
  });
});

describe("agent file link parsing and auto-detection", () => {
  test("parses explicit /files, app.adi, paired node, and file:// store links", () => {
    assert.deepEqual(parseStoreFileHref("/files?path=agents%2Fadi-agent.toml"), {
      path: "agents/adi-agent.toml",
    });
    assert.deepEqual(parseStoreFileHref("/files/projects/demo/config.yaml"), {
      path: "projects/demo/config.yaml",
    });
    assert.deepEqual(parseStoreFileHref("https://app.adi/files?path=agents/adi-agent.toml"), {
      path: "agents/adi-agent.toml",
    });
    assert.deepEqual(
      parseStoreFileHref("https://app.studio.n.adi/files?path=agents/adi-agent.toml"),
      {
        path: "agents/adi-agent.toml",
        source: "studio",
      },
    );
    assert.deepEqual(parseStoreFileHref("file:///Users/me/.adi/mono/agents/adi-agent.toml"), {
      path: "agents/adi-agent.toml",
    });
    assert.deepEqual(
      parseStoreFileHref("/files?path=samples/v2.md&compare=samples/v1.md&mode=diff"),
      {
        path: "samples/v2.md",
        compare: "samples/v1.md",
        mode: "diff",
      },
    );
    assert.deepEqual(
      parseStoreFileHref("/files?path=projects/demo/README.md&ref=HEAD~1&mode=diff"),
      {
        path: "projects/demo/README.md",
        ref: "HEAD~1",
        mode: "diff",
      },
    );
    assert.equal(parseStoreFileHref("/files?path=../etc/passwd"), null);
    assert.equal(parseStoreFileHref("https://example.com/files?path=agents/a.toml"), null);
    assert.equal(parseStoreFileHref("file:///Users/me/other/file.txt"), null);
  });

  test("detects store file paths in inline code spans without false positives", () => {
    assert.deepEqual(
      parseStoreFileHref("/files?path=sessions/bb-athz-solver/1795688667713-0000.tscode.ts#L1510"),
      {
        path: "sessions/bb-athz-solver/1795688667713-0000.tscode.ts",
        line: 1510,
      },
    );
    assert.deepEqual(
      detectStoreFileLink("sessions/bb-athz-solver/1795688667713-0000.tscode.ts:1510"),
      {
        path: "sessions/bb-athz-solver/1795688667713-0000.tscode.ts",
        line: 1510,
      },
    );
    assert.equal(detectStoreFilePath("agents/adi-agent.toml"), "agents/adi-agent.toml");
    assert.equal(detectStoreFilePath("guides/getting-started.mdx"), "guides/getting-started.mdx");
    assert.equal(fileKindForPath("guides/getting-started.mdx"), "md");
    assert.equal(detectStoreFilePath("agents/adi-agent.toml:42"), "agents/adi-agent.toml");
    assert.equal(
      detectStoreFilePath("projects/demo/workflows/nightly.yml:10:4"),
      "projects/demo/workflows/nightly.yml",
    );
    assert.equal(detectStoreFilePath("~/.adi/mono/agents/adi-agent.toml"), "agents/adi-agent.toml");
    assert.equal(detectStoreFilePath("/Users/me/.adi/mono/tasks/config.json"), "tasks/config.json");
    assert.equal(detectStoreFilePath("agents/../secrets.toml"), null);
    assert.equal(detectStoreFilePath("src/index.ts"), null);
    assert.equal(detectStoreFilePath("agents/no-extension"), null);
    assert.equal(detectStoreFilePath("cargo test --release"), null);
  });

  test("detects local and proxied remote not-a-file errors so directories can open", () => {
    assert.equal(
      isNotAFileError(
        new FsRequestError("not a file: projects/adi-research/runs/competitor-news", 400),
      ),
      true,
    );
    // The proxy passes on the status that the node gave. Older panels made each of them a 502.
    for (const status of [400, 502]) {
      assert.equal(
        isNotAFileError(
          new FsRequestError(
            "hetzner-adi answered 400: not a file: projects/adi-research/runs/competitor-news",
            status,
          ),
        ),
        true,
      );
    }
    for (const status of [404, 502]) {
      assert.equal(
        isNotAFileError(new FsRequestError("hetzner-adi answered 404: not found", status)),
        false,
      );
    }
    assert.equal(
      isNotAFileError(new FsRequestError("file not found: projects/missing", 404)),
      false,
    );
    assert.equal(isNotAFileError(new Error("not a file: projects/foo")), false);
  });

  test("tells a file that is not there from a machine that is not", () => {
    const missing = "no such file or directory: notes/a.txt";
    for (const [message, status, expected] of [
      [missing, 404, true],
      [`studio answered 404: ${missing}`, 404, true],
      [`studio answered 404: ${missing}`, 502, true],
      ['no node named "studio" is paired with this machine', 404, false],
      ["studio has no /api/fs/read endpoint", 404, false],
      [`could not list: ${missing}`, 500, false],
    ] as const) {
      assert.equal(isMissingFileError(new FsRequestError(message, status)), expected, message);
    }
    assert.equal(isMissingFileError(new Error(missing)), false);
  });
});

describe("saving a file", () => {
  /** Answers every request with this, and collects what was asked for. */
  function answerAll(context: TestContext, status: number, answer: object) {
    const asked: { url: string; body: unknown }[] = [];
    const originalFetch = globalThis.fetch;
    context.after(() => {
      globalThis.fetch = originalFetch;
    });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      asked.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json(answer, { status });
    }) as typeof fetch;
    return asked;
  }

  test("names the version it may replace, and none when it has none", async (context) => {
    const asked = answerAll(context, 200, { version: "v2" });
    assert.equal((await writeStoreFile(undefined, "a.txt", "text", "v1")).version, "v2");
    assert.equal((await writeStoreFileBinary("studio", "a.xlsx", "Ynl0ZXM=", "v1")).version, "v2");
    await writeStoreFile(undefined, "a.txt", "text");
    await writeStoreFileBinary(undefined, "a.xlsx", "Ynl0ZXM=");
    assert.deepEqual(
      asked.map(({ body }) => body),
      [
        { path: "a.txt", content: "text", base_version: "v1" },
        { path: "a.xlsx", base64: "Ynl0ZXM=", base_version: "v1" },
        { path: "a.txt", content: "text" },
        { path: "a.xlsx", base64: "Ynl0ZXM=" },
      ],
    );
    assert.match(asked[0].url, /\/fs\/write$/);
    assert.match(asked[1].url, /\/node\/studio\/api\/fs\/write-binary$/);
  });

  test("fails with a 409 when the file has another version by then", async (context) => {
    answerAll(context, 409, { ok: false, error: "a.txt changed on disk since it was opened" });
    await assert.rejects(
      writeStoreFile(undefined, "a.txt", "text", "v1"),
      (cause) => cause instanceof FsRequestError && cause.status === 409,
    );
  });
});
