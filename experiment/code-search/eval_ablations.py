#!/usr/bin/env python3
"""
Retrieval-pipeline ablations on the `adi-family` sub-corpus (4,011 symbols, 40 queries).

Uses the cached corpus embeddings from `eval.py` to test two practical `adi-indexer`
improvements without changing the underlying embedding model:
  1. Test filtering: excluding `#[cfg(test)]` modules, `*_tests.rs` files, and test helpers.
  2. Hybrid RRF: Reciprocal Rank Fusion (k=60) combining vector search + SQLite FTS5-OR.

Usage:
    python3 experiment/code-search/eval_ablations.py
"""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path
from typing import Any

import numpy as np

from corpus import CORPUS_DIR, load_symbols
from eval import (
    MODELS_BY_ID,
    QUERIES_PATH,
    compute_ndcg,
    embed_ollama,
    embed_openai,
    embed_openrouter,
    fts5_search,
    get_or_compute_corpus_vectors,
    is_target_match,
)

HERE = Path(__file__).resolve().parent
OUT_PATH = HERE / "results_ablations.json"


def is_test_symbol(sym: dict, file_test_line: dict[str, int | None]) -> bool:
    """Heuristic matching how `adi-indexer` can identify Rust/TS unit tests."""
    path = sym["file_path"]
    name = sym["name"]
    kind = sym["kind"]

    # Dedicated test files
    if path.endswith("_tests.rs") or path.endswith(".test.ts") or "/tests/" in path:
        return True
    # `mod tests` itself
    if kind == "module" and name in ("tests", "test"):
        return True
    # Any symbol inside `#[cfg(test)]` at the bottom of a Rust file
    cfg_line = file_test_line.get(path)
    if cfg_line is not None and sym["start_line"] >= cfg_line:
        return True
    return False


def detect_cfg_test_lines(symbols: list[dict]) -> dict[str, int | None]:
    """Find the first `#[cfg(test)]` line in each Rust file in `.corpus/`."""
    result: dict[str, int | None] = {}
    for s in symbols:
        path = s["file_path"]
        if path in result:
            continue
        if not path.endswith(".rs"):
            result[path] = None
            continue
        full = CORPUS_DIR / path
        line_no: int | None = None
        if full.exists():
            for idx, line in enumerate(full.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                if "#[cfg(test)]" in line:
                    line_no = idx
                    break
        result[path] = line_no
    return result


def score_ranking(ranked_idxs: list[int], target_idxs: set[int]) -> tuple[float, float, float, float, float, int | None]:
    rels = [1 if idx in target_idxs else 0 for idx in ranked_idxs[:10]]
    first_rank = next((i for i, r in enumerate(rels, 1) if r == 1), None)
    rr = 1.0 / first_rank if first_rank else 0.0
    h1 = 1.0 if first_rank and first_rank <= 1 else 0.0
    h3 = 1.0 if first_rank and first_rank <= 3 else 0.0
    h5 = 1.0 if first_rank and first_rank <= 5 else 0.0
    h10 = 1.0 if first_rank and first_rank <= 10 else 0.0
    ndcg = compute_ndcg(rels, len(target_idxs), k=10)
    return rr, h1, h3, h5, h10, ndcg, first_rank


def rrf_fuse(vec_order: list[int], fts_order: list[int], k: int = 60, fts_weight: float = 0.5) -> list[int]:
    scores: dict[int, float] = {}
    for rank, idx in enumerate(vec_order, 1):
        scores[idx] = scores.get(idx, 0.0) + 1.0 / (k + rank)
    for rank, idx in enumerate(fts_order, 1):
        scores[idx] = scores.get(idx, 0.0) + fts_weight / (k + rank)
    return [idx for idx, _ in sorted(scores.items(), key=lambda kv: -kv[1])]


STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "how", "if",
    "in", "into", "is", "it", "of", "on", "or", "so", "that", "the", "their", "them",
    "they", "this", "to", "using", "when", "whether", "which", "while", "with", "without",
}


def fts5_clean_or(conn: sqlite3.Connection, query: str, limit: int) -> list[int]:
    """Stopword-filtered OR query against `symbols_fts` (fairest lexical retrieval)."""
    import re
    tokens = [t for t in re.findall(r"[A-Za-z0-9_]+", query) if t.lower() not in STOPWORDS and len(t) > 1]
    if not tokens:
        return []
    expr = " OR ".join(f'"{t}"' for t in tokens)
    rows = conn.execute(
        """
        SELECT s.id
        FROM symbols s
        JOIN symbols_fts fts ON fts.rowid = s.id
        WHERE symbols_fts MATCH ?
        ORDER BY rank
        LIMIT ?
        """,
        (expr, limit),
    ).fetchall()
    return [int(r[0]) for r in rows]


def run_ablation_for_model(
    model_id: str,
    symbols: list[dict],
    queries: list[dict],
    test_mask: np.ndarray,
    fts_conn: sqlite3.Connection,
) -> list[dict[str, Any]]:
    spec = MODELS_BY_ID[model_id]
    id_to_idx = {s["id"]: i for i, s in enumerate(symbols)}
    corpus_vecs, _, _ = get_or_compute_corpus_vectors(spec, symbols, fresh=False)

    # Embed all 40 queries once.
    q_texts = [f"{spec.query_prefix}{q['query']}" for q in queries]
    if spec.kind == "ollama":
        q_vecs = embed_ollama(spec.model, q_texts, batch_size=32)
    elif spec.kind == "openai":
        q_vecs = embed_openai(spec.model, q_texts, batch_size=32)
    else:
        q_vecs = embed_openrouter(spec.model, q_texts, batch_size=32)

    sims = q_vecs @ corpus_vecs.T

    # Precompute stopword-filtered FTS5-OR top-50 per query.
    fts_lists: list[list[int]] = []
    for q in queries:
        sids = fts5_clean_or(fts_conn, q["query"], limit=50)
        fts_lists.append([id_to_idx[sid] for sid in sids if sid in id_to_idx])

    variants = [
        ("baseline", False, 0.0),
        ("+ exclude_tests", True, 0.0),
        ("+ hybrid_rrf (w=0.2)", False, 0.2),
        ("+ hybrid_rrf (w=0.2) + exclude_tests", True, 0.2),
        ("+ hybrid_rrf (w=0.5) + exclude_tests", True, 0.5),
    ]

    out: list[dict[str, Any]] = []
    for v_label, excl_tests, fts_w in variants:
        rrs, h1s, h3s, h5s, h10s, ndcgs = [], [], [], [], [], []
        for qi, q in enumerate(queries):
            target_idxs = {i for i, s in enumerate(symbols) if is_target_match(s, q["targets"])}
            row = sims[qi].copy()
            if excl_tests:
                row[test_mask] = -1e9
            top_vec = np.argsort(-row)[:50].tolist()

            if fts_w > 0:
                fts_cand = [i for i in fts_lists[qi] if (not excl_tests or not test_mask[i])]
                ranked = rrf_fuse(top_vec, fts_cand, k=60, fts_weight=fts_w)
            else:
                ranked = top_vec

            rr, h1, h3, h5, h10, ndcg, _ = score_ranking(ranked, target_idxs)
            rrs.append(rr)
            h1s.append(h1)
            h3s.append(h3)
            h5s.append(h5)
            h10s.append(h10)
            ndcgs.append(ndcg)

        n = len(queries)
        out.append(
            {
                "model": spec.id,
                "label": f"{spec.label} [{v_label}]",
                "variant": v_label,
                "mrr10": round(sum(rrs) / n, 4),
                "hit1": round(sum(h1s) / n, 4),
                "hit3": round(sum(h3s) / n, 4),
                "hit5": round(sum(h5s) / n, 4),
                "hit10": round(sum(h10s) / n, 4),
                "ndcg10": round(sum(ndcgs) / n, 4),
            }
        )
    return out


def main() -> int:
    symbols = load_symbols()
    queries = json.loads(QUERIES_PATH.read_text(encoding="utf-8"))["queries"]
    cfg_lines = detect_cfg_test_lines(symbols)
    test_mask = np.array([is_test_symbol(s, cfg_lines) for s in symbols], dtype=bool)
    print(f"Loaded {len(symbols)} symbols ({int(test_mask.sum())} test symbols = {test_mask.mean():.1%}), {len(queries)} queries.\n")

    fts_conn = sqlite3.connect(str(CORPUS_DIR / ".adi" / "tree" / "index.sqlite"))
    all_rows: list[dict[str, Any]] = []
    for mid in [
        "embeddinggemma-prefix",
        "codestral-embed",
        "voyage-code-4",
        "gemini-embedding-001",
        "qwen3-8b-instruct",
        "qwen3-0.6b-instruct",
        "nomic-prefix",
        "openai-large",
    ]:
        rows = run_ablation_for_model(mid, symbols, queries, test_mask, fts_conn)
        all_rows.extend(rows)
    fts_conn.close()

    print("| Model & Variant | MRR@10 | Hit@1 | Hit@3 | Hit@5 | Hit@10 | NDCG@10 |")
    print("|---|---:|---:|---:|---:|---:|---:|")
    for r in all_rows:
        print(
            f"| {r['label']} | **{r['mrr10']:.3f}** | {r['hit1']:.1%} | {r['hit3']:.1%} | "
            f"{r['hit5']:.1%} | {r['hit10']:.1%} | {r['ndcg10']:.3f} |"
        )

    OUT_PATH.write_text(
        json.dumps(
            {
                "total_symbols": len(symbols),
                "test_symbols": int(test_mask.sum()),
                "results": all_rows,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"\nWrote {OUT_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
