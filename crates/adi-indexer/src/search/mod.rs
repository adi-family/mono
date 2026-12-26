// Copyright (c) 2024-2026 With ADI, Inc.
// SPDX-License-Identifier: BUSL-1.1
// See LICENSE file for details

pub mod usearch;

#[cfg(test)]
mod tests;

use crate::embed::Embedder;
use crate::error::{Error, Result};
use crate::storage::Storage;
use crate::types::{File, SearchResult, Status, Symbol, SymbolId, SymbolKind};
use std::path::{Component, Path};
use std::sync::Arc;

/// Options controlling semantic [`search_with_options`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchOptions {
    /// Maximum number of results to return.
    pub limit: usize,
    /// Exclude unit test files, `mod tests` / `mod test` modules, and symbols nested inside them.
    /// Defaults to `true`.
    pub exclude_tests: bool,
    /// Exclude import/use statements, which name a thing in every file that uses it and so
    /// outrank the one place that defines it. Defaults to `true`.
    pub exclude_imports: bool,
}

impl SearchOptions {
    /// Default semantic search options for `limit` results (tests and imports excluded).
    #[must_use]
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            exclude_tests: true,
            exclude_imports: true,
        }
    }

    fn admits(self, symbol: &Symbol, storage: &dyn Storage) -> bool {
        !(self.exclude_imports && symbol.kind == SymbolKind::Import
            || self.exclude_tests && is_test_symbol(symbol, storage))
    }
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self::new(10)
    }
}

pub trait VectorIndex: std::fmt::Debug + Send + Sync {
    /// Refresh the last durable snapshot while the caller holds the project writer lock.
    fn reload(&self) -> Result<()>;
    /// Load the file again if another handle has replaced it since this one last loaded or saved
    /// it, and say whether it had been.
    ///
    /// This needs no lock, and vectors that were added here and not saved yet are safe from it:
    /// only the holder of the project writer lock adds any, and only the holder replaces the file.
    fn refresh(&self) -> Result<bool>;
    /// Width of the vectors held here, which is not the current embedder's once that has changed.
    fn dimensions(&self) -> usize;
    /// Replace the index with an empty one of this width.
    ///
    /// Durable on return. A vector of the new width that was journaled beside a file of the old
    /// one could never be replayed, and the replay is part of opening the index.
    fn reset(&self, dimensions: usize) -> Result<()>;
    fn add(&self, id: i64, vector: &[f32]) -> Result<()>;
    fn remove(&self, id: i64) -> Result<()>;
    fn search(&self, query: &[f32], limit: usize) -> Result<Vec<(i64, f32)>>;
    /// The stored vector for `id`, or `None` if it holds none.
    ///
    /// What makes "find symbols like this one" possible without re-embedding anything: the
    /// symbol's own vector goes back in as the query.
    fn get_vector(&self, id: i64) -> Result<Option<Vec<f32>>>;
    fn save(&self) -> Result<()>;
    fn count(&self) -> usize;
}

/// Whether the vectors in `index`, made by the model `status` has on record, are of `embedder`'s
/// kind.
///
/// Vectors of two models share no space, and with equal widths nothing else would say so: ranking
/// one against the other yields ordinary scores. An embedder of width 0 makes no vectors and so
/// has no quarrel with any width.
pub(crate) fn same_model(
    status: &Status,
    index: &dyn VectorIndex,
    embedder: &dyn Embedder,
) -> bool {
    let dimensions = embedder.dimensions() as usize;
    status.embedding_model == embedder.model_name()
        && (dimensions == 0 || dimensions == index.dimensions())
}

/// Whether `path` is a dedicated unit/integration test file.
#[must_use]
pub fn is_test_file(path: &Path) -> bool {
    if let Some(parent) = path.parent() {
        for component in parent.components() {
            if let Component::Normal(seg) = component
                && let Some(name) = seg.to_str()
                && matches!(name, "tests" | "test" | "__tests__")
            {
                return true;
            }
        }
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.ends_with("_tests.rs")
        || lower.ends_with("_test.rs")
        || lower == "tests.rs"
        || lower == "test.rs"
        || lower.ends_with(".test.ts")
        || lower.ends_with(".test.tsx")
        || lower.ends_with(".test.js")
        || lower.ends_with(".test.jsx")
        || lower.ends_with(".test.mjs")
        || lower.ends_with(".spec.ts")
        || lower.ends_with(".spec.tsx")
        || lower.ends_with(".spec.js")
        || lower.ends_with(".spec.jsx")
        || lower.ends_with(".spec.mjs")
        || (lower.starts_with("test_")
            && path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("py")))
        || lower.ends_with("_test.py")
        || lower.ends_with("_test.go")
}

fn is_test_module(symbol: &Symbol) -> bool {
    symbol.kind == SymbolKind::Module && matches!(symbol.name.as_str(), "tests" | "test")
}

/// Whether `symbol` is a unit test or lives inside a test file or `mod tests` / `mod test` module.
#[must_use]
pub fn is_test_symbol(symbol: &Symbol, storage: &dyn Storage) -> bool {
    if is_test_file(&symbol.file_path) || is_test_module(symbol) {
        return true;
    }
    let mut parent = symbol.parent_id;
    for _ in 0..16 {
        let Some(parent_id) = parent else {
            break;
        };
        let Ok(ancestor) = storage.get_symbol(parent_id) else {
            break;
        };
        if is_test_module(&ancestor) {
            return true;
        }
        parent = ancestor.parent_id;
    }
    false
}

pub async fn search(
    query: &str,
    limit: usize,
    storage: Arc<dyn Storage>,
    embedder: Arc<dyn Embedder>,
    index: Arc<dyn VectorIndex>,
) -> Result<Vec<SearchResult>> {
    search_with_options(query, SearchOptions::new(limit), storage, embedder, index).await
}

/// Rank the indexed symbols by how close their vectors are to `query`'s.
///
/// An index another model built is refused with an [`Error::Index`] that names both models, also
/// when it has become one since it was opened. One that was never indexed has no model on record,
/// and an embedder of width 0 reports for itself that it cannot embed.
pub async fn search_with_options(
    query: &str,
    options: SearchOptions,
    storage: Arc<dyn Storage>,
    embedder: Arc<dyn Embedder>,
    index: Arc<dyn VectorIndex>,
) -> Result<Vec<SearchResult>> {
    if options.limit == 0 {
        return Ok(vec![]);
    }

    if embedder.dimensions() != 0 {
        let mut status = storage.get_status()?;
        // A run for a new model first replaces the file and then puts the model on record. So the
        // record speaks for the vectors in memory only if it was read while their file was still
        // the current one.
        while index.refresh()? {
            status = storage.get_status()?;
        }
        if status.last_indexed.is_some() && !same_model(&status, index.as_ref(), embedder.as_ref())
        {
            return Err(Error::Index(format!(
                "the index was built with embedding model {} ({} dimensions), but the current \
                 one is {} ({}); run `adi-mono indexer index` to rebuild it",
                status.embedding_model,
                status.embedding_dimensions,
                embedder.model_name(),
                embedder.dimensions()
            )));
        }
    }

    // Generate query embedding using the asymmetric query hook.
    let query_vec = embedder.embed_query(query)?;

    if query_vec.is_empty() {
        return Ok(vec![]);
    }

    // Over-fetch when filtering, so that one lookup is usually enough to fill `options.limit`.
    let mut fetch_limit = if options.exclude_tests || options.exclude_imports {
        options
            .limit
            .saturating_mul(4)
            .max(options.limit.saturating_add(20))
    } else {
        options.limit
    };

    loop {
        // Search vector index directly (handles typos, natural language, etc.)
        let vector_results = index.search(&query_vec, fetch_limit)?;
        let exhausted = vector_results.len() < fetch_limit;

        let mut results = Vec::with_capacity(options.limit);
        for (id, score) in vector_results {
            if let Ok(symbol) = storage.get_symbol(SymbolId(id))
                && options.admits(&symbol, storage.as_ref())
            {
                results.push(SearchResult {
                    symbol,
                    score,
                    context: None,
                });
                if results.len() >= options.limit {
                    break;
                }
            }
        }

        // A name imported by hundreds of files can fill any fixed over-fetch with its imports.
        if exhausted || results.len() >= options.limit {
            return Ok(results);
        }
        fetch_limit = fetch_limit.saturating_mul(4);
    }
}

pub async fn search_symbols(
    query: &str,
    limit: usize,
    storage: Arc<dyn Storage>,
) -> Result<Vec<Symbol>> {
    storage.search_symbols_fts(query, limit)
}

pub async fn search_files(
    query: &str,
    limit: usize,
    storage: Arc<dyn Storage>,
) -> Result<Vec<File>> {
    storage.search_files_fts(query, limit)
}
