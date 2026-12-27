import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateIcons } from "./gen-icons";

type BrowserTarget = "chrome" | "firefox" | "safari";

const ROOT = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(ROOT, "../..");
const DIST = join(ROOT, "dist");

const HOST_PERMISSIONS = [
  "https://*.adi/*",
  "http://*.adi/*",
  "https://*.adi-dev/*",
  "http://*.adi-dev/*",
  "http://127.0.0.1/*",
  "http://localhost/*",
];

const ICONS = {
  "16": "icons/icon-16.png",
  "32": "icons/icon-32.png",
  "48": "icons/icon-48.png",
  "128": "icons/icon-128.png",
};

const EXTENSION_VERSION = (() => {
  const raw = (process.env.ADI_VERSION ?? "").trim().replace(/^v/, "");
  return /^\d+\.\d+\.\d+$/.test(raw) ? raw : "1.0.0";
})();

function buildManifest(target: BrowserTarget): Record<string, unknown> {
  const base: Record<string, unknown> = {
    manifest_version: 3,
    name: "ADI Capture",
    version: EXTENSION_VERSION,
    description:
      "Select any element or drag a portion of a page to screenshot, then create an ADI task, copy it, or send it to chat.",
    icons: ICONS,
    permissions: ["activeTab", "scripting", "storage", "contextMenus", "clipboardWrite"],
    host_permissions: HOST_PERMISSIONS,
    action: {
      default_title: "ADI Capture",
      default_popup: "popup.html",
      default_icon: ICONS,
    },
    commands: {
      "start-capture": {
        suggested_key: {
          default: "Alt+Shift+E",
          mac: "Alt+Shift+E",
        },
        description: "Select an element on the page to screenshot for ADI",
      },
      "start-area-capture": {
        suggested_key: {
          default: "Alt+Shift+A",
          mac: "Alt+Shift+A",
        },
        description: "Select an area of the page to screenshot for ADI",
      },
    },
  };

  if (target === "chrome") {
    base.background = { service_worker: "background.js" };
  } else if (target === "firefox") {
    base.background = { scripts: ["background.js"] };
    base.browser_specific_settings = {
      gecko: {
        id: "capture@withadi.dev",
        strict_min_version: "121.0",
      },
    };
  } else if (target === "safari") {
    base.background = { scripts: ["background.js"], persistent: false };
  }

  return base;
}

async function bundleIife(entry: string, outFile: string): Promise<void> {
  const res = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "iife",
    minify: false,
    sourcemap: "none",
  });
  if (!res.success) {
    const details = res.logs.map((l) => l.message).join("\n");
    throw new Error(`Failed to bundle ${entry}:\n${details}`);
  }
  const text = await res.outputs[0].text();
  writeFileSync(outFile, text, "utf8");
}

async function main() {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  const sharedIconsDir = join(DIST, "_icons");
  generateIcons(sharedIconsDir);

  const sharedBundlesDir = join(DIST, "_bundles");
  mkdirSync(sharedBundlesDir, { recursive: true });

  await Promise.all([
    bundleIife(join(ROOT, "src/extension/background.ts"), join(sharedBundlesDir, "background.js")),
    bundleIife(join(ROOT, "src/extension/content.ts"), join(sharedBundlesDir, "content.js")),
    bundleIife(join(ROOT, "src/extension/popup.ts"), join(sharedBundlesDir, "popup.js")),
  ]);

  const targets: BrowserTarget[] = ["chrome", "firefox", "safari"];
  for (const target of targets) {
    const targetDir = join(DIST, target);
    mkdirSync(targetDir, { recursive: true });
    cpSync(sharedIconsDir, join(targetDir, "icons"), { recursive: true });
    cpSync(join(sharedBundlesDir, "background.js"), join(targetDir, "background.js"));
    cpSync(join(sharedBundlesDir, "content.js"), join(targetDir, "content.js"));
    cpSync(join(sharedBundlesDir, "popup.js"), join(targetDir, "popup.js"));
    cpSync(join(ROOT, "src/extension/popup.html"), join(targetDir, "popup.html"));
    writeFileSync(
      join(targetDir, "manifest.json"),
      JSON.stringify(buildManifest(target), null, 2) + "\n",
      "utf8",
    );
  }

  // Build the standalone overlay bundle for ADI.app (WKWebView) and primary-ui.
  const appDist = join(DIST, "app");
  mkdirSync(appDist, { recursive: true });
  const appOverlayPath = join(appDist, "capture-overlay.js");
  await bundleIife(join(ROOT, "src/app/capture-overlay.ts"), appOverlayPath);

  // Sync the built overlay into macOS app resources and primary-ui public assets so both surfaces
  // ship the exact same element picker and chat delivery modal.
  const macResources = join(REPO_ROOT, "apps/macos/Resources");
  mkdirSync(macResources, { recursive: true });
  cpSync(appOverlayPath, join(macResources, "capture-overlay.js"));

  const primaryUiPublic = join(REPO_ROOT, "apps/primary-ui/frontend/public");
  mkdirSync(primaryUiPublic, { recursive: true });
  cpSync(appOverlayPath, join(primaryUiPublic, "capture-overlay.js"));

  rmSync(sharedIconsDir, { recursive: true, force: true });
  rmSync(sharedBundlesDir, { recursive: true, force: true });

  console.log("Built ADI Capture targets:");
  console.log(`  chrome:  ${join(DIST, "chrome")}`);
  console.log(`  firefox: ${join(DIST, "firefox")}`);
  console.log(`  safari:  ${join(DIST, "safari")}`);
  console.log(`  app:     ${appOverlayPath}`);
}

await main();
