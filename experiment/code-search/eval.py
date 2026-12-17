#!/usr/bin/env python3
"""
Semantic code search evaluation harness for `adi-indexer`.

Evaluates retrieval quality, cosine score calibration, and latency across:
  - Lexical baselines: SQLite FTS5 (`adi-indexer`'s `symbols_fts`), both strict AND and relaxed OR
  - Built-in local model: Candle `jinaai/jina-embeddings-v2-base-code` (end-to-end via `adi-mono indexer search`)
  - Local Ollama models: `nomic-embed-text`, `embeddinggemma`, `mxbai-embed-large`,
    `qwen3-embedding:0.6b`, `bge-m3` (plus task-prefix variants where applicable)
  - Hosted OpenAI models: `text-embedding-3-small`, `text-embedding-3-large`

Usage:
    python3 experiment/code-search/eval.py                          # run all models
    python3 experiment/code-search/eval.py --models fts5 candle     # run a subset
    python3 experiment/code-search/eval.py --fresh                  # ignore cached embeddings
    python3 experiment/code-search/eval.py --list-models            # list available model IDs
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from corpus import CORPUS_DIR, load_symbols

HERE = Path(__file__).resolve().parent
CACHE_DIR = HERE / ".cache"
QUERIES_PATH = HERE / "queries.json"
RESULTS_PATH = HERE / "results.json"

OLLAMA_HOST = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
OPENAI_BASE = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com").rstrip("/")
OPENROUTER_BASE = os.environ.get("OPENROUTER_BASE_URL", "https://openrouter.ai/api").rstrip("/")


@dataclass(frozen=True)
class ModelSpec:
    id: str
    label: str
    kind: str  # "fts5", "fts5_or", "candle", "ollama", "openai"
    model: str
    doc_prefix: str = ""
    query_prefix: str = ""
    batch_size: int = 32
    notes: str = ""


MODELS: list[ModelSpec] = [
    ModelSpec(
        id="fts5",
        label="SQLite FTS5 (adi-indexer strict)",
        kind="fts5",
        model="fts5",
        notes="Lexical baseline: exact `symbols_fts MATCH ?` behavior",
    ),
    ModelSpec(
        id="fts5-or",
        label="SQLite FTS5 (OR-tokenized)",
        kind="fts5_or",
        model="fts5-or",
        notes="Lexical baseline with natural-language tokens joined by OR",
    ),
    ModelSpec(
        id="candle",
        label="jina-v2-base-code (candle)",
        kind="candle",
        model="jinaai/jina-embeddings-v2-base-code",
        notes="Current adi-indexer default (end-to-end via `adi-mono indexer search`)",
    ),
    ModelSpec(
        id="nomic",
        label="nomic-embed-text (ollama, raw)",
        kind="ollama",
        model="nomic-embed-text",
        batch_size=32,
        notes="Local 768d, raw text (matches current adi-embeddings)",
    ),
    ModelSpec(
        id="nomic-prefix",
        label="nomic-embed-text (ollama, prefixed)",
        kind="ollama",
        model="nomic-embed-text",
        doc_prefix="search_document: ",
        query_prefix="search_query: ",
        batch_size=32,
        notes="Local 768d with official search_document/search_query prefixes",
    ),
    ModelSpec(
        id="embeddinggemma",
        label="embeddinggemma (ollama, raw)",
        kind="ollama",
        model="embeddinggemma",
        batch_size=32,
        notes="Local 768d Gemma-3 derived, raw text",
    ),
    ModelSpec(
        id="embeddinggemma-prefix",
        label="embeddinggemma (ollama, code prefix)",
        kind="ollama",
        model="embeddinggemma",
        doc_prefix="title: none | text: ",
        query_prefix="task: code retrieval | query: ",
        batch_size=32,
        notes="Local 768d with official code-retrieval prompt prefixes",
    ),
    ModelSpec(
        id="mxbai",
        label="mxbai-embed-large (ollama, raw)",
        kind="ollama",
        model="mxbai-embed-large",
        batch_size=32,
        notes="Local 1024d (512-token context, truncated)",
    ),
    ModelSpec(
        id="bge-m3",
        label="bge-m3 (ollama, raw)",
        kind="ollama",
        model="bge-m3",
        batch_size=16,
        notes="Local 1024d multilingual/long-context (8192 tokens)",
    ),
    ModelSpec(
        id="qwen3-0.6b",
        label="qwen3-embedding:0.6b (ollama, raw)",
        kind="ollama",
        model="qwen3-embedding:0.6b",
        batch_size=16,
        notes="Local 1024d Qwen3-Embedding 0.6B, raw text",
    ),
    ModelSpec(
        id="qwen3-0.6b-instruct",
        label="qwen3-embedding:0.6b (ollama, instruct)",
        kind="ollama",
        model="qwen3-embedding:0.6b",
        query_prefix=(
            "Instruct: Given a natural language code search query, "
            "retrieve relevant code symbols that implement or answer the query\nQuery: "
        ),
        batch_size=16,
        notes="Local 1024d Qwen3-Embedding 0.6B with code-search query instruction",
    ),
    ModelSpec(
        id="openai-small",
        label="text-embedding-3-small (openai)",
        kind="openai",
        model="text-embedding-3-small",
        batch_size=64,
        notes="Hosted 1536d OpenAI",
    ),
    ModelSpec(
        id="openai-large",
        label="text-embedding-3-large (openai)",
        kind="openai",
        model="text-embedding-3-large",
        batch_size=64,
        notes="Hosted 3072d OpenAI",
    ),
    ModelSpec(
        id="codestral-embed",
        label="codestral-embed-2505 (openrouter)",
        kind="openrouter",
        model="mistralai/codestral-embed-2505",
        batch_size=64,
        notes="Hosted Mistral dedicated code embedding model via OpenRouter",
    ),
    ModelSpec(
        id="voyage-code-4",
        label="voyage-code-4 (openrouter)",
        kind="openrouter",
        model="mongodb/voyage-code-4",
        batch_size=64,
        notes="Hosted Voyage AI dedicated code embedding model via OpenRouter",
    ),
    ModelSpec(
        id="gemini-embedding-001",
        label="gemini-embedding-001 (openrouter)",
        kind="openrouter",
        model="google/gemini-embedding-001",
        batch_size=64,
        notes="Hosted Google Gemini cloud embedding flagship via OpenRouter",
    ),
    ModelSpec(
        id="qwen3-8b-instruct",
        label="qwen3-embedding-8b (openrouter, instruct)",
        kind="openrouter",
        model="qwen/qwen3-embedding-8b",
        query_prefix=(
            "Instruct: Given a natural language code search query, "
            "retrieve relevant code symbols that implement or answer the query\nQuery: "
        ),
        batch_size=64,
        notes="Hosted Qwen3-Embedding 8B with code-search query instruction via OpenRouter",
    ),
]

MODELS_BY_ID = {m.id: m for m in MODELS}


# ---------------------------------------------------------------------------
# Helpers: API keys, HTTP, caching
# ---------------------------------------------------------------------------


_OPENAI_KEY_CACHE: str | None = None
_OPENROUTER_KEY_CACHE: str | None = None


def get_openrouter_key() -> str:
    global _OPENROUTER_KEY_CACHE
    if _OPENROUTER_KEY_CACHE:
        return _OPENROUTER_KEY_CACHE
    env_key = os.environ.get("OPENROUTER_API_KEY")
    if env_key:
        _OPENROUTER_KEY_CACHE = env_key.strip()
        return _OPENROUTER_KEY_CACHE
    try:
        out = subprocess.check_output(
            ["adi-mono", "secrets", "read", "OPENROUTER_API_KEY"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            _OPENROUTER_KEY_CACHE = out
            return _OPENROUTER_KEY_CACHE
    except Exception:
        pass
    raise RuntimeError(
        "No OpenRouter API key found. Set OPENROUTER_API_KEY or store OPENROUTER_API_KEY in adi-mono secrets."
    )


def get_openai_key() -> str:
    global _OPENAI_KEY_CACHE
    if _OPENAI_KEY_CACHE:
        return _OPENAI_KEY_CACHE
    env_key = os.environ.get("OPENAI_API_KEY") or os.environ.get("VOICE_AGENT_OPENAI_API_KEY")
    if env_key:
        _OPENAI_KEY_CACHE = env_key.strip()
        return _OPENAI_KEY_CACHE
    try:
        out = subprocess.check_output(
            ["adi-mono", "secrets", "read", "VOICE_AGENT_OPENAI_API_KEY"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            _OPENAI_KEY_CACHE = out
            return _OPENAI_KEY_CACHE
    except Exception:
        pass
    raise RuntimeError(
        "No OpenAI API key found. Set OPENAI_API_KEY or store VOICE_AGENT_OPENAI_API_KEY in adi-mono secrets."
    )


def http_post_json(url: str, payload: dict[str, Any], headers: dict[str, str], timeout: int = 300) -> dict:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="replace")
            if e.code in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(1.5 * (attempt + 1))
                continue
            raise RuntimeError(f"HTTP {e.code} from {url}: {body[:400]}") from e
        except urllib.error.URLError as e:
            if attempt < 3:
                time.sleep(1.5 * (attempt + 1))
                continue
            raise RuntimeError(f"Network error calling {url}: {e}") from e
    raise RuntimeError(f"Failed calling {url} after retries")


def embed_ollama(model: str, texts: list[str], batch_size: int) -> np.ndarray:
    vectors: list[list[float]] = []
    url = f"{OLLAMA_HOST}/api/embed"
    for start in range(0, len(texts), batch_size):
        batch = texts[start : start + batch_size]
        resp = http_post_json(
            url,
            {"model": model, "input": batch, "truncate": True},
            headers={},
            timeout=600,
        )
        embs = resp.get("embeddings")
        if not embs or len(embs) != len(batch):
            raise RuntimeError(f"Ollama returned {len(embs or [])} embeddings for batch of {len(batch)}")
        vectors.extend(embs)
    arr = np.asarray(vectors, dtype=np.float32)
    return l2_normalize(arr)


def embed_openai(model: str, texts: list[str], batch_size: int) -> np.ndarray:
    api_key = get_openai_key()
    url = f"{OPENAI_BASE}/v1/embeddings"
    headers = {"Authorization": f"Bearer {api_key}"}
    vectors: list[list[float]] = []
    for start in range(0, len(texts), batch_size):
        batch = [t if t.strip() else " " for t in texts[start : start + batch_size]]
        resp = http_post_json(
            url,
            {"model": model, "input": batch},
            headers=headers,
            timeout=120,
        )
        items = sorted(resp["data"], key=lambda x: x["index"])
        vectors.extend([item["embedding"] for item in items])
    arr = np.asarray(vectors, dtype=np.float32)
    return l2_normalize(arr)


def embed_openrouter(model: str, texts: list[str], batch_size: int) -> np.ndarray:
    api_key = get_openrouter_key()
    url = f"{OPENROUTER_BASE}/v1/embeddings"
    headers = {"Authorization": f"Bearer {api_key}"}
    vectors: list[list[float]] = []
    for start in range(0, len(texts), batch_size):
        batch = [t[:4000] if t.strip() else " " for t in texts[start : start + batch_size]]
        resp = http_post_json(
            url,
            {"model": model, "input": batch},
            headers=headers,
            timeout=180,
        )
        items = sorted(resp["data"], key=lambda x: x["index"])
        vectors.extend([item["embedding"] for item in items])
    arr = np.asarray(vectors, dtype=np.float32)
    return l2_normalize(arr)


def l2_normalize(arr: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms = np.where(norms == 0, 1.0, norms)
    return arr / norms


def corpus_fingerprint(symbols: list[dict], doc_prefix: str) -> str:
    h = hashlib.sha256()
    h.update(doc_prefix.encode("utf-8"))
    for s in symbols:
        h.update(f"{s['id']}:{s['embed_text']}\n".encode("utf-8"))
    return h.hexdigest()[:16]


def get_or_compute_corpus_vectors(
    spec: ModelSpec,
    symbols: list[dict],
    fresh: bool = False,
) -> tuple[np.ndarray, float, bool]:
    """Return (normalized_vectors, embed_seconds, was_cached)."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    # Models that share the exact same underlying model + doc_prefix can share corpus cache!
    cache_key = hashlib.sha256(f"{spec.kind}:{spec.model}:{spec.doc_prefix}".encode()).hexdigest()[:12]
    safe_name = re.sub(r"[^a-zA-Z0-9_.-]+", "_", f"{spec.kind}_{spec.model}_{cache_key}")
    cache_file = CACHE_DIR / f"{safe_name}.npz"
    fp = corpus_fingerprint(symbols, spec.doc_prefix)

    if not fresh and cache_file.exists():
        data = np.load(cache_file, allow_pickle=False)
        if str(data["fingerprint"]) == fp and len(data["vectors"]) == len(symbols):
            return data["vectors"], float(data["embed_seconds"]), True

    texts = [f"{spec.doc_prefix}{s['embed_text']}" for s in symbols]
    t0 = time.perf_counter()
    if spec.kind == "ollama":
        vecs = embed_ollama(spec.model, texts, spec.batch_size)
    elif spec.kind == "openai":
        vecs = embed_openai(spec.model, texts, spec.batch_size)
    elif spec.kind == "openrouter":
        vecs = embed_openrouter(spec.model, texts, spec.batch_size)
    else:
        raise ValueError(f"Unsupported vector model kind: {spec.kind}")
    elapsed = time.perf_counter() - t0

    np.savez(
        cache_file,
        vectors=vecs,
        fingerprint=fp,
        embed_seconds=np.float64(elapsed),
    )
    return vecs, elapsed, False


# ---------------------------------------------------------------------------
# Search backends
# ---------------------------------------------------------------------------


def fts5_search(conn: sqlite3.Connection, query: str, limit: int, or_mode: bool) -> list[tuple[int, float]]:
    """Query `symbols_fts` exactly like `adi-indexer` (or with OR-tokenized terms)."""
    tokens = re.findall(r"[A-Za-z0-9_]+", query)
    if not tokens:
        return []
    if or_mode:
        match_expr = " OR ".join(f'"{t}"' for t in tokens)
    else:
        # Mirror `adi-indexer`: raw query string; fall back to quoted tokens if FTS syntax errors.
        match_expr = query
    try:
        rows = conn.execute(
            """
            SELECT s.id, bm25(symbols_fts) AS score
            FROM symbols s
            JOIN symbols_fts fts ON fts.rowid = s.id
            WHERE symbols_fts MATCH ?
            ORDER BY rank
            LIMIT ?
            """,
            (match_expr, limit),
        ).fetchall()
    except sqlite3.OperationalError:
        safe_expr = " ".join(f'"{t}"' for t in tokens)
        rows = conn.execute(
            """
            SELECT s.id, bm25(symbols_fts) AS score
            FROM symbols s
            JOIN symbols_fts fts ON fts.rowid = s.id
            WHERE symbols_fts MATCH ?
            ORDER BY rank
            LIMIT ?
            """,
            (safe_expr, limit),
        ).fetchall()
    # SQLite bm25() returns negative scores where more negative = better; negate for display.
    return [(int(r[0]), float(-r[1])) for r in rows]


def candle_cli_search(query: str, limit: int) -> tuple[list[tuple[int, float]], float]:
    """Run real `adi-mono indexer search` against `.corpus` and return ([(symbol_id, score)], ms)."""
    t0 = time.perf_counter()
    proc = subprocess.run(
        [
            "adi-mono",
            "indexer",
            "search",
            query,
            "--limit",
            str(limit),
            "--path",
            str(CORPUS_DIR),
            "--json",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    ms = (time.perf_counter() - t0) * 1000.0
    items = json.loads(proc.stdout)
    results = [(int(item["symbol"]["id"]), float(item["score"])) for item in items]
    return results, ms


# ---------------------------------------------------------------------------
# Matching & metrics
# ---------------------------------------------------------------------------


def is_target_match(symbol: dict, targets: list[dict]) -> bool:
    """A golden target specifies `file` (exact relative path) and `name` (exact symbol name)."""
    for t in targets:
        if symbol["file_path"] == t["file"] and symbol["name"] == t["name"]:
            if "kind" in t and symbol["kind"] != t["kind"]:
                continue
            return True
    return False


def compute_ndcg(relevances: list[int], total_relevant: int, k: int = 10) -> float:
    if total_relevant == 0:
        return 0.0
    dcg = 0.0
    for i, rel in enumerate(relevances[:k]):
        if rel > 0:
            dcg += rel / math.log2(i + 2)
    ideal_count = min(total_relevant, k)
    idcg = sum(1.0 / math.log2(i + 2) for i in range(ideal_count))
    return dcg / idcg if idcg > 0 else 0.0


def evaluate_model(
    spec: ModelSpec,
    symbols: list[dict],
    queries: list[dict],
    fresh: bool = False,
) -> dict[str, Any]:
    id_to_sym = {s["id"]: s for s in symbols}
    id_to_idx = {s["id"]: i for i, s in enumerate(symbols)}

    # Pre-resolve golden target indices for each query and verify every target exists!
    query_target_idxs: list[set[int]] = []
    for q in queries:
        matched_idxs = {i for i, s in enumerate(symbols) if is_target_match(s, q["targets"])}
        if not matched_idxs:
            raise ValueError(f"Query {q['id']} matched 0 symbols in corpus! Targets: {q['targets']}")
        query_target_idxs.append(matched_idxs)

    index_seconds: float | None = None
    dimensions: int | None = None
    corpus_vecs: np.ndarray | None = None
    fts_conn: sqlite3.Connection | None = None

    if spec.kind in ("ollama", "openai", "openrouter"):
        corpus_vecs, index_seconds, cached = get_or_compute_corpus_vectors(spec, symbols, fresh=fresh)
        dimensions = int(corpus_vecs.shape[1])
        tag = "cached" if cached else f"{index_seconds:.1f}s"
        print(f"  [{spec.id}] corpus {len(symbols)} × {dimensions}d ({tag})")
    elif spec.kind == "candle":
        dimensions = 768
        print(f"  [{spec.id}] querying live adi-mono indexer (.corpus)")
    elif spec.kind in ("fts5", "fts5_or"):
        fts_conn = sqlite3.connect(str(CORPUS_DIR / ".adi" / "tree" / "index.sqlite"))
        print(f"  [{spec.id}] querying SQLite symbols_fts")

    query_latencies_ms: list[float] = []
    per_query_results: list[dict[str, Any]] = []
    rel_scores_all: list[float] = []
    nonrel_scores_all: list[float] = []
    all_scores_sample: list[float] = []

    for q, target_idxs in zip(queries, query_target_idxs):
        q_text = q["query"]
        if spec.kind in ("ollama", "openai", "openrouter"):
            assert corpus_vecs is not None
            prefixed_q = f"{spec.query_prefix}{q_text}"
            t0 = time.perf_counter()
            if spec.kind == "ollama":
                q_vec = embed_ollama(spec.model, [prefixed_q], batch_size=1)[0]
            elif spec.kind == "openai":
                q_vec = embed_openai(spec.model, [prefixed_q], batch_size=1)[0]
            else:
                q_vec = embed_openrouter(spec.model, [prefixed_q], batch_size=1)[0]
            scores = corpus_vecs @ q_vec
            top_idxs = np.argsort(-scores)[:10]
            latency_ms = (time.perf_counter() - t0) * 1000.0
            ranked = [(symbols[int(i)]["id"], float(scores[int(i)])) for i in top_idxs]

            # Calibration statistics across the full corpus for this query.
            mask = np.zeros(len(symbols), dtype=bool)
            for ti in target_idxs:
                mask[ti] = True
            rel_scores_all.extend(scores[mask].tolist())
            nonrel_scores_all.append(float(np.mean(scores[~mask])))
            all_scores_sample.extend(scores[::20].tolist())
        elif spec.kind == "candle":
            ranked, latency_ms = candle_cli_search(q_text, limit=10)
        elif spec.kind in ("fts5", "fts5_or"):
            assert fts_conn is not None
            t0 = time.perf_counter()
            ranked = fts5_search(fts_conn, q_text, limit=10, or_mode=(spec.kind == "fts5_or"))
            latency_ms = (time.perf_counter() - t0) * 1000.0
        else:
            raise ValueError(spec.kind)

        query_latencies_ms.append(latency_ms)

        # Compute per-query retrieval metrics.
        relevances = [1 if id_to_idx.get(sym_id) in target_idxs else 0 for sym_id, _ in ranked]
        first_hit_rank: int | None = None
        for rank_idx, rel in enumerate(relevances, start=1):
            if rel == 1:
                first_hit_rank = rank_idx
                break

        rr = (1.0 / first_hit_rank) if first_hit_rank is not None else 0.0
        hit1 = 1.0 if (first_hit_rank is not None and first_hit_rank <= 1) else 0.0
        hit5 = 1.0 if (first_hit_rank is not None and first_hit_rank <= 5) else 0.0
        hit10 = 1.0 if (first_hit_rank is not None and first_hit_rank <= 10) else 0.0
        found_targets = sum(relevances[:10])
        full_recall10 = found_targets / len(target_idxs)
        ndcg10 = compute_ndcg(relevances, len(target_idxs), k=10)

        per_query_results.append(
            {
                "id": q["id"],
                "category": q["category"],
                "query": q_text,
                "first_hit_rank": first_hit_rank,
                "rr": round(rr, 4),
                "hit1": hit1,
                "hit5": hit5,
                "hit10": hit10,
                "full_recall10": round(full_recall10, 4),
                "ndcg10": round(ndcg10, 4),
                "latency_ms": round(latency_ms, 1),
                "top5": [
                    {
                        "symbol": id_to_sym[sid]["short_key"],
                        "kind": id_to_sym[sid]["kind"],
                        "score": round(sc, 4),
                        "hit": id_to_idx.get(sid) in target_idxs,
                    }
                    for sid, sc in ranked[:5]
                    if sid in id_to_sym
                ],
            }
        )

    if fts_conn is not None:
        fts_conn.close()

    n = len(per_query_results)
    categories = sorted({r["category"] for r in per_query_results})
    by_category = {}
    for cat in categories:
        sub = [r for r in per_query_results if r["category"] == cat]
        by_category[cat] = {
            "count": len(sub),
            "mrr10": round(sum(r["rr"] for r in sub) / len(sub), 4),
            "hit1": round(sum(r["hit1"] for r in sub) / len(sub), 4),
            "hit5": round(sum(r["hit5"] for r in sub) / len(sub), 4),
            "hit10": round(sum(r["hit10"] for r in sub) / len(sub), 4),
            "ndcg10": round(sum(r["ndcg10"] for r in sub) / len(sub), 4),
        }

    calibration = None
    if rel_scores_all and nonrel_scores_all:
        rel_mean = float(np.mean(rel_scores_all))
        nonrel_mean = float(np.mean(nonrel_scores_all))
        sample_arr = np.asarray(all_scores_sample)
        calibration = {
            "rel_mean": round(rel_mean, 4),
            "nonrel_mean": round(nonrel_mean, 4),
            "separation": round(rel_mean - nonrel_mean, 4),
            "p05": round(float(np.percentile(sample_arr, 5)), 4),
            "median": round(float(np.median(sample_arr)), 4),
            "p95": round(float(np.percentile(sample_arr, 95)), 4),
        }

    lat_arr = np.asarray(query_latencies_ms)
    return {
        "id": spec.id,
        "label": spec.label,
        "kind": spec.kind,
        "model": spec.model,
        "dimensions": dimensions,
        "notes": spec.notes,
        "metrics": {
            "mrr10": round(sum(r["rr"] for r in per_query_results) / n, 4),
            "hit1": round(sum(r["hit1"] for r in per_query_results) / n, 4),
            "hit5": round(sum(r["hit5"] for r in per_query_results) / n, 4),
            "hit10": round(sum(r["hit10"] for r in per_query_results) / n, 4),
            "full_recall10": round(sum(r["full_recall10"] for r in per_query_results) / n, 4),
            "ndcg10": round(sum(r["ndcg10"] for r in per_query_results) / n, 4),
        },
        "calibration": calibration,
        "performance": {
            "index_seconds": round(index_seconds, 2) if index_seconds is not None else None,
            "symbols_per_sec": (
                round(len(symbols) / index_seconds, 1)
                if (index_seconds is not None and index_seconds > 0)
                else None
            ),
            "query_p50_ms": round(float(np.median(lat_arr)), 1),
            "query_p95_ms": round(float(np.percentile(lat_arr, 95)), 1),
        },
        "by_category": by_category,
        "queries": per_query_results,
    }


def print_summary_table(results: list[dict[str, Any]]) -> None:
    ordered = sorted(results, key=lambda r: -r["metrics"]["mrr10"])
    print("\n## Summary (sorted by MRR@10)\n")
    header = (
        "| Model | Dims | MRR@10 | Hit@1 | Hit@5 | Hit@10 | NDCG@10 | Sep (Δcos) | Index (s) | Query p50 |"
    )
    sep = "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"
    print(header)
    print(sep)
    for r in ordered:
        m = r["metrics"]
        p = r["performance"]
        cal = r["calibration"]
        dims = str(r["dimensions"]) if r["dimensions"] else "—"
        delta = f"+{cal['separation']:.3f}" if cal else "—"
        idx_s = f"{p['index_seconds']:.1f}s" if p["index_seconds"] is not None else "—"
        q_ms = f"{p['query_p50_ms']:.0f}ms"
        print(
            f"| {r['label']} | {dims} | **{m['mrr10']:.3f}** | {m['hit1']:.0%} | "
            f"{m['hit5']:.0%} | {m['hit10']:.0%} | {m['ndcg10']:.3f} | {delta} | {idx_s} | {q_ms} |"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--models",
        nargs="+",
        help="Subset of model IDs to run (see --list-models). Defaults to all.",
    )
    parser.add_argument("--list-models", action="store_true", help="Print available model IDs and exit.")
    parser.add_argument("--fresh", action="store_true", help="Ignore cached corpus embeddings.")
    parser.add_argument("--out", type=Path, default=RESULTS_PATH, help="Output JSON path.")
    args = parser.parse_args()

    if args.list_models:
        for m in MODELS:
            print(f"{m.id:22s}  {m.label:40s}  {m.notes}")
        return 0

    selected_ids = args.models if args.models else [m.id for m in MODELS]
    unknown = [mid for mid in selected_ids if mid not in MODELS_BY_ID]
    if unknown:
        print(f"Unknown model IDs: {unknown}. Run --list-models.", file=sys.stderr)
        return 2

    symbols = load_symbols()
    queries = json.loads(QUERIES_PATH.read_text(encoding="utf-8"))["queries"]
    print(f"Loaded {len(symbols)} symbols and {len(queries)} golden queries.\n")

    results: list[dict[str, Any]] = []
    for mid in selected_ids:
        spec = MODELS_BY_ID[mid]
        try:
            res = evaluate_model(spec, symbols, queries, fresh=args.fresh)
            results.append(res)
        except Exception as e:
            print(f"  [ERROR] {spec.id}: {e}", file=sys.stderr)

    if args.models and args.out.exists():
        existing = json.loads(args.out.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in existing.get("models", [])}
        for r in results:
            by_id[r["id"]] = r
        merged = list(by_id.values())
    else:
        merged = results

    print_summary_table(merged)

    payload = {
        "corpus_symbols": len(symbols),
        "query_count": len(queries),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "models": merged,
    }
    args.out.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\nWrote detailed results to {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
