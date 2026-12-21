//! Keep the embedded React UI build directory in sync with `cargo build`.
//!
//! `src/main.rs` embeds `../../apps/primary-ui/frontend/dist-primary` with `include_dir!`, which
//! needs the directory to exist at compile time. On a fresh debug checkout it may not have been
//! built yet, so create it empty here — `adi-app` then serves a placeholder until
//! `scripts/primary-ui.sh` populates it. Release builds assert `index.html` exists and
//! precompress compressible assets into `.br` and `.gz` siblings.

use std::io::Write as _;
use std::path::Path;

fn main() {
    // The reported version follows the release tag when one is building us — same rule as
    // `adi-update::BUILT_VERSION`, so `/api/health` and `adi-mono --version` agree.
    println!("cargo:rerun-if-env-changed=ADI_VERSION");

    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let primary = Path::new(&manifest).join("../../apps/primary-ui/frontend/dist-primary");
    std::fs::create_dir_all(&primary).expect("create primary UI build directory");
    emit_rerun(&primary);
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        assert!(
            primary.join("index.html").is_file(),
            "build the primary UI before a release: scripts/primary-ui.sh"
        );
        precompress(&primary);
    }
}

/// Recursively emit `cargo:rerun-if-changed` for `dir` and everything under it.
fn emit_rerun(dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            emit_rerun(&path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}

const COMPRESSIBLE_EXTENSIONS: &[&str] = &[
    "wasm",
    "js",
    "mjs",
    "css",
    "html",
    "json",
    "svg",
    "webmanifest",
    "map",
];

fn precompress(dir: &Path) {
    for path in list_files(dir) {
        let is_compressible = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| COMPRESSIBLE_EXTENSIONS.contains(&ext));
        if !is_compressible {
            continue;
        }
        let Ok(data) = std::fs::read(&path) else {
            continue;
        };
        write_sibling(&path, "br", &brotli_compress(&data));
        write_sibling(&path, "gz", &gzip_compress(&data));
    }
}

fn list_files(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(list_files(&path));
        } else {
            out.push(path);
        }
    }
    out
}

fn write_sibling(path: &Path, suffix: &str, body: &[u8]) {
    let sibling = Path::new(&format!("{}.{suffix}", path.display())).to_path_buf();
    if std::fs::write(&sibling, body).is_err() {
        println!(
            "cargo:warning=failed writing precompressed asset {}",
            sibling.display()
        );
    }
}

fn brotli_compress(data: &[u8]) -> Vec<u8> {
    let params = brotli::enc::BrotliEncoderParams {
        quality: 11,
        lgwin: 24,
        ..Default::default()
    };
    let mut out = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::with_params(&mut out, 4096, &params);
        writer
            .write_all(data)
            .expect("compressing into a Vec cannot fail");
    }
    out
}

fn gzip_compress(data: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    encoder
        .write_all(data)
        .expect("compressing into a Vec cannot fail");
    encoder
        .finish()
        .expect("compressing into a Vec cannot fail")
}
