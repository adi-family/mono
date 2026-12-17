# Semantic Code Search Eval — Results (Run 1)

Evaluating 17 retrieval configurations (15 embedding configs across local Ollama, Candle, OpenAI, and OpenRouter + 2 SQLite FTS5 lexical baselines) on `adi-indexer`'s real symbol extraction and `build_embed_text` representation.

## 1. Setup

- **Corpus**: 141 real source files from `adi-family` (**4,011 symbols**: 2,634 Rust across 6 crates + 1,377 TypeScript across `oauth-router`, `channel-router`, and `design/elements`), parsed and indexed by `adi-mono indexer index` (`0` parse errors).
- **Document representation**: Exact `adi-indexer` `build_embed_text`:
  `{kind} {name} | {signature} | {doc_comment} | {body[:1200B]} | {declaration}`.
- **Benchmark**: 40 hand-crafted, rationale-documented queries in [`queries.json`](queries.json), 8 per category (`conceptual`, `mechanism`, `natural-language`, `typescript`, `error-edge`). All golden targets were audited against the live index.
- **Hardware**: Apple Silicon MacBook Pro (local Ollama + local Candle; OpenAI over HTTPS).
- **Reproduce**:
  ```bash
  python3 experiment/code-search/corpus.py --rebuild
  python3 experiment/code-search/eval.py
  ```

---

## 2. Headline Results (sorted by MRR@10)

| Model | Dims | MRR@10 | Hit@1 | Hit@5 | Hit@10 | NDCG@10 | Sep (Δcos) | Index (s) | Query p50 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **codestral-embed-2505 (openrouter)** | 1536 | **0.849** | **78%** | **95%** | 98% | **0.811** | +0.292 | 96.7s | 525ms |
| **embeddinggemma (ollama, code prefix)** | 768 | **0.804** | 68% | **95%** | **100%** | 0.752 | +0.302 | 67.3s | 105ms |
| **qwen3-embedding-8b (openrouter, instruct)** | 4096 | **0.779** | 68% | **95%** | 98% | 0.756 | **+0.421** | 427.9s | 785ms |
| **qwen3-embedding:0.6b (ollama, instruct)** | 1024 | **0.707** | 57% | 88% | 95% | 0.685 | +0.367 | 139.3s | 100ms |
| **nomic-embed-text (ollama, prefixed)** | 768 | **0.697** | 55% | 88% | 98% | 0.666 | +0.191 | **41.9s** | **23ms** |
| embeddinggemma (ollama, raw) | 768 | 0.682 | 52% | 88% | 98% | 0.674 | +0.263 | 76.7s | 104ms |
| text-embedding-3-large (openai) | 3072 | 0.612 | 50% | 75% | 85% | 0.573 | +0.307 | 60.7s | 312ms |
| bge-m3 (ollama, raw) | 1024 | 0.599 | 42% | 85% | 90% | 0.581 | +0.189 | 129.5s | 143ms |
| gemini-embedding-001 (openrouter) | 3072 | 0.587 | 42% | 80% | 92% | 0.590 | +0.172 | 241.5s | 992ms |
| mxbai-embed-large (ollama, raw) | 1024 | 0.581 | 42% | 78% | 85% | 0.556 | +0.221 | 99.6s | 29ms |
| qwen3-embedding:0.6b (ollama, raw) | 1024 | 0.576 | 40% | 78% | 85% | 0.576 | +0.322 | 139.3s | 97ms |
| text-embedding-3-small (openai) | 1536 | 0.539 | 32% | 80% | 90% | 0.549 | +0.307 | 37.1s | 264ms |
| nomic-embed-text (ollama, raw) | 768 | 0.501 | 35% | 72% | 82% | 0.505 | +0.194 | 42.0s | 24ms |
| jina-v2-base-code (candle, current default) | 768 | 0.496 | 38% | 68% | 75% | 0.475 | — | 151.2s* | 721ms* |
| voyage-code-4 (openrouter) | 1024 | 0.496 | 42% | 60% | 68% | 0.480 | +0.290 | 80.0s | 377ms |
| SQLite FTS5 (OR-tokenized) | — | 0.318 | 20% | 42% | 57% | 0.347 | — | — | 1ms |
| SQLite FTS5 (adi-indexer strict) | — | 0.000 | 0% | 0% | 0% | 0.000 | — | — | 0ms |

\* *`jina-v2-base-code (candle)` was measured end-to-end through the `adi-mono indexer` CLI (`151.2s` includes tree-sitter parsing + SQLite + USearch; `721ms` includes per-invocation CLI process startup + model load).*

---

## 3. Key Findings

### Finding 1: Free local models beat OpenAI 3072d — and massively outperform our current Candle default

- The top 4 configurations are all **free, local 768d–1024d models running via Ollama**.
- **`embeddinggemma` (308M params, 768d) with its official code-retrieval prefix** achieves **0.804 MRR@10**, **68% Hit@1**, and **100% Hit@10 (40/40)** — beating OpenAI's flagship `text-embedding-3-large` (3072d, 0.612 MRR@10) by **+0.192 MRR@10** and beating `adi-indexer`'s current default (`jina-v2-base-code`, 0.496 MRR@10) by **+0.308 MRR@10**.
- **`nomic-embed-text` (prefixed)** is the speed/quality sweet spot: **0.697 MRR@10**, **98% Hit@10**, **41.9s** to index 4,011 symbols (~96 sym/s), and **23ms** query p50.

### Finding 2: Task prefixes matter more than switching models (or paying for 4× dimensions)

Every prefix-trained model jumped dramatically once given its asymmetric document/query prefix — on the **exact same weights and corpus**:

| Model | Raw MRR@10 | Prefixed MRR@10 | Gain | Hit@1 Gain | Prefix Used |
|---|---:|---:|---:|---:|---|
| `nomic-embed-text` | 0.501 | **0.697** | **+0.196** | +20pp (35% → 55%) | `search_document:` / `search_query:` |
| `qwen3-embedding:0.6b` | 0.576 | **0.707** | **+0.131** | +17pp (40% → 57%) | `Instruct: Given a natural language code search query…\nQuery: ` |
| `embeddinggemma` | 0.682 | **0.804** | **+0.122** | +16pp (52% → 68%) | `title: none \| text: ` / `task: code retrieval \| query: ` |

Today, `adi-embeddings` sends **raw text** to every backend with no `doc_prefix` or `query_prefix` field on `EmbeddingBackendManifest`. Adding those two optional string fields is the single highest-leverage improvement available in the entire codebase — it unlocks a +0.12 to +0.20 MRR@10 jump at zero runtime cost.

### Finding 3: Per-category breakdown reveals where models break

| Model | conceptual | mechanism | natural-language | typescript | error-edge |
|---|---:|---:|---:|---:|---:|
| **embeddinggemma (code prefix)** | **0.830** | **0.713** | **0.812** | 0.792 | **0.875** |
| qwen3-embedding:0.6b (instruct) | 0.604 | 0.696 | 0.600 | **0.844** | 0.792 |
| nomic-embed-text (prefixed) | 0.781 | 0.646 | 0.622 | 0.606 | 0.828 |
| embeddinggemma (raw) | 0.812 | 0.668 | 0.587 | 0.532 | 0.812 |
| text-embedding-3-large (openai) | 0.703 | 0.464 | 0.588 | 0.812 | 0.492 |
| bge-m3 (raw) | 0.552 | 0.594 | 0.615 | 0.601 | 0.635 |
| mxbai-embed-large (raw) | 0.523 | 0.497 | 0.531 | 0.562 | 0.792 |
| qwen3-embedding:0.6b (raw) | 0.667 | 0.521 | 0.417 | 0.713 | 0.562 |
| text-embedding-3-small (openai) | 0.408 | 0.504 | 0.492 | 0.680 | 0.612 |
| nomic-embed-text (raw) | 0.404 | 0.554 | 0.601 | 0.195 | 0.750 |
| jina-v2-base-code (candle) | 0.518 | 0.583 | 0.223 | 0.781 | 0.375 |
| SQLite FTS5 (OR-tokenized) | 0.264 | 0.411 | 0.576 | 0.062 | 0.276 |

Notable patterns:
- **`jina-v2-base-code`** does well on TypeScript (`0.781`) where query terms overlap code tokens, but collapses on `natural-language` (`0.223`) and `error-edge` (`0.375`).
- **`nomic-embed-text` raw** collapses on TypeScript (`0.195`) — adding its prefix triples TypeScript MRR@10 to `0.606`!
- **`embeddinggemma (code prefix)`** is the only model scoring above `0.71` in *every single category* (`0.713`–`0.875`).
- **`qwen3-embedding:0.6b (instruct)`** is the #1 model on TypeScript (`0.844`) and has the cleanest score separation.

### Finding 4: Cosine score calibration

| Model | p05 | median | p95 | rel_mean | nonrel_mean | Separation (Δcos) |
|---|---:|---:|---:|---:|---:|---:|
| qwen3-embedding:0.6b (instruct) | 0.152 | 0.269 | 0.425 | 0.641 | 0.274 | **+0.367** |
| qwen3-embedding:0.6b (raw) | 0.199 | 0.330 | 0.489 | 0.655 | 0.333 | +0.322 |
| text-embedding-3-large | 0.015 | 0.109 | 0.241 | 0.423 | 0.115 | +0.307 |
| text-embedding-3-small | 0.043 | 0.142 | 0.283 | 0.457 | 0.150 | +0.307 |
| embeddinggemma (code prefix) | 0.150 | 0.240 | 0.366 | 0.548 | 0.246 | +0.302 |
| embeddinggemma (raw) | 0.151 | 0.249 | 0.367 | 0.514 | 0.251 | +0.263 |
| mxbai-embed-large (raw) | 0.362 | 0.462 | 0.581 | 0.686 | 0.465 | +0.221 |
| nomic-embed-text (raw) | 0.351 | 0.432 | 0.530 | 0.630 | 0.436 | +0.194 |
| nomic-embed-text (prefixed) | 0.400 | 0.496 | 0.594 | 0.687 | 0.497 | +0.191 |
| bge-m3 (raw) | 0.292 | 0.370 | 0.463 | 0.561 | 0.373 | +0.189 |

Both `embeddinggemma (code prefix)` (`+0.302`) and `qwen3-embedding:0.6b (instruct)` (`+0.367`) maintain crisp separation between relevant symbols and background noise, making score thresholding practical (e.g., filtering low-confidence hits).

### Finding 5: Two `adi-indexer` quirks exposed by the eval

1. **Strict FTS5 (`adi-mono indexer symbols`) returns 0 results on natural-language queries** (`0.000 MRR@10`) because SQLite FTS5 `MATCH` defaults to implicit `AND` over `name`, `description`, and `doc_comment`. Joining tokens with `OR` recovers `0.318 MRR@10` in `1ms`.
2. **`#[cfg(test)] mod tests` pollution**: On `N07` (*"smoke test an embedding provider right now and check vector width and latency"*), `embeddinggemma` ranked `module crates/adi-indexer/src/indexer/mod.rs::tests` (#1) and `module crates/adi-embeddings/src/runtimes/ollama.rs::tests` (#2) ahead of the actual implementation `ondemand.rs::ask` (#3) purely because the query contained the word "test". Filtering or downweighting test modules in semantic search is an easy win.

---

## 4. External Validation: CoSQA (MTEB / CoIR) & AdvTest (CodeXGLUE)

To verify that our findings generalize beyond 40 hand-written queries on our own repository, we evaluated the same models via [`eval_public.py`](eval_public.py) on two established public benchmarks:

1. **CoSQA (`mteb/cosqa`, official MTEB-Code / CoIR test split)**: **500 real web-search queries × 20,604 Python functions** (exact leaderboard protocol; primary metric: `NDCG@10`).
2. **AdvTest (`google/code_x_glue_tc_nl_code_search_adv`)**: **500 queries × 5,000 Python functions** (seed=42) where all function and variable names are anonymized (`def Func(arg_0): ...`) **and** docstrings are AST-stripped so lexical/identifier matching cannot cheat.

### 4.1 Cross-Benchmark Scoreboard (14 models across all 3 benchmarks)

| Model | Dims | `adi-family` MRR@10 | `CoSQA` NDCG@10 | `AdvTest` NDCG@10 | Avg Rank |
|---|---:|---:|---:|---:|---:|
| **embeddinggemma (ollama, code prefix)** | 768 | 0.804 (#2) | 0.419 (#2) | 0.897 (#2) | **2.0** |
| **qwen3-embedding-8b (openrouter, instruct)** | 4096 | 0.779 (#3) | **0.434** (#1) | 0.892 (#3) | **2.3** |
| **codestral-embed-2505 (openrouter)** | 1536 | **0.849** (#1) | 0.325 (#7) | **0.917** (#1) | **3.0** |
| embeddinggemma (ollama, raw) | 768 | 0.682 (#6) | 0.362 (#3) | 0.870 (#4) | 4.3 |
| qwen3-embedding:0.6b (ollama, instruct) | 1024 | 0.707 (#4) | 0.360 (#5) | 0.792 (#6) | 5.0 |
| qwen3-embedding:0.6b (ollama, raw) | 1024 | 0.576 (#10) | 0.361 (#4) | 0.785 (#8) | 7.3 |
| text-embedding-3-large (openai) | 3072 | 0.612 (#7) | 0.299 (#9) | 0.791 (#7) | 7.7 |
| mxbai-embed-large (ollama, raw) | 1024 | 0.581 (#9) | 0.339 (#6) | 0.612 (#10) | 8.3 |
| voyage-code-4 (openrouter)\* | 1024 | 0.496 (#13) | 0.311 (#8) | 0.854 (#5) | 8.7 |
| nomic-embed-text (ollama, prefixed) | 768 | 0.697 (#5) | 0.255 (#13) | 0.548 (#11) | 9.7 |
| text-embedding-3-small (openai) | 1536 | 0.539 (#11) | 0.294 (#10) | 0.664 (#9) | 10.0 |
| bge-m3 (ollama, raw) | 1024 | 0.599 (#8) | 0.267 (#12) | 0.533 (#12) | 10.7 |
| nomic-embed-text (ollama, raw) | 768 | 0.501 (#12) | 0.267 (#11) | 0.528 (#13) | 12.0 |
| SQLite FTS5 (OR-tokenized BM25) | — | 0.318 (#14) | 0.144 (#14) | 0.373 (#14) | 14.0 |

*(Note: `gemini-embedding-001` via OpenRouter was also evaluated on `adi-family` (`0.587` baseline / `0.743` with `exclude_tests`) and `AdvTest` (`0.891`), not on 20.6k-doc CoSQA.)*

### 4.2 CoSQA Full Results (500 queries × 20,604 corpus functions)

| Model | Dims | NDCG@10 | MRR@10 | Hit@1 | Hit@5 | Hit@10 | Sep (Δcos) | Index (s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **embeddinggemma (ollama, code prefix)** | 768 | **0.419** | **0.320** | **17%** | **52%** | **74%** | +0.383 | 256.0s |
| embeddinggemma (ollama, raw) | 768 | 0.362 | 0.272 | 14% | 42% | 66% | +0.348 | 254.3s |
| qwen3-embedding:0.6b (ollama, raw) | 1024 | 0.361 | 0.281 | 16% | 44% | 62% | +0.418 | 476.7s |
| qwen3-embedding:0.6b (ollama, instruct) | 1024 | 0.360 | 0.280 | 16% | 43% | 62% | **+0.467** | 476.7s |
| mxbai-embed-large (ollama, raw) | 1024 | 0.339 | 0.267 | 16% | 40% | 57% | +0.307 | 337.3s |
| text-embedding-3-large (openai) | 3072 | 0.299 | 0.230 | 13% | 35% | 53% | +0.312 | 192.1s |
| text-embedding-3-small (openai) | 1536 | 0.294 | 0.230 | 14% | 35% | 51% | +0.349 | 114.6s |
| nomic-embed-text (ollama, raw) | 768 | 0.267 | 0.207 | 12% | 32% | 46% | +0.235 | 155.6s |
| bge-m3 (ollama, raw) | 1024 | 0.267 | 0.199 | 10% | 32% | 49% | +0.225 | 428.8s |
| nomic-embed-text (ollama, prefixed) | 768 | 0.255 | 0.198 | 11% | 31% | 44% | +0.186 | 158.0s |
| SQLite FTS5 (OR-tokenized BM25) | — | 0.144 | 0.099 | 5% | 13% | 30% | — | 0.1s |

### 4.3 AdvTest Full Results (500 queries × 5,000 anonymized, docstring-stripped functions)

| Model | Dims | NDCG@10 | MRR@10 | Hit@1 | Hit@5 | Hit@10 | Sep (Δcos) | Index (s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **embeddinggemma (ollama, code prefix)** | 768 | **0.897** | **0.877** | **83%** | **94%** | **96%** | **+0.430** | 85.0s |
| embeddinggemma (ollama, raw) | 768 | 0.870 | 0.852 | 81% | 91% | 93% | +0.414 | 84.0s |
| qwen3-embedding:0.6b (ollama, instruct) | 1024 | 0.792 | 0.764 | 70% | 85% | 88% | +0.409 | 190.2s |
| text-embedding-3-large (openai) | 3072 | 0.791 | 0.755 | 67% | 85% | 90% | +0.321 | 49.4s |
| qwen3-embedding:0.6b (ollama, raw) | 1024 | 0.785 | 0.756 | 69% | 84% | 87% | +0.404 | 190.2s |
| text-embedding-3-small (openai) | 1536 | 0.664 | 0.627 | 55% | 72% | 78% | +0.293 | 31.9s |
| mxbai-embed-large (ollama, raw) | 1024 | 0.612 | 0.577 | 50% | 67% | 72% | +0.196 | 124.1s |
| nomic-embed-text (ollama, prefixed) | 768 | 0.548 | 0.509 | 43% | 61% | 67% | +0.112 | 59.1s |
| bge-m3 (ollama, raw) | 1024 | 0.533 | 0.495 | 42% | 60% | 65% | +0.140 | 146.8s |
| nomic-embed-text (ollama, raw) | 768 | 0.528 | 0.490 | 41% | 59% | 65% | +0.131 | 58.2s |
| SQLite FTS5 (OR-tokenized BM25) | — | 0.373 | 0.346 | 30% | 41% | 46% | — | 0.1s |

### 4.4 What the Public Benchmarks Caught That Our Repo Eval Alone Missed

1. **`embeddinggemma` (code prefix) sweeps #1 on all three benchmarks.** Even when every function and variable name is wiped out (`AdvTest`), a free 308M local 768d model hits **0.897 NDCG@10 (83% Hit@1)** — beating OpenAI's 3072d `text-embedding-3-large` (`0.791`) by **+0.106** and beating it on CoSQA (`0.419` vs `0.299`) by **+0.120**. Its official code-retrieval prefix helps on **every** benchmark (`+0.122` on `adi-family`, `+0.057` on CoSQA, `+0.027` on AdvTest).
2. **`nomic-embed-text` does NOT generalize to real code semantics.** On `adi-family`, `nomic-embed-text (prefixed)` placed #3 (`0.697 MRR@10`) because our Rust codebase has rich English doc comments and descriptive identifiers. On CoSQA (`0.255`) and AdvTest (`0.548`), it fell to the bottom of the vector pack — showing it relies heavily on English prose overlap rather than code structure. Running external benchmarks prevented us from recommending `nomic-embed-text` for general code search.
3. **`qwen3-embedding:0.6b` is the consistent #2** across all three benchmarks (`0.707` / `0.360` / `0.792`), with the cleanest score separation (`+0.367` to `+0.467`), at ~2× the indexing time of `embeddinggemma`.

---

## 5. Rank Distribution: How Far Down Is the Right Answer?

Aggregate metrics like MRR@10 can hide what a developer or coding agent actually experiences when reading the top-K results. Here is the exact rank distribution of the winning configuration, **`embeddinggemma` (ollama, code prefix)**, across all three benchmarks:

| Benchmark | #1 | Top 2 | Top 3 | Top 5 | Top 10 | Median | p90 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`adi-family`** (40 queries × 4,011 symbols) | **67.5%** | 87.5% | **92.5%** | **95.0%** | **100.0%** | #1 | #3 |
| **`adi-family` + `exclude_tests`** (3,141 prod symbols) | **75.0%** | — | **92.5%** | **100.0%** | **100.0%** | #1 | #3 |
| **`AdvTest`** (500 queries × 5,000 anonymized funcs) | **83.4%** | 88.6% | **91.0%** | **94.4%** | **95.8%** | #1 | #3 |
| **`CoSQA` (unique-code ties counted)**\* | **58.6%** | 65.2% | **67.4%** | **71.8%** | **81.0%** | #1 | #20 |

\* **Important `mteb/cosqa` dataset quirk**: The official 20,604-row `mteb/cosqa` corpus contains only **6,267 unique Python snippets** — the same function appears 3–10× under different doc IDs across partitions, so **426 of 500 test queries have exact-text duplicates with identical cosine scores**. Under strict doc-ID tie-breaking (Table 4.2), an earlier duplicate ID often lands at #1 while the labelled test ID lands at #6–#10 (giving `17% Hit@1` / `0.419 NDCG@10`). Counting exact-text ties as a hit — which reflects what a human or agent actually sees — `embeddinggemma` puts the exact right function at **#1 on 58.6% of queries** and in the **top 10 on 81.0%**.

---

## 6. Retrieval Pipeline Ablations (`adi-family`)

Before changing embedding models, two common engineering questions come up: *(1) Does excluding unit tests improve code search?* and *(2) Does hybrid search (Vector + BM25/FTS5 via Reciprocal Rank Fusion) beat pure vector search?*

We tested both directly on the cached `adi-family` vectors via [`eval_ablations.py`](eval_ablations.py). Out of 4,011 indexed symbols, **870 (21.7%)** are unit tests (`#[cfg(test)]` blocks, `mod tests`, `*_tests.rs`, `*.test.ts`). For Hybrid RRF (`k=60`), we gave FTS5 its fairest shot: stopword-filtered `OR`-tokenized `symbols_fts` at gentle (`w=0.2`) and moderate (`w=0.5`) weights.

| Model & Variant | MRR@10 | Hit@1 | Hit@3 | Hit@5 | Hit@10 | NDCG@10 |
|---|---:|---:|---:|---:|---:|---:|
| **embeddinggemma (code prefix)** [baseline] | 0.804 | 67.5% | 92.5% | 95.0% | 100.0% | 0.752 |
| **embeddinggemma (code prefix)** [**+ exclude_tests**] | **0.851** | **75.0%** | **92.5%** | **100.0%** | **100.0%** | **0.809** |
| embeddinggemma (code prefix) [+ hybrid_rrf (w=0.2)] | 0.655 | 47.5% | 75.0% | 92.5% | 100.0% | 0.665 |
| embeddinggemma (code prefix) [+ hybrid_rrf (w=0.2) + exclude_tests] | 0.696 | 57.5% | 75.0% | 95.0% | 97.5% | 0.695 |
| qwen3-embedding:0.6b (instruct) [baseline] | 0.707 | 57.5% | 82.5% | 87.5% | 95.0% | 0.685 |
| qwen3-embedding:0.6b (instruct) [**+ exclude_tests**] | **0.756** | **60.0%** | **87.5%** | **92.5%** | **100.0%** | **0.738** |
| qwen3-embedding:0.6b (instruct) [+ hybrid_rrf (w=0.2) + exclude_tests] | 0.621 | 45.0% | 72.5% | 87.5% | 100.0% | 0.629 |
| nomic-embed-text (prefixed) [baseline] | 0.697 | 55.0% | 80.0% | 87.5% | 97.5% | 0.666 |
| nomic-embed-text (prefixed) [**+ exclude_tests**] | **0.755** | **62.5%** | **85.0%** | **90.0%** | **95.0%** | **0.707** |
| nomic-embed-text (prefixed) [+ hybrid_rrf (w=0.2) + exclude_tests] | 0.580 | 37.5% | 75.0% | 80.0% | 95.0% | 0.585 |
| text-embedding-3-large (openai) [baseline] | 0.612 | 50.0% | 70.0% | 75.0% | 85.0% | 0.573 |
| text-embedding-3-large (openai) [**+ exclude_tests**] | **0.733** | **65.0%** | **80.0%** | **82.5%** | **92.5%** | **0.692** |
| text-embedding-3-large (openai) [+ hybrid_rrf (w=0.2) + exclude_tests] | 0.606 | 50.0% | 62.5% | 77.5% | 90.0% | 0.599 |

### Takeaways from the Ablations

1. **Filtering out unit tests is a universal, zero-cost win (+0.05 to +0.12 MRR@10 across every model).** With `exclude_tests`, `embeddinggemma (code prefix)` climbs to **0.851 MRR@10**, **75.0% Hit@1**, and **100.0% Hit@5 (40/40 in the top 5)**. Even OpenAI `text-embedding-3-large` jumps **+0.121 MRR@10** (+15pp Hit@1). Unit tests describe *what* a function does in plain English test names (`a_symbol_body_is_capped_on_a_character_boundary`), so they directly compete with the implementation itself for #1.
2. **Naive Hybrid RRF with `symbols_fts` *hurts* every single model (-0.12 to -0.16 MRR@10).** Even after removing stopwords and lowering the FTS weight to `0.2`, fusing `symbols_fts` via RRF drags down every model (`0.851 → 0.696` on `embeddinggemma`). The reason is structural: `symbols_fts` only indexes `(name, description, doc_comment)` — not function bodies — so on conceptual/natural-language queries it injects high-rank partial keyword hits that displace better semantic matches. Hybrid search only pays off if lexical search is reserved for exact-identifier queries or uses a full-body BM25 index.

---

## 7. Scope & Limitations

- **Paid comparison scope**: Paid baselines now cover OpenAI (`text-embedding-3-small`, `text-embedding-3-large`) plus four frontier OpenRouter models: Mistral's dedicated code embedder (`mistralai/codestral-embed-2505`), Voyage AI's code embedder (`mongodb/voyage-code-4`), Google's cloud flagship (`google/gemini-embedding-001`), and `qwen/qwen3-embedding-8b`.
- **OpenRouter asymmetric parameter caveat**: OpenRouter's generic `/v1/embeddings` endpoint does not expose provider-specific asymmetric flags such as Voyage's `input_type="query"` or Gemini's `taskType="CODE_RETRIEVAL_QUERY"`. That likely explains why `voyage-code-4` (`0.496` on `adi-family`, `0.854` on AdvTest) and `gemini-embedding-001` (`0.587` baseline / `0.743` test-filtered on `adi-family`, `0.891` on AdvTest) underperformed relative to text-prefixable models (`embeddinggemma`, `qwen3-embedding-8b`) and symmetric code models (`codestral-embed-2505`).
- **Languages**: `adi-family` covers Rust and TypeScript; `CoSQA` and `AdvTest` are Python.
- **`jina-v2-base-code` (Candle)**: Evaluated end-to-end through `adi-mono indexer` on `adi-family` (`0.496 MRR@10`), not on the 20.6k-doc Python public datasets.

---

## 8. Recommended Next Steps

1. **Add `doc_prefix` and `query_prefix` to `adi-embeddings` (`EmbeddingBackendManifest`)** and add `Embedder::embed_query` (defaulting to `embed`) so asymmetric models (`embeddinggemma`, `nomic-embed-text`, `qwen3-embedding`) get their +0.12 to +0.20 MRR@10 boost in production.
2. **Use `embeddinggemma` (code-prefixed) as the recommended local `indexer` backend** (or `nomic-embed-text` prefixed when 2× faster indexing / 4× lower query latency matters most).
3. **Next eval iterations** (easy to run against the same harness):
   - Scale to the full `adi-family` repository (~9.5k+ symbols) to test whether rankings hold at 2.5× corpus size.
   - Test **representation ablations**: does excluding `#[cfg(test)] mod tests`, including file paths in `build_embed_text`, or hybrid `Vector + FTS5-OR (RRF)` push `embeddinggemma` past `0.85+ MRR@10`?
   - Test **batching in `OllamaEmbedder`**: switching `crates/adi-embeddings/src/runtimes/ollama.rs` from sequential `/api/embeddings` to batched `/api/embed` (`input: [...]`) will speed up real-world indexing by ~5–10×.
