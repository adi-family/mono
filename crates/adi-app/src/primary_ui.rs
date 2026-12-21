//! Disk override and path validation for the React control panel UI (`ADI_PRIMARY_UI_DIST`).
//!
//! Serves static assets from the distribution root when present, rejects traversal/hidden/API
//! paths, returns `None` for missing static assets under `/assets/`, and falls back to
//! `index.html` for client-side SPA routes.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub(crate) const DIST_ENV: &str = "ADI_PRIMARY_UI_DIST";

#[derive(Clone, Debug)]
pub(crate) struct PrimaryUi {
    root: PathBuf,
}

#[derive(Debug)]
pub(crate) struct Asset {
    pub(crate) relative: String,
    pub(crate) bytes: Vec<u8>,
}

impl PrimaryUi {
    /// Fail closed at startup if the build has no readable shell or escapes its directory.
    pub(crate) fn open(dir: &Path) -> io::Result<Self> {
        let primary = Self {
            root: dir.canonicalize()?,
        };
        primary.read_relative("index.html").ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "index.html must be a readable file inside the UI distribution",
            )
        })?;
        Ok(primary)
    }

    /// All filesystem work is synchronous; the server calls this on its blocking pool.
    pub(crate) fn read(&self, path: &str) -> Option<Asset> {
        let rel = safe_relative_asset(path)?;
        if !rel.is_empty()
            && let Some(bytes) = self.read_relative(rel)
        {
            return Some(Asset {
                relative: rel.to_string(),
                bytes,
            });
        }
        if rel.starts_with("assets/") {
            return None;
        }
        Some(Asset {
            relative: "index.html".to_string(),
            bytes: self.read_relative("index.html")?,
        })
    }

    fn read_relative(&self, relative: &str) -> Option<Vec<u8>> {
        // Canonicalize every read so a build cannot expose a symlink outside its root.
        let file = self.root.join(relative).canonicalize().ok()?;
        if !file.starts_with(&self.root) || !file.is_file() {
            return None;
        }
        fs::read(file).ok()
    }
}

/// Validates a request path and returns its relative asset path (empty for `/`), or `None` for
/// `/api/*`, traversal, hidden segments, null bytes, backslashes, or double slashes.
pub(crate) fn safe_relative_asset(path: &str) -> Option<&str> {
    if path == "/" {
        return Some("");
    }
    let relative = path.strip_prefix('/')?;
    if relative.starts_with("api/") || relative == "api" {
        return None;
    }
    if relative.contains(['\\', '\0']) {
        return None;
    }
    let trimmed = relative.strip_suffix('/').unwrap_or(relative);
    if trimmed.is_empty()
        || trimmed
            .split('/')
            .any(|segment| segment.is_empty() || segment.starts_with('.'))
    {
        return None;
    }
    Some(trimmed)
}

/// Maps a request path to its embedded relative file path, or `"index.html"` for SPA document
/// routes. Returns `None` for unsafe paths or `/api/*`.
#[cfg(test)]
pub(crate) fn relative_path(path: &str) -> Option<&str> {
    let rel = safe_relative_asset(path)?;
    if rel.is_empty() || rel == "index.html" {
        return Some("index.html");
    }
    if rel.starts_with("assets/") || matches!(rel, "sw.js" | "manifest.webmanifest" | "favicon.ico")
    {
        return Some(rel);
    }
    Some("index.html")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    struct Build(PathBuf);

    impl Build {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "adi-primary-ui-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            fs::create_dir_all(&root).unwrap();
            let build = Self(root);
            build.write("index.html", b"<html>primary UI</html>");
            build
        }

        fn write(&self, relative: &str, bytes: &[u8]) {
            let file = self.0.join(relative);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, bytes).unwrap();
        }

        fn ui(&self) -> PrimaryUi {
            PrimaryUi::open(&self.0).unwrap()
        }
    }

    impl Drop for Build {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn spa_routes_receive_index_html() {
        let build = Build::new();
        let ui = build.ui();
        for path in [
            "/",
            "/index.html",
            "/chats",
            "/chats/1797479361420-0001",
            "/settings",
            "/settings/channels",
            "/settings/hive",
            "/settings/workflows",
            "/settings/llm-traffic",
            "/settings/projects",
            "/settings/tools",
            "/settings/database",
            "/settings/mesh",
            "/settings/ports",
            "/settings/usage-events",
            "/live-graph",
            "/setup",
            "/extended/settings",
            "/apps",
            "/tasks",
            "/knowledge",
            "/analytics",
            "/events",
            "/files/projects/demo/config.toml",
            "/marketplace/adi/reviewer",
        ] {
            let asset = ui.read(path).unwrap_or_else(|| panic!("missing {path}"));
            assert_eq!(asset.relative, "index.html", "{path}");
            assert_eq!(asset.bytes, b"<html>primary UI</html>", "{path}");
        }
    }

    #[test]
    fn existing_assets_and_pwa_files_are_served_directly() {
        let build = Build::new();
        build.write("assets/primary-abc123.js", b"primary script");
        build.write("sw.js", b"service worker");
        build.write("manifest.webmanifest", b"{}");
        let ui = build.ui();

        let asset = ui.read("/assets/primary-abc123.js").unwrap();
        assert_eq!(asset.relative, "assets/primary-abc123.js");
        assert_eq!(asset.bytes, b"primary script");

        let sw = ui.read("/sw.js").unwrap();
        assert_eq!(sw.relative, "sw.js");
        assert_eq!(sw.bytes, b"service worker");

        let manifest = ui.read("/manifest.webmanifest").unwrap();
        assert_eq!(manifest.relative, "manifest.webmanifest");

        assert!(ui.read("/assets/missing-chunk.js").is_none());
    }

    #[test]
    fn api_and_unsafe_paths_are_rejected() {
        let build = Build::new();
        build.write("assets/primary.js", b"safe");
        build.write(".secret", b"hidden");
        let ui = build.ui();
        for path in [
            "/api",
            "/api/health",
            "/../index.html",
            "/assets/../index.html",
            "/assets/./primary.js",
            "//index.html",
            "/assets//primary.js",
            "/settings//",
            "/settings/../index.html",
            "/settings/.hidden",
            "/assets\\..\\index.html",
            "/.secret",
            "/assets/\0primary.js",
            "index.html",
        ] {
            assert!(ui.read(path).is_none(), "must reject {path:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_may_reference_build_files_but_never_escape_the_root() {
        use std::os::unix::fs::symlink;

        let build = Build::new();
        let outside = Build::new();
        build.write("assets/primary.js", b"safe");
        outside.write("secret.js", b"must stay private");
        symlink("primary.js", build.0.join("assets/alias.js")).unwrap();
        symlink(
            outside.0.join("secret.js"),
            build.0.join("assets/escape.js"),
        )
        .unwrap();
        symlink(&outside.0, build.0.join("assets/outside")).unwrap();
        let ui = build.ui();
        assert_eq!(ui.read("/assets/alias.js").unwrap().bytes, b"safe");
        assert!(ui.read("/assets/escape.js").is_none());
        assert!(ui.read("/assets/outside/secret.js").is_none());

        fs::remove_file(build.0.join("index.html")).unwrap();
        symlink(outside.0.join("index.html"), build.0.join("index.html")).unwrap();
        assert!(PrimaryUi::open(&build.0).is_err());
        assert!(ui.read("/").is_none());
    }
}
