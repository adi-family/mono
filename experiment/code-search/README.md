# Semantic Code Search Evaluation (`adi-indexer`)

A reproducible, human-auditable benchmark evaluating embedding models and lexical baselines for semantic code search in `adi-indexer`.

## What is tested

- **Corpus**: A fixed, deterministic sub-corpus of 141 real Rust and TypeScript source files from `adi-family` (covering `adi-indexer`, `adi-embeddings`, `adi-hive`, `adi-secrets`, `adi-ports-manager`, `adi-facts`, `oauth-router`, `channel-router`, and `design/elements`), parsed and indexed by the real `adi-mono indexer index` binary.
- **Embed text**: Every vector model embeds the exact string produced by `adi-indexer`'s `build_embed_text` (`{decl} | {body[:1200B]} | {decl}`), reconstructed directly from `.corpus/.adi/tree/index.sqlite` and the staged source files.
- **Queries**: 40 hand-crafted, rationale-documented queries in [`queries.json`](queries.json) across 5 balanced categories (8 queries each):
  - `conceptual` — architectural / behavioral questions
  - `mechanism` — specific implementation mechanics
  - `natural-language` — everyday phrasing avoiding exact symbol identifiers
  - `typescript` — TypeScript workers and Web Components
  - `error-edge` — validation, failure recovery, and edge-case guards
- **Models & baselines**:
  - Lexical: `SQLite FTS5` (strict `adi-indexer` `MATCH`, plus relaxed `OR`-tokenized)
  - Built-in local (Candle): `jinaai/jina-embeddings-v2-base-code` (run end-to-end via `adi-mono indexer search`)
  - Local Ollama: `nomic-embed-text`, `embeddinggemma`, `mxbai-embed-large`, `bge-m3`, `qwen3-embedding:0.6b` (both raw and official task-prefixed variants where applicable)
  - Hosted OpenAI: `text-embedding-3-small`, `text-embedding-3-large`

## Metrics

- **MRR@10** — Mean Reciprocal Rank of the first golden target in the top 10
- **Hit@1 / Hit@5 / Hit@10** — fraction of queries with at least one golden target in top K
- **NDCG@10** — Normalized Discounted Cumulative Gain (accounts for multi-target queries)
- **Separation (Δcos)** — mean cosine similarity of golden targets minus mean cosine similarity of non-targets across all queries (measures score calibration / ranking headroom)
- **Latency** — corpus embedding wall time, throughput (symbols/sec), and query p50/p95 latency

## Reproducing the benchmark

Prerequisites: `adi-mono`, `python3` (with `numpy`), `ollama` (with the local models pulled), and an OpenAI API key (`OPENAI_API_KEY` or `adi-mono secrets`).

```bash
# 1. Stage the sub-corpus and build the real adi-indexer index (FTS5 + Candle)
python3 experiment/code-search/corpus.py --rebuild

# 2. Run the adi-family evaluation across all 13 models (caches corpus vectors in .cache/)
python3 experiment/code-search/eval.py

# 3. Run the standard public benchmarks (CoSQA MTEB/CoIR + AdvTest CodeXGLUE)
uv run experiment/code-search/eval_public.py

# 4. Run retrieval-pipeline ablations (exclude_tests + Hybrid RRF) on cached vectors
python3 experiment/code-search/eval_ablations.py

# Run a subset of models, or force fresh embedding:
python3 experiment/code-search/eval.py --list-models
python3 experiment/code-search/eval.py --models fts5 candle nomic qwen3-0.6b-instruct
uv run experiment/code-search/eval_public.py --datasets cosqa advtest --models fts5-or embeddinggemma-prefix
```

Detailed per-query rankings are written to `results.json` and `results_public.json` (git-tracked for auditability) and summarized in [`RESULTS.md`](RESULTS.md).
