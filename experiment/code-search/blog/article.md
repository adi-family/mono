---
title: "A 308M Local Model Beat OpenAI 3072d on Code Search — Here's What Actually Mattered"
date: "2026-12-16"
description: "We benchmarked 13 retrieval setups across a real Rust/TypeScript monorepo, CoSQA, and AdvTest. Asymmetric task prefixes and filtering out unit tests mattered more than paying for 4× larger vectors — and naive Hybrid RRF hurt every single model."
tags: ["code-search", "embeddings", "local-ai", "benchmarks", "adi"]
---

# A 308M Local Model Beat OpenAI 3072d on Code Search — Here's What Actually Mattered

When we set out to improve semantic code search in ADI (`adi-indexer`), we started with the usual engineering assumptions:

1. A paid 3072-dimensional cloud model (`text-embedding-3-large`) would probably set the quality ceiling.
2. Adding hybrid search (Vector + SQLite FTS5 via Reciprocal Rank Fusion) would be an easy boost on top.
3. Whatever ranked best on our own repository would be safe to ship as the default.

We built an evaluation suite across our own Rust + TypeScript monorepo (`adi-family`) and cross-checked every model against two public Python benchmarks (**CoSQA** and **AdvTest**). Almost every assumption we started with turned out to be backwards.

> **TL;DR — The five findings that changed our roadmap**
> - **A free, local 308M model (`embeddinggemma`, 768d) swept #1 across all three benchmarks**, beating OpenAI `text-embedding-3-large` (3072d) by **+0.192 MRR@10** on our repo, **+0.120 NDCG@10** on CoSQA, and **+0.106 NDCG@10** on anonymized AdvTest.
> - **Adding 30 characters of asymmetric task prefix jumped MRR@10 by +0.12 to +0.20** on the exact same model weights — at zero runtime cost.
> - **Excluding unit tests (21.7% of symbols) boosted every single model by +0.05 to +0.12 MRR@10**, pushing `embeddinggemma` to **0.851 MRR@10**, **75.0% Hit@1**, and **100% Hit@5 (40/40)**.
> - **Naive Hybrid RRF with metadata-only FTS5 hurt every model by −0.12 to −0.16 MRR@10**, even after removing stopwords and dialing the lexical weight down to `0.2`.
> - **External benchmarks saved us from a trap**: `nomic-embed-text` placed #3 on our well-documented repo (`0.697`), then collapsed to the bottom of the pack on CoSQA (`0.255`) and AdvTest (`0.548`).

---

## 1. The setup: real symbols, not toy snippets

Benchmarks often drift from production because they embed clean, isolated functions instead of whatever a real indexer actually produces. We wanted to measure `adi-indexer` as it really runs:

- **Internal corpus (`adi-family`)**: 141 real source files parsed by tree-sitter into **4,011 symbols** (2,634 Rust across 6 crates + 1,377 TypeScript across `oauth-router`, `channel-router`, and `design/elements`), with `0` parse errors.
- **Document representation**: Exact `build_embed_text` output from `adi-indexer`:
  ```text
  {kind} {name} | {signature} | {doc_comment} | {body[:1200B]} | {declaration}
  ```
- **Internal query set**: 40 hand-crafted, rationale-documented queries in `queries.json`, split evenly across 5 categories (8 each): `conceptual`, `mechanism`, `natural-language`, `typescript`, and `error-edge`. Example (`C01`): *"detect duplicated code with similar syntax tree shape ignoring variable names"* → `clones.rs::near`, `clones.rs::exact`, `structure.rs::fingerprint`.
- **External validation**:
  - **CoSQA (`mteb/cosqa`)**: 500 real web-search queries × 20,604 Python functions (official MTEB-Code / CoIR test split).
  - **AdvTest (`CodeXGLUE`)**: 500 queries × 5,000 Python functions where all function and variable names are anonymized (`def Func(arg_0): ...`) and docstrings are AST-stripped so lexical overlap cannot cheat.
- **Hardware**: Apple Silicon MacBook Pro (local Ollama + local Candle; OpenAI over HTTPS).

---

## 2. Free local models sweep the leaderboard

We evaluated 13 retrieval configurations on `adi-family`: 8 local Ollama setups, 2 OpenAI API models (`text-embedding-3-small` and `text-embedding-3-large`), our existing Candle default (`jina-v2-base-code`), and 2 SQLite FTS5 lexical baselines.

![Headline MRR@10 across 13 retrieval configurations on adi-family](charts/01_headline_mrr.png)

The top four configurations are all **free, local 768d–1024d models running via Ollama**:

| Model | Dims | MRR@10 | Hit@1 | Hit@5 | Hit@10 | NDCG@10 | Index (s) | Query p50 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **embeddinggemma (code prefix)** | 768 | **0.804** | **68%** | **95%** | **100%** | **0.752** | 67.3s | 105ms |
| **qwen3-embedding:0.6b (instruct)** | 1024 | **0.707** | 57% | 88% | 95% | 0.685 | 139.3s | 100ms |
| **nomic-embed-text (prefixed)** | 768 | **0.697** | 55% | 88% | 98% | 0.666 | **41.9s** | **23ms** |
| embeddinggemma (raw) | 768 | 0.682 | 52% | 88% | 98% | 0.674 | 76.7s | 104ms |
| text-embedding-3-large (OpenAI) | 3072 | 0.612 | 50% | 75% | 85% | 0.573 | 60.7s | 312ms |
| text-embedding-3-small (OpenAI) | 1536 | 0.539 | 32% | 80% | 90% | 0.549 | 37.1s | 264ms |
| jina-v2-base-code (Candle default)\* | 768 | 0.496 | 38% | 68% | 75% | 0.475 | 151.2s\* | 721ms\* |
| SQLite FTS5 (OR-tokenized) | — | 0.318 | 20% | 42% | 57% | 0.347 | — | 1ms |
| SQLite FTS5 (strict AND) | — | 0.000 | 0% | 0% | 0% | 0.000 | — | 0ms |

*\*`jina-v2-base-code (Candle)` was measured end-to-end through the `adi-mono indexer` CLI (`151.2s` includes tree-sitter parsing + SQLite + USearch; `721ms` includes per-invocation CLI process startup + model load).*

Two things jump off the chart immediately:

1. **`embeddinggemma` (308M params, 768d) with its code-retrieval prefix hits 0.804 MRR@10 and 100% Hit@10 (40/40)** — beating OpenAI's 3072d `text-embedding-3-large` (`0.612`) by **+0.192 MRR@10** and beating our previous Candle default (`0.496`) by **+0.308 MRR@10**.
2. **Local models also own the speed-vs-quality Pareto frontier.** Because there is no HTTPS round-trip, `embeddinggemma` answers queries in **105ms p50** (3× faster than OpenAI's 312ms) with **4× smaller vectors** (768d vs. 3072d).

![Speed vs. quality Pareto frontier on Apple Silicon](charts/06_speed_vs_quality.png)

Also worth noting: `adi-indexer`'s strict SQLite FTS5 `MATCH` scored **0.000 MRR@10** on natural-language queries because FTS5 defaults to implicit `AND` across `(name, description, doc_comment)`. Joining query tokens with `OR` immediately recovers `0.318 MRR@10` in `1ms`.

---

## 3. The highest-leverage fix wasn't a new model — it was 30 characters of prefix

Today, most local embedding wrappers (including our own `adi-embeddings` crate) send **raw text** for both documents and queries. For modern asymmetric embedding models, that silently throws away a massive slice of accuracy.

When we added each model's official asymmetric document/query prefix — **keeping the exact same model weights and corpus** — every prefix-trained model jumped dramatically:

![Asymmetric task prefix impact on identical model weights](charts/02_prefix_impact.png)

| Model | Raw MRR@10 | Prefixed MRR@10 | Gain | Hit@1 Gain | Prefix Used |
|---|---:|---:|---:|---:|---|
| `nomic-embed-text` | 0.501 | **0.697** | **+0.196** | +20pp (35% → 55%) | `search_document:` / `search_query:` |
| `qwen3-embedding:0.6b` | 0.576 | **0.707** | **+0.131** | +17pp (40% → 57%) | `Instruct: Given a natural language code search query…\nQuery: ` |
| `embeddinggemma` | 0.682 | **0.804** | **+0.122** | +15pp (52.5% → 67.5%) | `title: none \| text: ` / `task: code retrieval \| query: ` |

Look at the dashed OpenAI line in the chart above: both `nomic-embed-text` and `qwen3-embedding:0.6b` **crossed from well below `text-embedding-3-large` to well above it** purely by prepending a static string. Adding `doc_prefix` and `query_prefix` to an embedding client is a 10-line change with zero runtime overhead and a +0.12 to +0.20 MRR@10 payoff.

---

## 4. Where models actually break

Aggregate MRR hides failure modes. Splitting `adi-family` by query category shows *why* certain models feel flaky in real use:

![Per-category MRR@10 heatmap across all models](charts/03_category_heatmap.png)

- **`jina-v2-base-code`** looks great on TypeScript (`0.781`) where query words overlap code identifiers, but collapses on `natural-language` (`0.223`) and `error-edge` (`0.375`).
- **`nomic-embed-text` (raw)** collapses on TypeScript (`0.195`) — adding its prefix more than triples TypeScript MRR@10 to `0.606`.
- **`qwen3-embedding:0.6b` (instruct)** takes #1 on TypeScript (`0.844`) and delivers the cleanest cosine score separation (`+0.367` on `adi-family`, `+0.467` on CoSQA).
- **`embeddinggemma` (code prefix)** is the only model scoring above **0.71 in every single category** (`0.713`–`0.875`). No weak spots.

---

## 5. External validation saved us from a bad recommendation

Forty queries on your own repo is enough to form a hypothesis, not enough to ship a default. So we ran the same models on two established public Python benchmarks: **CoSQA** (500 real web queries × 20,604 functions) and **AdvTest** (500 queries × 5,000 anonymized, docstring-stripped functions).

![Cross-benchmark comparison across adi-family, CoSQA, and AdvTest](charts/04_cross_benchmark.png)

That single chart paid for the entire evaluation:

1. **`embeddinggemma` (code prefix) sweeps #1 across all three benchmarks.** Even when every function name, variable name, and docstring is stripped out in `AdvTest`, a 308M local 768d model hits **0.897 NDCG@10 (83.4% Hit@1)** — beating OpenAI's 3072d `text-embedding-3-large` (`0.791`) by **+0.106**, and beating it on CoSQA (`0.419` vs `0.299`) by **+0.120**. Its code-retrieval prefix helps on every single dataset (`+0.122` on `adi-family`, `+0.057` on CoSQA, `+0.027` on AdvTest).
2. **`nomic-embed-text` does *not* generalize to real code semantics.** On `adi-family`, `nomic-embed-text (prefixed)` placed #3 (`0.697`) and looked like an attractive "fast default" at 23ms latency. On CoSQA (`0.255`) and AdvTest (`0.548`), it dropped to the bottom of the vector pack. Our Rust codebase has rich English doc comments and descriptive identifiers; once those prose crutches disappear, `nomic` struggles to read code structure. Without external validation, we would have recommended it for general code search.
3. **`qwen3-embedding:0.6b` is the consistent #2** (`0.707` / `0.360` / `0.792`), with the cleanest score separation (`+0.367` to `+0.467`), at ~2× the indexing time of `embeddinggemma`.

---

## 6. What a developer actually sees (and a quirk in `mteb/cosqa`)

Aggregate MRR@10 is useful for comparing models, but when a developer or coding agent runs a search, they care about one thing: *how far down the list do I have to read?*

Here is the exact rank distribution for **`embeddinggemma` (code prefix)**:

| Benchmark | #1 | Top 2 | Top 3 | Top 5 | Top 10 | Median | p90 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`adi-family`** (40q × 4,011 symbols) | **67.5%** | 87.5% | **92.5%** | **95.0%** | **100.0%** | #1 | #3 |
| **`adi-family` + `exclude_tests`** (3,141 prod) | **75.0%** | — | **92.5%** | **100.0%** | **100.0%** | #1 | #3 |
| **`AdvTest`** (500q × 5,000 anonymized) | **83.4%** | 88.6% | **91.0%** | **94.4%** | **95.8%** | #1 | #3 |
| **`CoSQA` (unique-code ties counted)**\* | **58.6%** | 65.2% | **67.4%** | **71.8%** | **81.0%** | #1 | #20 |

> **A subtle quirk in `mteb/cosqa`**: Why did `embeddinggemma` score `0.419 NDCG@10` / `17% Hit@1` on the strict CoSQA table while hitting `83.4% Hit@1` on AdvTest? We inspected the misses and found that the official 20,604-row `mteb/cosqa` corpus contains only **6,267 unique Python snippets**. The same function appears 3–10× under different doc IDs across partitions, so **426 of 500 test queries have exact-text duplicates with identical cosine scores**. Under strict doc-ID tie-breaking, an earlier duplicate ID lands at #1 while the labelled test ID lands at #6–#10. Counting exact-text ties as a hit — which reflects what a human or agent actually sees — puts the exact right function at **#1 on 58.6% of queries** and in the **top 10 on 81.0%**.

---

## 7. Two pipeline ablations that flipped our roadmap

Before touching model selection, two engineering questions always come up in code search:

1. **Should we exclude unit tests from semantic search?**
2. **Does Hybrid RRF (Vector + BM25/FTS5) beat pure vector search?**

We tested both directly on the cached `adi-family` vectors via `eval_ablations.py`. Out of 4,011 indexed symbols, **870 (21.7%)** are unit tests (`#[cfg(test)]` blocks, `mod tests`, `*_tests.rs`, `*.test.ts`). For Hybrid RRF (`k=60`), we gave SQLite FTS5 its fairest shot: stopword-filtered `OR`-tokenized `symbols_fts` at gentle (`w=0.2`) and moderate (`w=0.5`) weights.

![Retrieval pipeline ablations: excluding unit tests vs. Hybrid RRF](charts/05_ablations.png)

The results were completely unambiguous across all four flagship models:

### 1. Excluding unit tests is a universal, zero-cost win (+0.05 to +0.12 MRR@10)

Every model improved when test symbols were filtered out:

- **`embeddinggemma` (code prefix)**: `0.804` → **`0.851` MRR@10**, **75.0% Hit@1**, **100.0% Hit@5 (40/40 in the top 5)**
- **`qwen3-embedding:0.6b` (instruct)**: `0.707` → **`0.756` MRR@10**, **100.0% Hit@10**
- **`nomic-embed-text` (prefixed)**: `0.697` → **`0.755` MRR@10**
- **`text-embedding-3-large` (OpenAI)**: `0.612` → **`0.733` MRR@10** (+15pp Hit@1)

Why? Because unit tests are literally written to describe *what* a function does in plain English (`a_symbol_body_is_capped_on_a_character_boundary`), so they directly compete with the implementation for #1. On query `N07` (*"smoke test an embedding provider right now and check vector width and latency"*), `embeddinggemma` ranked `indexer/mod.rs::tests` (#1) and `ollama.rs::tests` (#2) ahead of the actual implementation `ondemand.rs::ask` (#3) purely because the query contained the word "test". Filtering tests out of default semantic search (with an opt-in `--include-tests` flag) is an immediate, free upgrade.

### 2. Naive Hybrid RRF with `symbols_fts` *hurts* every single model (−0.12 to −0.16 MRR@10)

Even after removing stopwords and dialing the FTS weight down to `w=0.2`, fusing `symbols_fts` via RRF dragged down every model (`0.851 → 0.696` on `embeddinggemma`; `0.733 → 0.606` on OpenAI `3-large`).

The reason is structural: `symbols_fts` only indexes `(name, description, doc_comment)` — **not function bodies**. On conceptual or natural-language queries, it injects high-rank partial keyword hits that displace much stronger semantic matches. Hybrid search only pays off if lexical search is either reserved for exact-identifier lookups or backed by a full-body BM25 index.

---

## 8. Bonus: cosine score separation for thresholding

If you feed code search results to an autonomous coding agent, you want to know when *nothing* in the index is relevant so you can drop noise instead of stuffing the context window.

Both top local models maintain clean separation ($\Delta\text{cos} = \text{mean}_{\text{rel}} - \text{mean}_{\text{nonrel}}$) between true hits and background symbols:

- **`qwen3-embedding:0.6b` (instruct)**: `+0.367` on `adi-family`, `+0.467` on CoSQA, `+0.409` on AdvTest.
- **`embeddinggemma` (code prefix)**: `+0.302` on `adi-family`, `+0.383` on CoSQA, `+0.430` on AdvTest.
- By contrast, `nomic-embed-text` (`+0.112` to `+0.191`) and `bge-m3` (`+0.140` to `+0.225`) compress relevant and irrelevant scores much closer together, making fixed confidence thresholds brittle.

---

## 9. Scope, limitations, and what we're shipping next

To be transparent about what this benchmark does and doesn't cover:

- **Paid comparison scope**: Our paid baselines are OpenAI's general-purpose `text-embedding-3-small` and `text-embedding-3-large`. Dedicated paid code-embedding APIs (`voyage-code-4`, `codestral-embed-2505`) were not benchmarked here and remain future work.
- **Languages**: `adi-family` covers Rust and TypeScript; `CoSQA` and `AdvTest` are Python.
- **`jina-v2-base-code` (Candle)**: Evaluated end-to-end through `adi-mono indexer` on `adi-family` (`0.496 MRR@10`), not on the 20.6k-doc Python public datasets.

Based on these results, here are the three concrete changes we're wiring into `adi-embeddings` and `adi-indexer`:

1. **Add `doc_prefix` and `query_prefix` to `EmbeddingBackendManifest`** (plus `Embedder::embed_query`) so asymmetric models like `embeddinggemma` and `qwen3-embedding` get their +0.12 to +0.20 MRR@10 boost in production.
2. **Exclude unit tests by default in semantic search (`--exclude-tests`)** — a free +0.05 to +0.12 MRR@10 win that cuts index noise by 21.7% and gets `embeddinggemma` to **100% Hit@5**.
3. **Switch `OllamaEmbedder` to batched `/api/embed`** (`input: [...]`) instead of sequential `/api/embeddings` calls, speeding up local indexing by ~5–10×.

---

### Reproduce the benchmark

Everything — corpus extraction, the 40 rationale-documented queries, public dataset runners, ablations, raw JSON dumps, and the chart generator — lives under `experiment/code-search/` in `adi-family`:

```bash
python3 experiment/code-search/corpus.py --rebuild
python3 experiment/code-search/eval.py
python3 experiment/code-search/eval_public.py
python3 experiment/code-search/eval_ablations.py
python3 experiment/code-search/blog/generate_charts.py
```
