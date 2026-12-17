#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "numpy>=1.26",
#     "pyarrow>=15.0",
# ]
# ///
"""
Standard public code-search benchmark runner: CoSQA (CoIR/MTEB-Code) & AdvTest (CodeXGLUE).

Downloads official HuggingFace parquet splits into `.cache/datasets/`, evaluates
our embedding models + SQLite FTS5 lexical baseline, caches corpus vectors in
`.cache/public/`, and writes structured results to `results_public.json`.

Datasets:
  - cosqa:   Official `mteb/cosqa` test split (500 queries × 20,604 Python functions).
             Primary leaderboard metric: NDCG@10 (also reports MRR@10, Hit@1/5/10).
  - advtest: Official `google/code_x_glue_tc_nl_code_search_adv` test split with
             function/variable names anonymized AND docstrings stripped (zero leakage).
             Evaluates 500 queries × 5,000 functions (seed=42; pass --advtest-full for all 19,210).

Usage:
    uv run experiment/code-search/eval_public.py
    uv run experiment/code-search/eval_public.py --datasets cosqa advtest --models fts5-or embeddinggemma-prefix
    uv run experiment/code-search/eval_public.py --advtest-full
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import math
import os
import random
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
import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
DATA_CACHE = HERE / ".cache" / "datasets"
VEC_CACHE = HERE / ".cache" / "public"
OUT_PATH = HERE / "results_public.json"

OLLAMA_HOST = os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434").rstrip("/")
OPENAI_BASE = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com").rstrip("/")
OPENROUTER_BASE = os.environ.get("OPENROUTER_BASE_URL", "https://openrouter.ai/api").rstrip("/")


@dataclass(frozen=True)
class ModelSpec:
    id: str
    label: str
    kind: str  # "fts5_or", "ollama", "openai"
    model: str
    doc_prefix: str = ""
    query_prefix: str = ""
    batch_size: int = 64


MODELS: list[ModelSpec] = [
    ModelSpec(id="fts5-or", label="SQLite FTS5 (OR-tokenized BM25)", kind="fts5_or", model="fts5-or"),
    ModelSpec(
        id="embeddinggemma-prefix",
        label="embeddinggemma (ollama, code prefix)",
        kind="ollama",
        model="embeddinggemma",
        doc_prefix="title: none | text: ",
        query_prefix="task: code retrieval | query: ",
        batch_size=64,
    ),
    ModelSpec(
        id="embeddinggemma",
        label="embeddinggemma (ollama, raw)",
        kind="ollama",
        model="embeddinggemma",
        batch_size=64,
    ),
    ModelSpec(
        id="qwen3-0.6b-instruct",
        label="qwen3-embedding:0.6b (ollama, instruct)",
        kind="ollama",
        model="qwen3-embedding:0.6b",
        query_prefix=(
            "Instruct: Given a natural language code search query, "
            "retrieve relevant code snippets that answer the query\nQuery: "
        ),
        batch_size=32,
    ),
    ModelSpec(
        id="qwen3-0.6b",
        label="qwen3-embedding:0.6b (ollama, raw)",
        kind="ollama",
        model="qwen3-embedding:0.6b",
        batch_size=32,
    ),
    ModelSpec(
        id="nomic-prefix",
        label="nomic-embed-text (ollama, prefixed)",
        kind="ollama",
        model="nomic-embed-text",
        doc_prefix="search_document: ",
        query_prefix="search_query: ",
        batch_size=64,
    ),
    ModelSpec(
        id="nomic",
        label="nomic-embed-text (ollama, raw)",
        kind="ollama",
        model="nomic-embed-text",
        batch_size=64,
    ),
    ModelSpec(
        id="bge-m3",
        label="bge-m3 (ollama, raw)",
        kind="ollama",
        model="bge-m3",
        batch_size=32,
    ),
    ModelSpec(
        id="mxbai",
        label="mxbai-embed-large (ollama, raw)",
        kind="ollama",
        model="mxbai-embed-large",
        batch_size=64,
    ),
    ModelSpec(
        id="openai-small",
        label="text-embedding-3-small (openai)",
        kind="openai",
        model="text-embedding-3-small",
        batch_size=128,
    ),
    ModelSpec(
        id="openai-large",
        label="text-embedding-3-large (openai)",
        kind="openai",
        model="text-embedding-3-large",
        batch_size=128,
    ),
    ModelSpec(
        id="codestral-embed",
        label="codestral-embed-2505 (openrouter)",
        kind="openrouter",
        model="mistralai/codestral-embed-2505",
        batch_size=128,
    ),
    ModelSpec(
        id="voyage-code-4",
        label="voyage-code-4 (openrouter)",
        kind="openrouter",
        model="mongodb/voyage-code-4",
        batch_size=128,
    ),
    ModelSpec(
        id="gemini-embedding-001",
        label="gemini-embedding-001 (openrouter)",
        kind="openrouter",
        model="google/gemini-embedding-001",
        batch_size=100,
    ),
    ModelSpec(
        id="qwen3-8b-instruct",
        label="qwen3-embedding-8b (openrouter, instruct)",
        kind="openrouter",
        model="qwen/qwen3-embedding-8b",
        query_prefix=(
            "Instruct: Given a natural language code search query, "
            "retrieve relevant code snippets that answer the query\nQuery: "
        ),
        batch_size=128,
    ),
]

MODELS_BY_ID = {m.id: m for m in MODELS}


# ---------------------------------------------------------------------------
# Dataset download & preparation
# ---------------------------------------------------------------------------


def download_hf_file(repo: str, filename: str) -> Path:
    DATA_CACHE.mkdir(parents=True, exist_ok=True)
    safe = repo.replace("/", "__") + "__" + filename.replace("/", "__")
    dst = DATA_CACHE / safe
    if not dst.exists():
        url = f"https://huggingface.co/datasets/{repo}/resolve/main/{filename}"
        print(f"Downloading {url} ...")
        tmp = dst.with_suffix(".tmp")
        urllib.request.urlretrieve(url, tmp)
        tmp.rename(dst)
    return dst


def load_cosqa() -> tuple[list[str], list[str], list[str], list[set[int]]]:
    """
    Official MTEB / CoIR CoSQA test split:
      - 20,604 Python corpus functions
      - 500 natural-language test queries
      - 500 relevance judgements (1-to-1)
    """
    corpus_t = pq.read_table(download_hf_file("mteb/cosqa", "corpus/test-00000-of-00001.parquet"))
    queries_t = pq.read_table(download_hf_file("mteb/cosqa", "queries/test-00000-of-00001.parquet"))
    qrels_t = pq.read_table(download_hf_file("mteb/cosqa", "qrels/test-00000-of-00001.parquet"))

    doc_ids = corpus_t["_id"].to_pylist()
    doc_texts = corpus_t["text"].to_pylist()
    doc_id_to_idx = {did: i for i, did in enumerate(doc_ids)}

    q_ids = queries_t["_id"].to_pylist()
    q_texts = queries_t["text"].to_pylist()

    qrels_map: dict[str, set[int]] = {}
    for qid, cid, score in zip(
        qrels_t["query-id"].to_pylist(),
        qrels_t["corpus-id"].to_pylist(),
        qrels_t["score"].to_pylist(),
    ):
        if int(score) > 0 and cid in doc_id_to_idx:
            qrels_map.setdefault(qid, set()).add(doc_id_to_idx[cid])

    filtered_q_ids: list[str] = []
    filtered_q_texts: list[str] = []
    filtered_targets: list[set[int]] = []
    for qid, qtext in zip(q_ids, q_texts):
        if qid in qrels_map:
            filtered_q_ids.append(qid)
            filtered_q_texts.append(qtext)
            filtered_targets.append(qrels_map[qid])

    return doc_texts, filtered_q_ids, filtered_q_texts, filtered_targets


def strip_python_docstring(code: str, fallback_tokens: list[str] | None = None) -> str:
    """Remove the leading function docstring from an AdvTest snippet to prevent query leakage."""
    try:
        tree = ast.parse(code)
        if (
            tree.body
            and isinstance(tree.body[0], (ast.FunctionDef, ast.AsyncFunctionDef))
            and tree.body[0].body
            and isinstance(tree.body[0].body[0], ast.Expr)
            and isinstance(tree.body[0].body[0].value, ast.Constant)
            and isinstance(tree.body[0].body[0].value.value, str)
        ):
            doc_node = tree.body[0].body[0]
            lines = code.splitlines(keepends=True)
            start_line = doc_node.lineno - 1
            end_line = (doc_node.end_lineno or doc_node.lineno)
            cleaned = "".join(lines[:start_line] + lines[end_line:])
            if cleaned.strip():
                return cleaned
    except SyntaxError:
        pass
    if fallback_tokens:
        return " ".join(fallback_tokens)
    return code


def load_advtest(full: bool = False) -> tuple[list[str], list[str], list[str], list[set[int]]]:
    """
    Official CodeXGLUE AdvTest (`google/code_x_glue_tc_nl_code_search_adv`) test split.

    Function & variable names are already anonymized (`def Func(arg_0): ...`) in the dataset.
    We also strip the docstring from the code body so there is zero leakage of the query.
    By default uses a deterministic seeded subset (seed=42) of 500 queries × 5,000 candidates;
    pass `--advtest-full` to evaluate all 19,210 candidates.
    """
    t = pq.read_table(
        download_hf_file("google/code_x_glue_tc_nl_code_search_adv", "data/test-00000-of-00001.parquet")
    )
    ids = t["id"].to_pylist()
    codes = t["code"].to_pylist()
    code_tokens = t["code_tokens"].to_pylist()
    docstrings = t["docstring"].to_pylist()

    n_total = len(ids)
    indices = list(range(n_total))
    if not full:
        rng = random.Random(42)
        rng.shuffle(indices)
        indices = sorted(indices[:5000])

    doc_texts = [strip_python_docstring(codes[i], code_tokens[i]) for i in indices]
    q_count = len(indices) if full else 500
    # Take first 500 of the deterministic pool as queries (each has its exact match at index j).
    q_ids = [str(ids[indices[j]]) for j in range(q_count)]
    q_texts = [docstrings[indices[j]] for j in range(q_count)]
    targets = [{j} for j in range(q_count)]
    return doc_texts, q_ids, q_texts, targets


# ---------------------------------------------------------------------------
# Embedding helpers (with caching)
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
    out = subprocess.check_output(
        ["adi-mono", "secrets", "read", "OPENROUTER_API_KEY"],
        stderr=subprocess.DEVNULL,
        text=True,
    ).strip()
    _OPENROUTER_KEY_CACHE = out
    return out


def get_openai_key() -> str:
    global _OPENAI_KEY_CACHE
    if _OPENAI_KEY_CACHE:
        return _OPENAI_KEY_CACHE
    env_key = os.environ.get("OPENAI_API_KEY") or os.environ.get("VOICE_AGENT_OPENAI_API_KEY")
    if env_key:
        _OPENAI_KEY_CACHE = env_key.strip()
        return _OPENAI_KEY_CACHE
    out = subprocess.check_output(
        ["adi-mono", "secrets", "read", "VOICE_AGENT_OPENAI_API_KEY"],
        stderr=subprocess.DEVNULL,
        text=True,
    ).strip()
    _OPENAI_KEY_CACHE = out
    return out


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
                time.sleep(2.0 * (attempt + 1))
                continue
            raise RuntimeError(f"HTTP {e.code} from {url}: {body[:400]}") from e
        except urllib.error.URLError as e:
            if attempt < 3:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise RuntimeError(f"Network error calling {url}: {e}") from e
    raise RuntimeError(f"Failed calling {url} after retries")


def l2_normalize(arr: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms = np.where(norms == 0, 1.0, norms)
    return arr / norms


def embed_texts(spec: ModelSpec, texts: list[str], prefix: str) -> tuple[np.ndarray, float]:
    # Truncate pathological outliers (>4000 chars) so OpenAI/Ollama batches never hit context limits.
    prepared = [f"{prefix}{t[:4000]}" if t.strip() else f"{prefix} " for t in texts]
    t0 = time.perf_counter()
    vectors: list[list[float]] = []

    if spec.kind == "ollama":
        url = f"{OLLAMA_HOST}/api/embed"
        for start in range(0, len(prepared), spec.batch_size):
            batch = prepared[start : start + spec.batch_size]
            resp = http_post_json(
                url,
                {"model": spec.model, "input": batch, "truncate": True},
                headers={},
                timeout=600,
            )
            embs = resp.get("embeddings")
            if not embs or len(embs) != len(batch):
                raise RuntimeError(f"Ollama returned {len(embs or [])} embeddings for batch of {len(batch)}")
            vectors.extend(embs)
    elif spec.kind == "openai":
        url = f"{OPENAI_BASE}/v1/embeddings"
        headers = {"Authorization": f"Bearer {get_openai_key()}"}
        for start in range(0, len(prepared), spec.batch_size):
            batch = prepared[start : start + spec.batch_size]
            resp = http_post_json(url, {"model": spec.model, "input": batch}, headers=headers, timeout=180)
            items = sorted(resp["data"], key=lambda x: x["index"])
            vectors.extend([item["embedding"] for item in items])
    elif spec.kind == "openrouter":
        url = f"{OPENROUTER_BASE}/v1/embeddings"
        headers = {"Authorization": f"Bearer {get_openrouter_key()}"}
        for start in range(0, len(prepared), spec.batch_size):
            batch = prepared[start : start + spec.batch_size]
            resp = http_post_json(url, {"model": spec.model, "input": batch}, headers=headers, timeout=180)
            items = sorted(resp["data"], key=lambda x: x["index"])
            vectors.extend([item["embedding"] for item in items])
    else:
        raise ValueError(spec.kind)

    elapsed = time.perf_counter() - t0
    return l2_normalize(np.asarray(vectors, dtype=np.float32)), elapsed


def cached_embed(
    dataset_name: str,
    role: str,
    spec: ModelSpec,
    texts: list[str],
    prefix: str,
    fresh: bool,
) -> tuple[np.ndarray, float, bool]:
    VEC_CACHE.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256(f"{dataset_name}:{role}:{spec.kind}:{spec.model}:{prefix}:{len(texts)}".encode())
    h.update(texts[0][:100].encode("utf-8", errors="replace"))
    h.update(texts[-1][:100].encode("utf-8", errors="replace"))
    key = h.hexdigest()[:14]
    safe_model = re.sub(r"[^a-zA-Z0-9_.-]+", "_", spec.model)
    cache_file = VEC_CACHE / f"{dataset_name}_{role}_{safe_model}_{key}.npz"

    if not fresh and cache_file.exists():
        data = np.load(cache_file, allow_pickle=False)
        if len(data["vectors"]) == len(texts):
            return data["vectors"], float(data["elapsed"]), True

    vecs, elapsed = embed_texts(spec, texts, prefix)
    np.savez(cache_file, vectors=vecs, elapsed=np.float64(elapsed))
    return vecs, elapsed, False


# ---------------------------------------------------------------------------
# Metrics & evaluation
# ---------------------------------------------------------------------------


def compute_ndcg(relevances: list[int], total_relevant: int, k: int = 10) -> float:
    if total_relevant == 0:
        return 0.0
    dcg = sum(rel / math.log2(i + 2) for i, rel in enumerate(relevances[:k]) if rel > 0)
    idcg = sum(1.0 / math.log2(i + 2) for i in range(min(total_relevant, k)))
    return dcg / idcg if idcg > 0 else 0.0


def eval_fts5_or(
    doc_texts: list[str],
    q_texts: list[str],
    targets: list[set[int]],
) -> dict[str, Any]:
    t0 = time.perf_counter()
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE VIRTUAL TABLE docs USING fts5(content)")
    conn.executemany("INSERT INTO docs(rowid, content) VALUES (?, ?)", enumerate(doc_texts))
    index_s = time.perf_counter() - t0

    rr_list, hit1_list, hit5_list, hit10_list, ndcg10_list = [], [], [], [], []
    for q_text, target_set in zip(q_texts, targets):
        tokens = re.findall(r"[A-Za-z0-9_]+", q_text)
        ranked: list[int] = []
        if tokens:
            expr = " OR ".join(f'"{t}"' for t in tokens[:32])
            try:
                rows = conn.execute(
                    "SELECT rowid FROM docs WHERE docs MATCH ? ORDER BY rank LIMIT 10",
                    (expr,),
                ).fetchall()
                ranked = [int(r[0]) for r in rows]
            except sqlite3.OperationalError:
                ranked = []

        rels = [1 if idx in target_set else 0 for idx in ranked]
        first_rank = next((i for i, r in enumerate(rels, 1) if r == 1), None)
        rr_list.append(1.0 / first_rank if first_rank else 0.0)
        hit1_list.append(1.0 if first_rank and first_rank <= 1 else 0.0)
        hit5_list.append(1.0 if first_rank and first_rank <= 5 else 0.0)
        hit10_list.append(1.0 if first_rank and first_rank <= 10 else 0.0)
        ndcg10_list.append(compute_ndcg(rels, len(target_set), k=10))

    conn.close()
    n = len(q_texts)
    return {
        "metrics": {
            "ndcg10": round(sum(ndcg10_list) / n, 4),
            "mrr10": round(sum(rr_list) / n, 4),
            "hit1": round(sum(hit1_list) / n, 4),
            "hit5": round(sum(hit5_list) / n, 4),
            "hit10": round(sum(hit10_list) / n, 4),
        },
        "calibration": None,
        "dimensions": None,
        "index_seconds": round(index_s, 2),
    }


def eval_vector_model(
    dataset_name: str,
    spec: ModelSpec,
    doc_texts: list[str],
    q_texts: list[str],
    targets: list[set[int]],
    fresh: bool,
) -> dict[str, Any]:
    doc_vecs, doc_s, doc_cached = cached_embed(
        dataset_name, "docs", spec, doc_texts, spec.doc_prefix, fresh=fresh
    )
    q_vecs, q_s, q_cached = cached_embed(
        dataset_name, "queries", spec, q_texts, spec.query_prefix, fresh=fresh
    )
    dtag = "cached" if doc_cached else f"{doc_s:.1f}s"
    qtag = "cached" if q_cached else f"{q_s:.1f}s"
    print(f"  [{dataset_name} / {spec.id}] docs={len(doc_texts)}×{doc_vecs.shape[1]}d ({dtag}), queries={len(q_texts)} ({qtag})")

    # Exact cosine similarity matrix: (num_queries, num_docs).
    sims = q_vecs @ doc_vecs.T

    rr_list, hit1_list, hit5_list, hit10_list, ndcg10_list = [], [], [], [], []
    rel_scores: list[float] = []
    nonrel_means: list[float] = []

    for qi, target_set in enumerate(targets):
        row = sims[qi]
        # Partial argpartition for fast exact top-10.
        top_part = np.argpartition(-row, 10)[:10]
        top10 = top_part[np.argsort(-row[top_part])]

        rels = [1 if int(idx) in target_set else 0 for idx in top10]
        first_rank = next((i for i, r in enumerate(rels, 1) if r == 1), None)
        rr_list.append(1.0 / first_rank if first_rank else 0.0)
        hit1_list.append(1.0 if first_rank and first_rank <= 1 else 0.0)
        hit5_list.append(1.0 if first_rank and first_rank <= 5 else 0.0)
        hit10_list.append(1.0 if first_rank and first_rank <= 10 else 0.0)
        ndcg10_list.append(compute_ndcg(rels, len(target_set), k=10))

        for ti in target_set:
            rel_scores.append(float(row[ti]))
        # Mean non-relevant score for this query.
        nonrel_sum = float(np.sum(row)) - sum(float(row[ti]) for ti in target_set)
        nonrel_means.append(nonrel_sum / (len(doc_texts) - len(target_set)))

    n = len(q_texts)
    rel_mean = float(np.mean(rel_scores))
    nonrel_mean = float(np.mean(nonrel_means))
    return {
        "metrics": {
            "ndcg10": round(sum(ndcg10_list) / n, 4),
            "mrr10": round(sum(rr_list) / n, 4),
            "hit1": round(sum(hit1_list) / n, 4),
            "hit5": round(sum(hit5_list) / n, 4),
            "hit10": round(sum(hit10_list) / n, 4),
        },
        "calibration": {
            "rel_mean": round(rel_mean, 4),
            "nonrel_mean": round(nonrel_mean, 4),
            "separation": round(rel_mean - nonrel_mean, 4),
        },
        "dimensions": int(doc_vecs.shape[1]),
        "index_seconds": round(doc_s, 2),
    }


def print_table(dataset_name: str, rows: list[dict[str, Any]]) -> None:
    ordered = sorted(rows, key=lambda r: -r["metrics"]["ndcg10"])
    print(f"\n## {dataset_name} (sorted by NDCG@10)\n")
    print("| Model | Dims | NDCG@10 | MRR@10 | Hit@1 | Hit@5 | Hit@10 | Sep (Δcos) | Index (s) |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for r in ordered:
        m = r["metrics"]
        dims = str(r["dimensions"]) if r["dimensions"] else "—"
        sep = f"+{r['calibration']['separation']:.3f}" if r["calibration"] else "—"
        idx = f"{r['index_seconds']:.1f}s" if r["index_seconds"] is not None else "—"
        print(
            f"| {r['label']} | {dims} | **{m['ndcg10']:.3f}** | {m['mrr10']:.3f} | "
            f"{m['hit1']:.0%} | {m['hit5']:.0%} | {m['hit10']:.0%} | {sep} | {idx} |"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--datasets",
        nargs="+",
        default=["cosqa", "advtest"],
        choices=["cosqa", "advtest"],
        help="Public benchmarks to run (default: cosqa advtest).",
    )
    parser.add_argument("--models", nargs="+", help="Subset of model IDs to run.")
    parser.add_argument("--advtest-full", action="store_true", help="Run all 19,210 AdvTest candidates.")
    parser.add_argument("--fresh", action="store_true", help="Ignore cached embeddings.")
    parser.add_argument("--out", type=Path, default=OUT_PATH, help="Output JSON path.")
    args = parser.parse_args()

    selected = args.models if args.models else [m.id for m in MODELS]
    unknown = [m for m in selected if m not in MODELS_BY_ID]
    if unknown:
        print(f"Unknown models: {unknown}", file=sys.stderr)
        return 2

    if args.models and args.out.exists():
        all_output = json.loads(args.out.read_text(encoding="utf-8"))
        all_output["generated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    else:
        all_output = {
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "datasets": {},
        }

    for ds_name in args.datasets:
        if ds_name == "cosqa":
            doc_texts, q_ids, q_texts, targets = load_cosqa()
            meta = {"source": "mteb/cosqa (official CoIR/MTEB test split)", "docs": len(doc_texts), "queries": len(q_texts)}
        else:
            doc_texts, q_ids, q_texts, targets = load_advtest(full=args.advtest_full)
            meta = {
                "source": "google/code_x_glue_tc_nl_code_search_adv (docstring-stripped, anonymized)",
                "docs": len(doc_texts),
                "queries": len(q_texts),
                "full": args.advtest_full,
            }

        print(f"\n=== Running {ds_name}: {meta['queries']} queries × {meta['docs']} docs ===")
        ds_rows: list[dict[str, Any]] = []
        for mid in selected:
            spec = MODELS_BY_ID[mid]
            try:
                if spec.kind == "fts5_or":
                    res = eval_fts5_or(doc_texts, q_texts, targets)
                    print(f"  [{ds_name} / {spec.id}] FTS5-OR done ({res['index_seconds']}s)")
                else:
                    res = eval_vector_model(ds_name, spec, doc_texts, q_texts, targets, fresh=args.fresh)
                ds_rows.append({"id": spec.id, "label": spec.label, "model": spec.model, **res})
            except Exception as e:
                print(f"  [ERROR] {ds_name} / {spec.id}: {e}", file=sys.stderr)

        if args.models and ds_name in all_output.get("datasets", {}):
            by_id = {m["id"]: m for m in all_output["datasets"][ds_name].get("models", [])}
            for r in ds_rows:
                by_id[r["id"]] = r
            merged_rows = list(by_id.values())
        else:
            merged_rows = ds_rows

        print_table(ds_name, merged_rows)
        all_output["datasets"][ds_name] = {"meta": meta, "models": merged_rows}

    args.out.write_text(json.dumps(all_output, indent=2), encoding="utf-8")
    print(f"\nWrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
