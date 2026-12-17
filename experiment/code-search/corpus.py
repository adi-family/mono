#!/usr/bin/env python3
"""
Stage and index the semantic code-search evaluation sub-corpus.

Copies a fixed set of Rust and TypeScript directories from the adi-family
monorepo into `.corpus/` and runs `adi-mono indexer index` on it so that
parsing, symbol extraction, doc comments, signatures, FTS5, and the default
Candle (jina-embeddings-v2-base-code) vector index all come from the real
`adi-indexer` binary.

Usage:
    python3 experiment/code-search/corpus.py            # stage + index
    python3 experiment/code-search/corpus.py --rebuild  # clean .corpus and rebuild
"""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
CORPUS_DIR = HERE / ".corpus"

# Fixed sub-corpus: ~2,000 symbols across Rust and TypeScript covering
# parsing/indexing, embeddings, process supervision, secrets, port leasing,
# fact graphs, OAuth/channel routers, and Web Components UI.
CORPUS_DIRS: list[str] = [
    # Rust
    "crates/adi-indexer/src",
    "crates/adi-embeddings/src",
    "crates/adi-hive/src",
    "crates/adi-secrets/src",
    "crates/adi-ports-manager/src",
    "crates/adi-facts/src",
    # TypeScript
    "apps/oauth-router/src",
    "apps/channel-router/src",
    "design/elements",
]

ALLOWED_EXTS = {".rs", ".ts", ".tsx"}

# Must match `crates/adi-indexer/src/indexer/mod.rs` exactly.
MAX_BODY_BYTES = 1200


def stage_corpus(rebuild: bool = False) -> int:
    if rebuild and CORPUS_DIR.exists():
        shutil.rmtree(CORPUS_DIR)
    CORPUS_DIR.mkdir(parents=True, exist_ok=True)

    copied = 0
    for rel_dir in CORPUS_DIRS:
        src_dir = REPO_ROOT / rel_dir
        if not src_dir.is_dir():
            raise FileNotFoundError(f"Missing corpus directory: {src_dir}")
        for src_file in sorted(src_dir.rglob("*")):
            if not src_file.is_file():
                continue
            if src_file.suffix not in ALLOWED_EXTS:
                continue
            # Skip generated icon tables that add noise without code semantics.
            if src_file.name.endswith(".gen.ts"):
                continue
            rel_path = src_file.relative_to(REPO_ROOT)
            dst_file = CORPUS_DIR / rel_path
            dst_file.parent.mkdir(parents=True, exist_ok=True)
            if not dst_file.exists() or dst_file.read_bytes() != src_file.read_bytes():
                shutil.copy2(src_file, dst_file)
            copied += 1
    return copied


def run_indexer() -> dict:
    t0 = time.perf_counter()
    proc = subprocess.run(
        ["adi-mono", "indexer", "index", "--path", str(CORPUS_DIR), "--json"],
        capture_output=True,
        text=True,
        check=True,
    )
    elapsed = time.perf_counter() - t0
    info = json.loads(proc.stdout)
    info["wall_seconds"] = round(elapsed, 2)
    return info


def symbol_body(source_bytes: bytes, start_byte: int, end_byte: int) -> str | None:
    """Mirror `symbol_body` in `crates/adi-indexer/src/indexer/mod.rs`."""
    if start_byte < 0 or end_byte > len(source_bytes) or start_byte > end_byte:
        return None
    raw = source_bytes[start_byte:end_byte]
    if len(raw) > MAX_BODY_BYTES:
        cut = MAX_BODY_BYTES
        # Walk back to a valid UTF-8 character boundary.
        while cut > 0 and (raw[cut] & 0xC0) == 0x80:
            cut -= 1
        raw = raw[:cut]
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def build_embed_text(
    name: str,
    kind: str,
    signature: str | None,
    doc_comment: str | None,
    body: str | None,
) -> str:
    """Mirror `build_embed_text` in `crates/adi-indexer/src/indexer/mod.rs`."""
    parts = [f"{kind} {name}"]
    if signature:
        parts.append(signature)
    if doc_comment:
        parts.append(doc_comment)
    declaration = " | ".join(parts)
    if body:
        return f"{declaration} | {body} | {declaration}"
    return declaration


def load_symbols(corpus_dir: Path = CORPUS_DIR) -> list[dict]:
    """Load all indexed symbols and reconstruct exact `adi-indexer` embed texts."""
    db_path = corpus_dir / ".adi" / "tree" / "index.sqlite"
    if not db_path.exists():
        raise FileNotFoundError(
            f"Index not found at {db_path}. Run `python3 experiment/code-search/corpus.py` first."
        )

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    rows = conn.execute(
        """
        SELECT
            s.id,
            s.name,
            s.kind,
            f.path AS file_path,
            f.language,
            s.start_line,
            s.end_line,
            s.start_byte,
            s.end_byte,
            s.signature,
            s.doc_comment,
            s.visibility
        FROM symbols s
        JOIN files f ON f.id = s.file_id
        ORDER BY s.id
        """
    ).fetchall()
    conn.close()

    file_cache: dict[str, bytes] = {}
    symbols: list[dict] = []
    for row in rows:
        rel_path = row["file_path"]
        if rel_path not in file_cache:
            full = corpus_dir / rel_path
            file_cache[rel_path] = full.read_bytes() if full.exists() else b""
        body = symbol_body(file_cache[rel_path], row["start_byte"], row["end_byte"])
        embed_text = build_embed_text(
            name=row["name"],
            kind=row["kind"],
            signature=row["signature"],
            doc_comment=row["doc_comment"],
            body=body,
        )
        symbols.append(
            {
                "id": row["id"],
                "key": f"{rel_path}::{row['name']}@{row['start_line']}",
                "short_key": f"{rel_path}::{row['name']}",
                "name": row["name"],
                "kind": row["kind"],
                "file_path": rel_path,
                "language": row["language"],
                "start_line": row["start_line"],
                "end_line": row["end_line"],
                "signature": row["signature"],
                "doc_comment": row["doc_comment"],
                "visibility": row["visibility"],
                "embed_text": embed_text,
            }
        )
    return symbols


def summarize(symbols: list[dict]) -> dict:
    by_lang: dict[str, int] = {}
    by_kind: dict[str, int] = {}
    files: set[str] = set()
    for s in symbols:
        by_lang[s["language"]] = by_lang.get(s["language"], 0) + 1
        by_kind[s["kind"]] = by_kind.get(s["kind"], 0) + 1
        files.add(s["file_path"])
    return {
        "files": len(files),
        "symbols": len(symbols),
        "by_language": dict(sorted(by_lang.items(), key=lambda kv: -kv[1])),
        "by_kind": dict(sorted(by_kind.items(), key=lambda kv: -kv[1])),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rebuild", action="store_true", help="Delete and rebuild .corpus/")
    args = parser.parse_args()

    print(f"Staging {len(CORPUS_DIRS)} directories into {CORPUS_DIR} ...")
    copied = stage_corpus(rebuild=args.rebuild)
    print(f"Staged {copied} source files.")

    print("Running `adi-mono indexer index` (parses + builds FTS5 + Candle embeddings) ...")
    idx_info = run_indexer()
    print(f"Indexer finished in {idx_info['wall_seconds']}s: {json.dumps(idx_info)}")

    symbols = load_symbols()
    summary = summarize(symbols)
    print("\nCorpus summary:")
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
