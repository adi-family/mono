import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";

import { DIST_PRIMARY_DIR } from "./adi-instance";

const MIME_TYPES: Record<string, string> = {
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

export interface StaticServerHandle {
  origin: string;
  close(): Promise<void>;
}

/** Pure Node.js static file server for `dist-primary` with SPA fallback. */
export async function startDistStaticServer(
  rootDir = DIST_PRIMARY_DIR,
): Promise<StaticServerHandle> {
  const indexFile = resolve(rootDir, "index.html");
  if (!existsSync(indexFile)) {
    throw new Error(`Missing ${indexFile}. Run \`bun run build:primary\` first.`);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (!rel || rel.endsWith("/")) rel = "index.html";
      const candidate = resolve(rootDir, rel);
      const target =
        candidate.startsWith(rootDir) && !rel.endsWith("/") && existsSync(candidate)
          ? candidate
          : indexFile;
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

  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
