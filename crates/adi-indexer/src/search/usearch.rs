// Copyright (c) 2024-2026 With ADI, Inc.
// SPDX-License-Identifier: BUSL-1.1
// See LICENSE file for details

use crate::error::{Error, Result};
use crate::search::VectorIndex;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::SystemTime;
use usearch::{Index, IndexOptions, MetricKind, ScalarKind};

pub struct UsearchIndex {
    index: Mutex<Loaded>,
    path: PathBuf,
    /// What an empty index is made from. The width in force is the loaded index's own.
    options: IndexOptions,
}

/// An index, and the file it was last loaded from or saved to.
struct Loaded {
    index: Index,
    file: Option<FileVersion>,
}

impl Deref for Loaded {
    type Target = Index;

    fn deref(&self) -> &Index {
        &self.index
    }
}

/// When a file was written and how long it is. Every save makes a new file, so this tells it from
/// the one before.
type FileVersion = (SystemTime, u64);

/// `usearch::Index` is not `Debug`; report what identifies this one instead of its contents.
impl std::fmt::Debug for UsearchIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UsearchIndex")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl UsearchIndex {
    /// Open the index with the parameters this crate embeds at: 768 dimensions
    /// (jina-embeddings-v2-base-code), and the HNSW settings that were measured against it.
    ///
    /// # Errors
    /// See [`with_config`](Self::with_config).
    pub fn open(embeddings_dir: &Path) -> Result<Self> {
        Self::with_config(embeddings_dir, 768, 16, 200, 100)
    }

    /// Open the index, choosing the vector width and the HNSW knobs: `m` is the connectivity,
    /// `ef_construction` the build-time expansion, `ef_search` the query-time one.
    ///
    /// # Errors
    /// [`Error::Index`] if usearch cannot build the index, load an existing file, or reserve
    /// capacity for a new one, or if an existing file holds vectors of another width.
    pub fn with_config(
        embeddings_dir: &Path,
        dimensions: usize,
        m: usize,
        ef_construction: usize,
        ef_search: usize,
    ) -> Result<Self> {
        let index = Self::open_stored(embeddings_dir, dimensions, m, ef_construction, ef_search)?;
        let stored = index.dimensions();
        if stored != dimensions {
            return Err(Error::Index(format!(
                "Stored vector dimension mismatch: expected {dimensions}, got {stored}"
            )));
        }
        Ok(index)
    }

    /// Open the index at the width its file has; `dimensions` is only the width of a new one.
    ///
    /// For a caller whose embedder may not be the one that filled the file: everything that does
    /// not embed still works on it, and [`reset`](VectorIndex::reset) makes room for the new one.
    ///
    /// # Errors
    /// [`Error::Index`] if usearch cannot build the index, load an existing file, or reserve
    /// capacity for a new one.
    pub fn open_stored(
        embeddings_dir: &Path,
        dimensions: usize,
        m: usize,
        ef_construction: usize,
        ef_search: usize,
    ) -> Result<Self> {
        let options = IndexOptions {
            dimensions,
            metric: MetricKind::Cos,
            quantization: ScalarKind::F32,
            connectivity: m,
            expansion_add: ef_construction,
            expansion_search: ef_search,
            multi: false,
        };

        let index = Self {
            index: Mutex::new(Self::empty(&options)?),
            path: embeddings_dir.join("symbols.idx"),
            options,
        };
        index.reload()?;
        Ok(index)
    }

    fn empty(options: &IndexOptions) -> Result<Loaded> {
        let index = Index::new(options)
            .map_err(|e| Error::Index(format!("Failed to create index: {e}")))?;
        index
            .reserve(10000)
            .map_err(|e| Error::Index(format!("Failed to reserve index capacity: {e}")))?;
        Ok(Loaded { index, file: None })
    }

    fn lock(&self) -> Result<MutexGuard<'_, Loaded>> {
        self.index.lock().map_err(|e| Error::Index(e.to_string()))
    }

    fn file_version(&self) -> Option<FileVersion> {
        let file = std::fs::metadata(&self.path).ok()?;
        Some((file.modified().ok()?, file.len()))
    }

    fn load(&self, index: &mut Loaded) -> Result<()> {
        // Before the file is read: if it is replaced in between, the next look at it has to find a
        // difference.
        index.file = self.file_version();
        if self.path.exists() {
            let path = self
                .path
                .to_str()
                .ok_or_else(|| Error::InvalidPath(self.path.display().to_string()))?;
            index
                .load(path)
                .map_err(|e| Error::Index(format!("Failed to load index: {e}")))?;
        }
        Ok(())
    }

    fn write(&self, index: &mut Loaded) -> Result<()> {
        // A torn in-place save would corrupt the previously durable vectors, which the
        // pending-update journal cannot reconstruct. Replace only after writing a full file.
        static NEXT_SAVE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let temporary = self.path.with_extension(format!(
            "idx.{}.{}.tmp",
            std::process::id(),
            NEXT_SAVE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let result = (|| {
            let path = temporary
                .to_str()
                .ok_or_else(|| Error::InvalidPath(temporary.display().to_string()))?;
            index
                .save(path)
                .map_err(|error| Error::Index(format!("Failed to save index: {error}")))?;
            std::fs::File::open(&temporary)?.sync_all()?;
            std::fs::rename(&temporary, &self.path)?;
            index.file = self.file_version();
            if let Some(parent) = self.path.parent() {
                std::fs::File::open(parent)?.sync_all()?;
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        result
    }
}

impl VectorIndex for UsearchIndex {
    fn reload(&self) -> Result<()> {
        let mut index = self.lock()?;
        self.load(&mut index)
    }

    fn refresh(&self) -> Result<bool> {
        let mut index = self.lock()?;
        let file = self.file_version();
        if file.is_none() || file == index.file {
            return Ok(false);
        }
        self.load(&mut index)?;
        Ok(true)
    }

    fn dimensions(&self) -> usize {
        self.lock().map(|idx| idx.dimensions()).unwrap_or(0)
    }

    fn reset(&self, dimensions: usize) -> Result<()> {
        let mut empty = Self::empty(&IndexOptions {
            dimensions,
            ..self.options.clone()
        })?;
        let mut index = self.lock()?;
        self.write(&mut empty)?;
        *index = empty;
        Ok(())
    }

    fn add(&self, id: i64, vector: &[f32]) -> Result<()> {
        let index = self.lock()?;

        if vector.len() != index.dimensions() {
            return Err(Error::Index(format!(
                "Vector dimension mismatch: expected {}, got {}",
                index.dimensions(),
                vector.len()
            )));
        }

        // Loading restores the saved vectors without spare insertion capacity. Grow here so
        // an incremental run can add symbols, and large fresh indexes can exceed the initial
        // reservation. Removed slots are reused by usearch before another slot is needed.
        if index.size() >= index.capacity() {
            let capacity = index.capacity().saturating_mul(2).max(1);
            index
                .reserve(capacity)
                .map_err(|e| Error::Index(format!("Failed to grow index capacity: {e}")))?;
        }

        index
            .add(id as u64, vector)
            .map_err(|e| Error::Index(format!("Failed to add vector: {e}")))?;

        Ok(())
    }

    fn remove(&self, id: i64) -> Result<()> {
        let index = self.lock()?;

        index
            .remove(id as u64)
            .map_err(|e| Error::Index(format!("Failed to remove vector: {e}")))?;

        Ok(())
    }

    fn search(&self, query: &[f32], limit: usize) -> Result<Vec<(i64, f32)>> {
        let index = self.lock()?;

        if query.len() != index.dimensions() {
            return Err(Error::Index(format!(
                "Query dimension mismatch: expected {}, got {}",
                index.dimensions(),
                query.len()
            )));
        }

        let results = index
            .search(query, limit)
            .map_err(|e| Error::Index(format!("Search failed: {e}")))?;

        Ok(results
            .keys
            .into_iter()
            .zip(results.distances)
            .map(|(k, d)| (k as i64, 1.0 - d)) // Convert distance to similarity
            .collect())
    }

    fn get_vector(&self, id: i64) -> Result<Option<Vec<f32>>> {
        let index = self.lock()?;

        let mut vector = vec![0f32; index.dimensions()];
        let found = index
            .get(id as u64, &mut vector[..])
            .map_err(|e| Error::Index(format!("Failed to read vector: {e}")))?;

        // `get` reports how many vectors it filled in; zero means the key is not in the index.
        Ok((found > 0).then_some(vector))
    }

    fn save(&self) -> Result<()> {
        let mut index = self.lock()?;
        self.write(&mut index)
    }

    fn count(&self) -> usize {
        self.lock().map(|idx| idx.size()).unwrap_or(0)
    }
}
