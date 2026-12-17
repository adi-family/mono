#!/usr/bin/env python3
"""
Generate publication-grade charts for the ADI Semantic Code Search blog post.
Reads directly from ../results.json, ../results_public.json, and ../results_ablations.json.
Styled with ADI's dark design tokens (design/tokens.css).
"""

from __future__ import annotations

import json
from pathlib import Path
import numpy as np
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.colors import LinearSegmentedColormap

# Paths
BLOG_DIR = Path(__file__).resolve().parent
EXP_DIR = BLOG_DIR.parent
CHART_DIR = BLOG_DIR / "charts"
CHART_DIR.mkdir(parents=True, exist_ok=True)

# ADI Design Tokens (design/tokens.css)
BG = "#161616"
BG_RAISE = "#1E1E1E"
LINE = "#2A2A2A"
LINE_STRONG = "#3A3A3A"
INK = "#ECEAE6"
INK_2 = "#A9A6A0"
INK_3 = "#6F6C67"
ACCENT = "#E8532A"      # ADI orange — winner highlight
OK = "#4CB77A"          # Green — positive gains / exclude_tests
WARN = "#E0A84B"        # Amber — current default / caution
ERR = "#E25C5C"         # Red — regression / hybrid RRF
OPENAI_COL = "#5E9ED6"  # Muted steel blue — paid OpenAI baselines
LOCAL_COL = "#7C7973"   # Neutral warm gray — other local Ollama models
LEXICAL_COL = "#4B4945" # Dim gray — SQLite FTS5 baselines

plt.rcParams.update({
    "figure.facecolor": BG,
    "axes.facecolor": BG,
    "axes.edgecolor": LINE_STRONG,
    "axes.labelcolor": INK_2,
    "axes.titlecolor": INK,
    "xtick.color": INK_2,
    "ytick.color": INK,
    "text.color": INK,
    "grid.color": LINE,
    "grid.linewidth": 0.8,
    "font.family": "sans-serif",
    "font.sans-serif": ["Helvetica Neue", "Arial", "DejaVu Sans"],
    "axes.spines.top": False,
    "axes.spines.right": False,
    "figure.dpi": 200,
    "savefig.dpi": 200,
    "savefig.facecolor": BG,
    "savefig.bbox": "tight",
    "savefig.pad_inches": 0.28,
})

# Load datasets
res_main = json.loads((EXP_DIR / "results.json").read_text())
res_pub = json.loads((EXP_DIR / "results_public.json").read_text())
res_abl = json.loads((EXP_DIR / "results_ablations.json").read_text())

# Friendly short names
SHORT_NAMES = {
    "embeddinggemma-prefix": "embeddinggemma (code prefix)",
    "qwen3-0.6b-instruct": "qwen3-embedding:0.6b (instruct)",
    "nomic-prefix": "nomic-embed-text (prefixed)",
    "embeddinggemma": "embeddinggemma (raw)",
    "openai-large": "text-embedding-3-large (OpenAI)",
    "bge-m3": "bge-m3 (raw)",
    "mxbai": "mxbai-embed-large (raw)",
    "qwen3-0.6b": "qwen3-embedding:0.6b (raw)",
    "openai-small": "text-embedding-3-small (OpenAI)",
    "nomic": "nomic-embed-text (raw)",
    "candle-jina": "jina-v2-base-code (Candle default)",
    "fts5-or": "SQLite FTS5 (OR-tokenized)",
    "fts5": "SQLite FTS5 (strict AND)",
}


def short_name(model_id: str, fallback: str) -> str:
    return SHORT_NAMES.get(model_id, fallback)


def add_title(fig_or_ax, title: str, subtitle: str, is_fig: bool = False):
    if is_fig:
        fig_or_ax.suptitle(title, x=0.02, y=0.99, ha="left", va="top",
                           fontsize=15, fontweight="bold", color=INK)
        fig_or_ax.text(0.02, 0.935, subtitle, ha="left", va="top",
                       fontsize=10, color=INK_2)
    else:
        fig_or_ax.set_title(title, loc="left", fontsize=14, fontweight="bold",
                            color=INK, pad=26)
        fig_or_ax.text(0.0, 1.03, subtitle, transform=fig_or_ax.transAxes,
                       ha="left", va="bottom", fontsize=9.8, color=INK_2)


def add_footer(fig, text: str = "Source: adi-family/experiment/code-search · 4,011 symbols (Rust + TypeScript) · 40 queries"):
    fig.text(0.01, -0.02, text, ha="left", va="top", fontsize=8.2, color=INK_3)


# ---------------------------------------------------------------------------
# Chart 1: Headline MRR@10 Leaderboard (adi-family)
# ---------------------------------------------------------------------------
def chart_01_headline():
    models = sorted(res_main["models"], key=lambda m: m["metrics"]["mrr10"])
    labels = [short_name(m["id"], m["label"]) for m in models]
    mrrs = [m["metrics"]["mrr10"] for m in models]
    hit1s = [m["metrics"]["hit1"] * 100 for m in models]
    hit10s = [m["metrics"]["hit10"] * 100 for m in models]

    colors = []
    for m in models:
        mid = m["id"]
        if mid == "embeddinggemma-prefix":
            colors.append(ACCENT)
        elif mid.startswith("openai"):
            colors.append(OPENAI_COL)
        elif mid == "candle-jina" or m.get("kind") == "candle":
            colors.append(WARN)
        elif mid.startswith("fts5"):
            colors.append(LEXICAL_COL)
        else:
            colors.append(LOCAL_COL)

    fig, ax = plt.subplots(figsize=(10.5, 6.4))
    y = np.arange(len(models))
    bars = ax.barh(y, mrrs, height=0.66, color=colors, edgecolor="none", zorder=3)

    ax.set_yticks(y)
    ax.set_yticklabels(labels, fontsize=9.8)
    for tick_label, m in zip(ax.get_yticklabels(), models):
        if m["id"] == "embeddinggemma-prefix":
            tick_label.set_fontweight("bold")
            tick_label.set_color(INK)
        elif m["id"].startswith("fts5"):
            tick_label.set_color(INK_3)

    ax.set_xlim(0, 1.18)
    ax.set_xlabel("MRR@10 (higher is better)", fontsize=10, labelpad=8)
    ax.xaxis.grid(True, linestyle="-", alpha=0.7, zorder=0)
    ax.set_axisbelow(True)
    ax.spines["left"].set_color(LINE_STRONG)
    ax.spines["bottom"].set_color(LINE_STRONG)

    for bar, mrr, h1, h10, m in zip(bars, mrrs, hit1s, hit10s, models):
        is_top = m["id"] == "embeddinggemma-prefix"
        txt_col = INK if is_top else INK_2
        weight = "bold" if is_top else "normal"
        annot = f"{mrr:.3f}   (Hit@1 {h1:.0f}% · Hit@10 {h10:.0f}%)" if mrr > 0 else "0.000   (0% — implicit AND drops NL queries)"
        ax.text(mrr + 0.012, bar.get_y() + bar.get_height() / 2,
                annot, va="center", ha="left", fontsize=8.8,
                color=txt_col, fontweight=weight)

    legend_handles = [
        mpatches.Patch(color=ACCENT, label="Top local model (Ollama, prefixed)"),
        mpatches.Patch(color=LOCAL_COL, label="Other local Ollama models"),
        mpatches.Patch(color=OPENAI_COL, label="OpenAI API (paid, 1536–3072d)"),
        mpatches.Patch(color=WARN, label="Current default (Candle)"),
        mpatches.Patch(color=LEXICAL_COL, label="SQLite FTS5 lexical"),
    ]
    ax.legend(handles=legend_handles, loc="lower right", frameon=True,
              facecolor=BG_RAISE, edgecolor=LINE_STRONG, fontsize=8.6,
              labelcolor=INK_2, borderpad=0.7)

    add_title(
        ax,
        "Free local models beat OpenAI 3072d on real-repo code search",
        "MRR@10 across 13 retrieval configs on adi-family (4,011 Rust + TypeScript symbols, 40 queries)",
    )
    add_footer(fig)
    fig.savefig(CHART_DIR / "01_headline_mrr.png")
    plt.close(fig)


# ---------------------------------------------------------------------------
# Chart 2: Task Prefix Impact (Same Weights, Raw vs Prefixed)
# ---------------------------------------------------------------------------
def chart_02_prefix_impact():
    by_id = {m["id"]: m for m in res_main["models"]}
    pairs = [
        ("nomic-embed-text\n(768d)", "nomic", "nomic-prefix", "search_document: / search_query:"),
        ("qwen3-embedding:0.6b\n(1024d)", "qwen3-0.6b", "qwen3-0.6b-instruct", "Instruct: Given a NL code search query..."),
        ("embeddinggemma\n(768d, 308M)", "embeddinggemma", "embeddinggemma-prefix", "title: none | text:  /  task: code retrieval | query:"),
    ]

    fig, ax = plt.subplots(figsize=(9.8, 4.4))
    y_pos = np.arange(len(pairs))

    # Reference line for OpenAI text-embedding-3-large
    openai_large = by_id["openai-large"]["metrics"]["mrr10"]
    ax.axvline(openai_large, color=OPENAI_COL, linestyle="--", linewidth=1.2, alpha=0.85, zorder=1)
    ax.text(openai_large - 0.008, 2.42, f"OpenAI text-embedding-3-large\n({openai_large:.3f} MRR@10, 3072d)",
            fontsize=8.5, color=OPENAI_COL, va="top", ha="right")

    for i, (name, raw_id, pref_id, prefix_desc) in enumerate(pairs):
        raw_mrr = by_id[raw_id]["metrics"]["mrr10"]
        pref_mrr = by_id[pref_id]["metrics"]["mrr10"]
        raw_h1 = by_id[raw_id]["metrics"]["hit1"] * 100
        pref_h1 = by_id[pref_id]["metrics"]["hit1"] * 100
        delta = pref_mrr - raw_mrr

        col_end = ACCENT if pref_id == "embeddinggemma-prefix" else OK
        # Connecting arrow/line
        ax.annotate(
            "", xy=(pref_mrr - 0.008, i), xytext=(raw_mrr + 0.008, i),
            arrowprops=dict(arrowstyle="-|>,head_width=0.35,head_length=0.55",
                            color=col_end, lw=2.4),
            zorder=3,
        )
        # Dots
        ax.scatter([raw_mrr], [i], s=110, color=LOCAL_COL, edgecolor=BG, linewidth=1.2, zorder=4)
        ax.scatter([pref_mrr], [i], s=130, color=col_end, edgecolor=BG, linewidth=1.2, zorder=5)

        # Value labels
        ax.text(raw_mrr - 0.012, i, f"{raw_mrr:.3f}", ha="right", va="center",
                fontsize=9.5, color=INK_2)
        ax.text(pref_mrr + 0.013, i, f"{pref_mrr:.3f}", ha="left", va="center",
                fontsize=10, fontweight="bold", color=INK)

        # Gain pill above arrow
        mid = (raw_mrr + pref_mrr) / 2
        ax.text(mid, i + 0.19, f"+{delta:.3f} MRR  (+{pref_h1 - raw_h1:.0f}pp Hit@1)",
                ha="center", va="bottom", fontsize=8.8, fontweight="bold", color=col_end)
        # Prefix text below
        ax.text(mid, i - 0.23, prefix_desc,
                ha="center", va="top", fontsize=7.9, color=INK_3, family="monospace")

    ax.set_yticks(y_pos)
    ax.set_yticklabels([p[0] for p in pairs], fontsize=10, color=INK)
    ax.set_xlim(0.42, 0.90)
    ax.set_ylim(-0.55, 2.55)
    ax.set_xlabel("MRR@10 on adi-family (same model weights, same corpus)", fontsize=10, labelpad=8)
    ax.xaxis.grid(True, linestyle="-", alpha=0.6, zorder=0)
    ax.set_axisbelow(True)

    # Legend
    h_raw = plt.Line2D([0], [0], marker="o", color="none", markerfacecolor=LOCAL_COL, markersize=8, label="Raw text (no prefix)")
    h_pref = plt.Line2D([0], [0], marker="o", color="none", markerfacecolor=OK, markersize=8, label="With asymmetric prefix")
    h_win = plt.Line2D([0], [0], marker="o", color="none", markerfacecolor=ACCENT, markersize=8, label="Winner (embeddinggemma code prefix)")
    ax.legend(handles=[h_raw, h_pref, h_win], loc="lower right", frameon=True,
              facecolor=BG_RAISE, edgecolor=LINE_STRONG, fontsize=8.5, labelcolor=INK_2)

    add_title(
        ax,
        "Task prefixes matter more than switching models",
        "Adding asymmetric doc/query prefixes jumps MRR@10 by +0.12 to +0.20 at zero runtime cost",
    )
    add_footer(fig)
    fig.savefig(CHART_DIR / "02_prefix_impact.png")
    plt.close(fig)


# ---------------------------------------------------------------------------
# Chart 3: Per-Category Heatmap (Where Models Break)
# ---------------------------------------------------------------------------
def chart_03_category_heatmap():
    by_id = {m["id"]: m for m in res_main["models"]}
    order = [
        "embeddinggemma-prefix",
        "qwen3-0.6b-instruct",
        "nomic-prefix",
        "embeddinggemma",
        "openai-large",
        "bge-m3",
        "mxbai",
        "qwen3-0.6b",
        "openai-small",
        "nomic",
        "candle-jina",
        "fts5-or",
    ]
    # Handle whatever id candle-jina actually has
    candle_id = next((m["id"] for m in res_main["models"] if "jina" in m["id"].lower() or "jina" in m["label"].lower()), None)
    order = [candle_id if x == "candle-jina" and candle_id else x for x in order]
    order = [x for x in order if x in by_id]

    cats = ["conceptual", "mechanism", "natural-language", "typescript", "error-edge"]
    cat_labels = ["Conceptual", "Mechanism", "Natural\nlanguage", "TypeScript", "Error &\nedge cases"]

    mat = np.zeros((len(order), len(cats)))
    for r, mid in enumerate(order):
        for c, cat in enumerate(cats):
            mat[r, c] = by_id[mid]["by_category"][cat]["mrr10"]

    # Custom dark-to-warm-green/orange colormap that stays legible in dark mode
    cmap = LinearSegmentedColormap.from_list(
        "adi_heat",
        ["#2A1B1B", "#4A2622", "#3A3528", "#2B4639", "#3B7A57", "#4CB77A"],
    )

    fig, ax = plt.subplots(figsize=(9.4, 6.6))
    plt.subplots_adjust(top=0.80)
    im = ax.imshow(mat, cmap=cmap, aspect="auto", vmin=0.10, vmax=0.90)

    ax.set_xticks(np.arange(len(cats)))
    ax.set_xticklabels(cat_labels, fontsize=9.8, color=INK)
    ax.xaxis.tick_top()
    ax.tick_params(axis="x", length=0, pad=8)

    ylabels = [short_name(mid, by_id[mid]["label"]) for mid in order]
    ax.set_yticks(np.arange(len(order)))
    ax.set_yticklabels(ylabels, fontsize=9.5)
    ax.tick_params(axis="y", length=0, pad=8)
    for tl, mid in zip(ax.get_yticklabels(), order):
        if mid == "embeddinggemma-prefix":
            tl.set_fontweight("bold")
            tl.set_color(ACCENT)

    # Cell borders
    ax.set_xticks(np.arange(-0.5, len(cats), 1), minor=True)
    ax.set_yticks(np.arange(-0.5, len(order), 1), minor=True)
    ax.grid(which="minor", color=BG, linestyle="-", linewidth=2.2)
    ax.tick_params(which="minor", bottom=False, left=False, top=False)
    for spine in ax.spines.values():
        spine.set_visible(False)

    # Annotate values
    for r in range(mat.shape[0]):
        for c in range(mat.shape[1]):
            val = mat[r, c]
            is_col_max = val >= mat[:, c].max() - 1e-6
            txt_col = "#FFFFFF" if val >= 0.55 else ("#F5A5A5" if val < 0.30 else INK_2)
            weight = "bold" if (is_col_max or r == 0) else "normal"
            ax.text(c, r, f"{val:.3f}", ha="center", va="center",
                    fontsize=9.3, color=txt_col, fontweight=weight)

    cbar = fig.colorbar(im, ax=ax, fraction=0.028, pad=0.03)
    cbar.outline.set_edgecolor(LINE_STRONG)
    cbar.ax.tick_params(labelsize=8.5, colors=INK_2)
    cbar.set_label("MRR@10", color=INK_2, fontsize=9)

    fig.suptitle("Where models break: per-category MRR@10", x=0.02, y=0.985,
                 ha="left", va="top", fontsize=14, fontweight="bold", color=INK)
    fig.text(0.02, 0.935,
             "embeddinggemma (code prefix) is the only model scoring >0.71 in every category; jina collapses on NL (0.223), nomic raw on TS (0.195)",
             ha="left", va="top", fontsize=9.3, color=INK_2)
    add_footer(fig)
    fig.savefig(CHART_DIR / "03_category_heatmap.png")
    plt.close(fig)


# ---------------------------------------------------------------------------
# Chart 4: Cross-Benchmark Generalization (adi-family vs CoSQA vs AdvTest)
# ---------------------------------------------------------------------------
def chart_04_cross_benchmark():
    main_by_id = {m["id"]: m["metrics"]["mrr10"] for m in res_main["models"]}
    cosqa_by_id = {m["id"]: m["metrics"]["ndcg10"] for m in res_pub["datasets"]["cosqa"]["models"]}
    adv_by_id = {m["id"]: m["metrics"]["ndcg10"] for m in res_pub["datasets"]["advtest"]["models"]}

    # Ordered by average rank (matching RESULTS.md Section 4.1)
    model_ids = [
        "embeddinggemma-prefix",
        "embeddinggemma",
        "qwen3-0.6b-instruct",
        "openai-large",
        "qwen3-0.6b",
        "mxbai",
        "nomic-prefix",
        "openai-small",
        "bge-m3",
        "nomic",
        "fts5-or",
    ]
    model_ids_rev = list(reversed(model_ids))
    labels = [short_name(mid, mid) for mid in model_ids_rev]

    fig, axes = plt.subplots(1, 3, figsize=(12.2, 6.3), sharey=True)
    plt.subplots_adjust(wspace=0.14, top=0.73)

    panels = [
        ("adi-family (Rust + TS)", "MRR@10 · 40q × 4,011", main_by_id, 0.96),
        ("CoSQA (Python web search)", "NDCG@10 · 500q × 20,604", cosqa_by_id, 0.52),
        ("AdvTest (anonymized Python)", "NDCG@10 · 500q × 5,000", adv_by_id, 1.04),
    ]

    y = np.arange(len(model_ids_rev))
    for ax, (ptitle, psub, data, xmax) in zip(axes, panels):
        vals = [data[mid] for mid in model_ids_rev]
        cols = []
        for mid in model_ids_rev:
            if mid == "embeddinggemma-prefix":
                cols.append(ACCENT)
            elif mid == "nomic-prefix":
                cols.append(WARN)  # Call out the nomic generalization drop!
            elif mid.startswith("openai"):
                cols.append(OPENAI_COL)
            elif mid == "fts5-or":
                cols.append(LEXICAL_COL)
            else:
                cols.append(LOCAL_COL)

        bars = ax.barh(y, vals, height=0.64, color=cols, zorder=3)
        ax.set_xlim(0, xmax)
        ax.xaxis.grid(True, linestyle="-", alpha=0.6, zorder=0)
        ax.set_axisbelow(True)
        ax.set_title(ptitle, loc="left", fontsize=11, fontweight="bold", color=INK, pad=16)
        ax.text(0.0, 1.015, psub, transform=ax.transAxes, fontsize=8.4, color=INK_3)

        for bar, v, mid in zip(bars, vals, model_ids_rev):
            bold = mid in ("embeddinggemma-prefix", "nomic-prefix")
            tcol = INK if mid == "embeddinggemma-prefix" else (WARN if mid == "nomic-prefix" else INK_2)
            ax.text(v + xmax * 0.018, bar.get_y() + bar.get_height() / 2,
                    f"{v:.3f}", va="center", ha="left", fontsize=8.7,
                    color=tcol, fontweight="bold" if bold else "normal")

    axes[0].set_yticks(y)
    axes[0].set_yticklabels(labels, fontsize=9.4)
    for tl, mid in zip(axes[0].get_yticklabels(), model_ids_rev):
        if mid == "embeddinggemma-prefix":
            tl.set_fontweight("bold")
            tl.set_color(ACCENT)
        elif mid == "nomic-prefix":
            tl.set_fontweight("bold")
            tl.set_color(WARN)

    legend_handles = [
        mpatches.Patch(color=ACCENT, label="embeddinggemma (code prefix) — #1 on all 3"),
        mpatches.Patch(color=WARN, label="nomic-embed-text (prefixed) — #3 on repo, drops on CoSQA/AdvTest"),
        mpatches.Patch(color=OPENAI_COL, label="OpenAI API (paid)"),
        mpatches.Patch(color=LOCAL_COL, label="Other local Ollama models"),
    ]
    fig.legend(handles=legend_handles, loc="upper left", bbox_to_anchor=(0.02, 0.915),
               ncol=2, frameon=False, fontsize=8.8, labelcolor=INK_2)

    fig.suptitle("External validation: embeddinggemma sweeps #1; nomic collapses on real code",
                 x=0.02, y=0.985, ha="left", va="top", fontsize=14, fontweight="bold", color=INK)
    add_footer(fig, "Source: adi-family/experiment/code-search · CoSQA (mteb/cosqa) · AdvTest (CodeXGLUE, anonymized & docstring-stripped)")
    fig.savefig(CHART_DIR / "04_cross_benchmark.png")
    plt.close(fig)


# ---------------------------------------------------------------------------
# Chart 5: Retrieval Pipeline Ablations (exclude_tests vs Hybrid RRF)
# ---------------------------------------------------------------------------
def chart_05_ablations():
    models = [
        ("embeddinggemma-prefix", "embeddinggemma\n(code prefix)"),
        ("qwen3-0.6b-instruct", "qwen3-0.6b\n(instruct)"),
        ("nomic-prefix", "nomic-embed-text\n(prefixed)"),
        ("openai-large", "text-embedding-3-large\n(OpenAI)"),
    ]
    variants = [
        ("baseline", "Baseline (all 4,011 symbols)", LOCAL_COL),
        ("+ exclude_tests", "+ Exclude unit tests (3,141 prod)", OK),
        ("+ hybrid_rrf (w=0.2)", "+ Hybrid RRF (w=0.2)", ERR),
        ("+ hybrid_rrf (w=0.2) + exclude_tests", "+ Hybrid RRF (w=0.2) + exclude tests", "#B86B5E"),
    ]

    lookup = {(r["model"], r["variant"]): r for r in res_abl["results"]}

    fig, ax = plt.subplots(figsize=(10.5, 5.4))
    x = np.arange(len(models))
    width = 0.19

    for idx, (vkey, vlabel, vcol) in enumerate(variants):
        vals = [lookup[(m[0], vkey)]["mrr10"] for m in models]
        offset = (idx - 1.5) * width
        bars = ax.bar(x + offset, vals, width=width * 0.92, label=vlabel, color=vcol, zorder=3)
        for bar, v, (mid, _) in zip(bars, vals, models):
            # Highlight the best bar (0.851)
            is_best = (mid == "embeddinggemma-prefix" and vkey == "+ exclude_tests")
            ax.text(bar.get_x() + bar.get_width() / 2, v + 0.012,
                    f"{v:.3f}", ha="center", va="bottom",
                    fontsize=8.4, fontweight="bold" if (vkey == "+ exclude_tests" or is_best) else "normal",
                    color=OK if vkey == "+ exclude_tests" else INK_2)

    # Callout annotation for 0.851 / 100% Hit@5
    ax.annotate(
        "0.851 MRR@10\n75% Hit@1 · 100% Hit@5 (40/40)",
        xy=(0 - 0.5 * width, 0.855),
        xytext=(0.55, 0.92),
        ha="left", va="center",
        fontsize=9, fontweight="bold", color=OK,
        bbox=dict(boxstyle="round,pad=0.4", facecolor=BG_RAISE, edgecolor=OK, lw=1.0),
        arrowprops=dict(arrowstyle="->", color=OK, lw=1.2, connectionstyle="arc3,rad=-0.12"),
    )

    ax.set_xticks(x)
    ax.set_xticklabels([m[1] for m in models], fontsize=9.8, color=INK)
    ax.set_ylim(0, 1.03)
    ax.set_ylabel("MRR@10 on adi-family", fontsize=10)
    ax.yaxis.grid(True, linestyle="-", alpha=0.65, zorder=0)
    ax.set_axisbelow(True)

    ax.legend(loc="upper right", frameon=True, facecolor=BG_RAISE,
              edgecolor=LINE_STRONG, fontsize=8.6, labelcolor=INK_2, borderpad=0.7)

    add_title(
        ax,
        "Excluding unit tests boosts every model; naive Hybrid RRF hurts every model",
        "Removing 870 test symbols (21.7%) adds +0.05 to +0.12 MRR@10; fusing metadata-only FTS5 drops -0.12 to -0.16",
    )
    add_footer(fig)
    fig.savefig(CHART_DIR / "05_ablations.png")
    plt.close(fig)


# ---------------------------------------------------------------------------
# Chart 6: Speed vs Quality Pareto Frontier (Query Latency vs MRR@10)
# ---------------------------------------------------------------------------
def chart_06_speed_vs_quality():
    # Exclude lexical baselines (no embedding latency / 0 MRR)
    pts = [m for m in res_main["models"] if not m["id"].startswith("fts5")]

    fig, ax = plt.subplots(figsize=(10.0, 5.6))

    # Manual label offsets (dx_pts, dy_pts, ha) to guarantee zero overlap
    offsets = {
        "embeddinggemma-prefix": (-12, 4, "right"),
        "qwen3-0.6b-instruct": (12, 4, "left"),
        "nomic-prefix": (12, -2, "left"),
        "embeddinggemma": (12, -6, "left"),
        "openai-large": (12, 4, "left"),
        "bge-m3": (-12, 2, "right"),
        "mxbai": (12, 2, "left"),
        "qwen3-0.6b": (-12, -4, "right"),
        "openai-small": (-12, -4, "right"),
        "nomic": (12, 0, "left"),
    }

    for m in pts:
        mid = m["id"]
        lat = m["performance"]["query_p50_ms"]
        mrr = m["metrics"]["mrr10"]
        idx_s = m["performance"].get("index_seconds") or 80.0
        dims = m.get("dimensions") or 768

        if mid == "embeddinggemma-prefix":
            col, size, edge = ACCENT, 220, "#FFFFFF"
        elif mid.startswith("openai"):
            col, size, edge = OPENAI_COL, 170, BG
        elif "jina" in mid.lower() or m.get("kind") == "candle":
            col, size, edge = WARN, 160, BG
        elif mid in ("nomic-prefix", "qwen3-0.6b-instruct"):
            col, size, edge = OK, 165, BG
        else:
            col, size, edge = LOCAL_COL, 120, BG

        ax.scatter([lat], [mrr], s=size, color=col, edgecolor=edge, linewidth=1.2, zorder=4)

        dx, dy, ha = offsets.get(mid, (-10, 6, "right"))
        lbl = short_name(mid, m["label"]).replace(" (OpenAI)", "").replace(" (Candle default)", " (Candle*)")
        extra = f"\n{lat:.0f}ms · {idx_s:.0f}s index · {dims}d" if mid in ("embeddinggemma-prefix", "nomic-prefix", "openai-large") else ""
        ax.annotate(
            f"{lbl}{extra}",
            xy=(lat, mrr),
            xytext=(dx, dy),
            textcoords="offset points",
            ha=ha, va="center",
            fontsize=8.6 if mid not in ("embeddinggemma-prefix", "nomic-prefix") else 9.0,
            fontweight="bold" if mid in ("embeddinggemma-prefix", "nomic-prefix") else "normal",
            color=INK if mid in ("embeddinggemma-prefix", "nomic-prefix", "qwen3-0.6b-instruct") else INK_2,
            zorder=5,
        )

    # Pareto frontier dashed line: nomic-prefix -> embeddinggemma-prefix
    by_id = {m["id"]: m for m in pts}
    p1 = (by_id["nomic-prefix"]["performance"]["query_p50_ms"], by_id["nomic-prefix"]["metrics"]["mrr10"])
    p2 = (by_id["embeddinggemma-prefix"]["performance"]["query_p50_ms"], by_id["embeddinggemma-prefix"]["metrics"]["mrr10"])
    ax.plot([p1[0], p2[0]], [p1[1], p2[1]], linestyle=":", color=ACCENT, linewidth=1.5, alpha=0.8, zorder=2)

    ax.set_xscale("log")
    ax.set_xlim(15, 1150)
    ax.set_ylim(0.45, 0.865)
    ax.set_xticks([20, 30, 50, 100, 200, 300, 500, 800])
    ax.get_xaxis().set_major_formatter(plt.ScalarFormatter())
    ax.set_xlabel("Query p50 latency in ms (log scale — lower is faster)", fontsize=10, labelpad=8)
    ax.set_ylabel("MRR@10 on adi-family (higher is better)", fontsize=10)
    ax.grid(True, linestyle="-", alpha=0.6, zorder=0)
    ax.set_axisbelow(True)

    # Subtle "better" arrow in top-left corner (drawn arrow, no unicode glyph issues)
    ax.annotate(
        "Faster & more accurate",
        xy=(16.5, 0.854),
        xytext=(22.0, 0.840),
        fontsize=8.8, color=OK, fontweight="bold",
        arrowprops=dict(arrowstyle="->", color=OK, lw=1.4),
    )

    legend_handles = [
        mpatches.Patch(color=ACCENT, label="Best overall (embeddinggemma, code prefix)"),
        mpatches.Patch(color=OK, label="Other Pareto / top local (prefixed)"),
        mpatches.Patch(color=LOCAL_COL, label="Other local Ollama models (raw)"),
        mpatches.Patch(color=OPENAI_COL, label="OpenAI API (HTTPS round-trip)"),
        mpatches.Patch(color=WARN, label="Candle CLI default (*includes startup)"),
    ]
    ax.legend(handles=legend_handles, loc="upper right", frameon=True,
              facecolor=BG_RAISE, edgecolor=LINE_STRONG, fontsize=8.3, labelcolor=INK_2)

    add_title(
        ax,
        "Speed vs. quality: local models own the Pareto frontier",
        "Query p50 latency vs. MRR@10 on Apple Silicon (M-series) — faster and more accurate than HTTPS API calls",
    )
    add_footer(fig, "Source: adi-family/experiment/code-search · *jina-v2-base-code (Candle) measured end-to-end via CLI (includes process + model load)")
    fig.savefig(CHART_DIR / "06_speed_vs_quality.png")
    plt.close(fig)


if __name__ == "__main__":
    chart_01_headline()
    chart_02_prefix_impact()
    chart_03_category_heatmap()
    chart_04_cross_benchmark()
    chart_05_ablations()
    chart_06_speed_vs_quality()
    print(f"Generated 6 charts in {CHART_DIR}")
