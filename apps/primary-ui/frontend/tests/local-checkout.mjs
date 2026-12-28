import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, resolve } from "node:path";

const FRONTEND_DIR = resolve(import.meta.dirname, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

/**
 * Resolves the target origin for a browser test suite.
 * When `SHOWCASE_URL` is set, targets that server directly.
 * Otherwise builds the primary UI from this checkout into a temporary directory
 * (never mutating `dist-primary`) and serves it on an ephemeral localhost port.
 */
export async function resolveBrowserTarget() {
  if (process.env.SHOWCASE_URL) {
    return {
      origin: new URL(process.env.SHOWCASE_URL).origin,
      isLocalBuild: false,
      close: async () => {},
    };
  }

  const outDir = await mkdtemp(resolve(tmpdir(), "adi-primary-browser-build-"));
  const viteBin = resolve(FRONTEND_DIR, "node_modules/vite/bin/vite.js");
  const build = Bun.spawn([process.execPath, viteBin, "build", "--outDir", outDir], {
    cwd: FRONTEND_DIR,
    env: { ...process.env, VITE_APP_API_BASE: "/api" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ]);
  if (exitCode !== 0) {
    await rm(outDir, { recursive: true, force: true });
    throw new Error(`Failed to build primary UI for browser tests (exit ${exitCode}):\n${stderr || stdout}`);
  }

  const indexFile = resolve(outDir, "index.html");
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (!rel || rel.endsWith("/")) rel = "index.html";
      const candidate = resolve(outDir, rel);
      const isFile =
        candidate.startsWith(outDir) &&
        existsSync(candidate) &&
        statSync(candidate).isFile();
      const target = isFile ? candidate : indexFile;
      const body = await readFile(target);
      const mime = MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-store",
      });
      res.end(body);
    } catch {
      res.writeHead(500);
      res.end("Static server error");
    }
  });

  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    origin: `http://127.0.0.1:${port}`,
    isLocalBuild: true,
    close: async () => {
      await new Promise((done) => server.close(() => done()));
      await rm(outDir, { recursive: true, force: true });
    },
  };
}
