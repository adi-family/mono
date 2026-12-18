//! Embedding-based similarity over stored knowledge note vectors.
//!
//! Every operation here compares vectors that are **already stored** on disk — it never loads an
//! embedding model (~300MB of weights) just to compare two notes that were already embedded.
//! Vectors from different models are never compared: every scan filters to a single model name,
//! matching [`crate::Backend::search_vectors`].
//!
//! Backends are always opened and dropped **one base at a time**, never held open in a vector
//! across every base: a machine with dozens of agents can easily have 100+ SQLite knowledge bases
//! (each consuming up to 3 file descriptors in WAL mode), which would otherwise exhaust macOS's
//! default per-process FD limit (`EMFILE`).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::KnowledgeStore;
use crate::backend::Query;
use crate::error::{Error, Result};
use crate::note::{Hit, Knowledge};
use crate::scope::BaseId;

/// Default maximum number of similar notes returned for one target note.
pub const DEFAULT_SIMILAR_LIMIT: usize = 10;

/// Default cosine similarity floor for pairwise similarity / duplicate scanning.
pub const DEFAULT_PAIR_MIN_SCORE: f32 = 0.55;

/// Default maximum number of pairs returned by [`KnowledgeStore::similar_pairs`].
pub const DEFAULT_PAIR_LIMIT: usize = 50;

/// Hard cap on notes scanned in a single pairwise O(N^2) pass so large stores stay responsive.
pub const MAX_PAIR_SCAN_NOTES: usize = 1000;

/// Default cosine similarity floor for edges and clusters in [`KnowledgeStore::similarity_map`].
pub const DEFAULT_MAP_MIN_SCORE: f32 = 0.55;

/// Default maximum number of notes placed on the 2D similarity map.
pub const DEFAULT_MAP_MAX_POINTS: usize = 300;

/// Maximum similarity edges kept per node on the 2D map so the graph stays readable.
const MAX_EDGES_PER_NODE: usize = 5;

/// Total cap on similarity edges returned for the 2D map.
const MAX_MAP_EDGES: usize = 600;

/// Answer to [`KnowledgeStore::similar_notes`]: notes semantically closest to one target note.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SimilarNotesResult {
    /// Target note's base.
    pub base: BaseId,
    /// Target note's id.
    pub id: String,
    /// The embedding model whose vectors were compared (`None` if target note is not embedded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Bases searched.
    #[serde(default)]
    pub bases: Vec<BaseId>,
    /// Similar notes ranked highest cosine similarity first, excluding the target note itself.
    pub hits: Vec<Hit>,
}

/// One similar pair of distinct notes ranked by their best chunk-to-chunk cosine similarity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SimilarPair {
    /// First note in the pair.
    pub a: Knowledge,
    /// Second note in the pair.
    pub b: Knowledge,
    /// Best chunk-to-chunk cosine similarity in `0.0..=1.0`.
    pub score: f32,
    /// Best-matching chunk index on note `a`.
    #[serde(default)]
    pub chunk_a: u32,
    /// Best-matching chunk index on note `b`.
    #[serde(default)]
    pub chunk_b: u32,
}

/// Answer to [`KnowledgeStore::similar_pairs`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SimilarPairsResult {
    /// The embedding model whose vectors were compared (`None` if no embedded notes were found).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Bases covered by the scan.
    #[serde(default)]
    pub bases: Vec<BaseId>,
    /// Minimum cosine similarity floor applied.
    pub min_score: f32,
    /// How many embedded notes were included in the pairwise comparison (capped for latency).
    pub scanned: usize,
    /// Total embedded notes matching `model` across `bases`.
    pub total_embedded: usize,
    /// Top similar pairs, highest score first.
    pub pairs: Vec<SimilarPair>,
}

/// One note projected onto the 2D similarity map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SimilarityPoint {
    /// The note.
    pub knowledge: Knowledge,
    /// 2D x-coordinate normalized to `[-1.0, 1.0]`.
    pub x: f32,
    /// 2D y-coordinate normalized to `[-1.0, 1.0]`.
    pub y: f32,
    /// Zero-based cluster index (ordered largest cluster first), or `None` for isolated notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster: Option<usize>,
}

/// One similarity edge between two notes on the 2D map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SimilarityEdge {
    /// Base id of note A.
    pub a_base: BaseId,
    /// Note id of note A.
    pub a_id: String,
    /// Base id of note B.
    pub b_base: BaseId,
    /// Note id of note B.
    pub b_id: String,
    /// Cosine similarity in `0.0..=1.0`.
    pub score: f32,
}

/// Answer to [`KnowledgeStore::similarity_map`]: 2D PCA layout, similarity edges, and clusters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SimilarityMapResult {
    /// The embedding model whose vectors were projected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Bases included in the map.
    #[serde(default)]
    pub bases: Vec<BaseId>,
    /// Cosine similarity threshold used to form edges and clusters.
    pub min_score: f32,
    /// Total embedded notes matching `model` across `bases`.
    pub total_embedded: usize,
    /// Number of multi-note clusters discovered.
    pub clusters: usize,
    /// Positioned notes.
    pub points: Vec<SimilarityPoint>,
    /// Strongest similarity edges above `min_score`.
    pub edges: Vec<SimilarityEdge>,
}

struct IndexedNote {
    base_idx: usize,
    id: String,
    chunks: Vec<Vec<f32>>,
}

impl KnowledgeStore {
    /// Find notes semantically similar to `(base, id)` using its stored embedding vectors.
    ///
    /// When `bases` is empty, every base visible to this reader is searched. When the target note
    /// has no stored vectors (unembedded), this returns an empty hit list with `model: None`
    /// rather than loading an embedding model or failing.
    ///
    /// # Errors
    /// [`Error::NoSuchBase`], [`Error::NoSuchKnowledge`], [`Error::Denied`], or a backend error.
    pub fn similar_notes(
        &self,
        base: &BaseId,
        id: &str,
        bases: &[BaseId],
        limit: usize,
        min_score: f32,
    ) -> Result<SimilarNotesResult> {
        let target_vectors = {
            let target_base = self.require_base(base)?;
            self.reader.require_read(base)?;
            let target_backend = self.open_backend(&target_base)?;
            if target_backend.get(id)?.is_none() {
                return Err(Error::NoSuchKnowledge(id.to_string()));
            }
            target_backend.get_vectors(id)?
        };

        let explicit = !bases.is_empty();
        let search_bases = self.resolve_similarity_bases(bases)?;
        let Some((model, raw_chunks)) = target_vectors else {
            return Ok(SimilarNotesResult {
                base: base.clone(),
                id: id.to_string(),
                model: None,
                bases: search_bases,
                hits: Vec::new(),
            });
        };

        let target_chunks = normalize_chunks(&raw_chunks);
        if target_chunks.is_empty() || limit == 0 {
            return Ok(SimilarNotesResult {
                base: base.clone(),
                id: id.to_string(),
                model: Some(model),
                bases: search_bases,
                hits: Vec::new(),
            });
        }

        let floor = min_score.clamp(0.0, 1.0);

        // Scan one base at a time so at most one SQLite handle is open at once.
        let mut ranked: Vec<(f32, u32, usize, String)> = Vec::new();
        for (base_idx, cand_base_id) in search_bases.iter().enumerate() {
            let Some(backend) = self.open_similarity_base(cand_base_id, explicit)? else {
                continue;
            };
            for (cand_id, cand_raw) in backend.all_vectors(&model)? {
                if *cand_base_id == *base && cand_id == id {
                    continue;
                }
                let cand_chunks = normalize_chunks(&cand_raw);
                if cand_chunks.is_empty() {
                    continue;
                }
                let (score, _chunk_a, chunk_b) = best_chunk_pair(&target_chunks, &cand_chunks);
                if score > 0.0 && score >= floor {
                    ranked.push((score, chunk_b, base_idx, cand_id));
                }
            }
        }

        ranked.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| search_bases[a.2].cmp(&search_bases[b.2]))
                .then_with(|| a.3.cmp(&b.3))
        });
        ranked.truncate(limit);

        let keys: Vec<(usize, String)> = ranked
            .iter()
            .map(|(_, _, base_idx, cand_id)| (*base_idx, cand_id.clone()))
            .collect();
        let hydrated = self.hydrate_notes(&search_bases, &keys, explicit)?;

        let mut hits = Vec::with_capacity(ranked.len());
        for (score, chunk, base_idx, cand_id) in ranked {
            if let Some(note) = hydrated.get(&(base_idx, cand_id)) {
                hits.push(Hit {
                    knowledge: note.clone(),
                    score,
                    chunk,
                });
            }
        }

        Ok(SimilarNotesResult {
            base: base.clone(),
            id: id.to_string(),
            model: Some(model),
            bases: search_bases,
            hits,
        })
    }

    /// Scan pairwise embedding similarity across `bases` (or all visible bases when empty) and
    /// return the closest note pairs at or above `min_score`.
    ///
    /// # Errors
    /// [`Error::NoSuchBase`], [`Error::Denied`], or a backend error.
    pub fn similar_pairs(
        &self,
        bases: &[BaseId],
        min_score: f32,
        limit: usize,
    ) -> Result<SimilarPairsResult> {
        let explicit = !bases.is_empty();
        let search_bases = self.resolve_similarity_bases(bases)?;
        let floor = min_score.clamp(0.0, 1.0);
        if search_bases.is_empty() || limit == 0 {
            return Ok(SimilarPairsResult {
                model: None,
                bases: search_bases,
                min_score: floor,
                scanned: 0,
                total_embedded: 0,
                pairs: Vec::new(),
            });
        }

        let Some(model) = self.pick_similarity_model(&search_bases, explicit)? else {
            return Ok(SimilarPairsResult {
                model: None,
                bases: search_bases,
                min_score: floor,
                scanned: 0,
                total_embedded: 0,
                pairs: Vec::new(),
            });
        };

        let (mut items, total_embedded) =
            self.collect_indexed_notes(&search_bases, &model, explicit)?;
        items.truncate(MAX_PAIR_SCAN_NOTES);
        let scanned = items.len();

        let mut raw_pairs: Vec<(f32, usize, usize, u32, u32)> = Vec::new();
        for i in 0..items.len() {
            for j in (i + 1)..items.len() {
                let (score, ca, cb) = best_chunk_pair(&items[i].chunks, &items[j].chunks);
                if score > 0.0 && score >= floor {
                    raw_pairs.push((score, i, j, ca, cb));
                }
            }
        }

        raw_pairs.sort_by(|x, y| {
            y.0.partial_cmp(&x.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    search_bases[items[x.1].base_idx].cmp(&search_bases[items[y.1].base_idx])
                })
                .then_with(|| items[x.1].id.cmp(&items[y.1].id))
                .then_with(|| {
                    search_bases[items[x.2].base_idx].cmp(&search_bases[items[y.2].base_idx])
                })
                .then_with(|| items[x.2].id.cmp(&items[y.2].id))
        });
        raw_pairs.truncate(limit);

        let mut keys: Vec<(usize, String)> = Vec::with_capacity(raw_pairs.len() * 2);
        for &(_, i, j, _, _) in &raw_pairs {
            keys.push((items[i].base_idx, items[i].id.clone()));
            keys.push((items[j].base_idx, items[j].id.clone()));
        }
        let cache = self.hydrate_notes(&search_bases, &keys, explicit)?;

        let mut pairs = Vec::with_capacity(raw_pairs.len());
        for (score, i, j, chunk_a, chunk_b) in raw_pairs {
            let key_a = (items[i].base_idx, items[i].id.clone());
            let key_b = (items[j].base_idx, items[j].id.clone());
            if let (Some(a), Some(b)) = (cache.get(&key_a), cache.get(&key_b)) {
                pairs.push(SimilarPair {
                    a: a.clone(),
                    b: b.clone(),
                    score,
                    chunk_a,
                    chunk_b,
                });
            }
        }

        Ok(SimilarPairsResult {
            model: Some(model),
            bases: search_bases,
            min_score: floor,
            scanned,
            total_embedded,
            pairs,
        })
    }

    /// Build a 2D PCA similarity map and cluster assignment over embedded notes in `bases` (or
    /// all visible bases when empty).
    ///
    /// # Errors
    /// [`Error::NoSuchBase`], [`Error::Denied`], or a backend error.
    pub fn similarity_map(
        &self,
        bases: &[BaseId],
        min_score: f32,
        max_points: usize,
    ) -> Result<SimilarityMapResult> {
        let explicit = !bases.is_empty();
        let search_bases = self.resolve_similarity_bases(bases)?;
        let floor = min_score.clamp(0.0, 1.0);
        let cap = max_points.clamp(1, MAX_PAIR_SCAN_NOTES);

        if search_bases.is_empty() {
            return Ok(SimilarityMapResult {
                model: None,
                bases: search_bases,
                min_score: floor,
                total_embedded: 0,
                clusters: 0,
                points: Vec::new(),
                edges: Vec::new(),
            });
        }

        let Some(model) = self.pick_similarity_model(&search_bases, explicit)? else {
            return Ok(SimilarityMapResult {
                model: None,
                bases: search_bases,
                min_score: floor,
                total_embedded: 0,
                clusters: 0,
                points: Vec::new(),
                edges: Vec::new(),
            });
        };

        let (mut items, total_embedded) =
            self.collect_indexed_notes(&search_bases, &model, explicit)?;
        items.truncate(cap);

        if items.is_empty() {
            return Ok(SimilarityMapResult {
                model: Some(model),
                bases: search_bases,
                min_score: floor,
                total_embedded,
                clusters: 0,
                points: Vec::new(),
                edges: Vec::new(),
            });
        }

        // Compute one unit centroid vector per note for 2D PCA projection.
        let mut centroids: Vec<Vec<f32>> = Vec::with_capacity(items.len());
        let mut kept_items: Vec<IndexedNote> = Vec::with_capacity(items.len());
        for item in items {
            if let Some(c) = centroid_unit(&item.chunks) {
                centroids.push(c);
                kept_items.push(item);
            }
        }

        let n = kept_items.len();
        let coords = project_2d_pca(&centroids);

        // Pairwise chunk similarities above floor -> top edges per node + clusters.
        let mut per_node_edges: Vec<Vec<(usize, f32)>> = vec![Vec::new(); n];
        let mut all_above_floor: Vec<(usize, usize, f32)> = Vec::new();
        for i in 0..n {
            for j in (i + 1)..n {
                let (score, _, _) = best_chunk_pair(&kept_items[i].chunks, &kept_items[j].chunks);
                if score > 0.0 && score >= floor {
                    all_above_floor.push((i, j, score));
                    per_node_edges[i].push((j, score));
                    per_node_edges[j].push((i, score));
                }
            }
        }

        let (cluster_ids, clusters) = assign_clusters(n, &all_above_floor);

        // Keep at most MAX_EDGES_PER_NODE strongest edges incident to each node, deduplicated.
        let mut chosen: HashMap<(usize, usize), f32> = HashMap::new();
        for (i, nbrs) in per_node_edges.iter_mut().enumerate() {
            nbrs.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.0.cmp(&b.0))
            });
            for &(j, score) in nbrs.iter().take(MAX_EDGES_PER_NODE) {
                let key = if i < j { (i, j) } else { (j, i) };
                chosen.entry(key).or_insert(score);
            }
        }

        let mut edge_list: Vec<(usize, usize, f32)> = chosen
            .into_iter()
            .map(|((i, j), score)| (i, j, score))
            .collect();
        edge_list.sort_by(|a, b| {
            b.2.partial_cmp(&a.2)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| a.1.cmp(&b.1))
        });
        edge_list.truncate(MAX_MAP_EDGES);

        // Hydrate notes one base at a time and build points + edges.
        let keys: Vec<(usize, String)> = kept_items
            .iter()
            .map(|item| (item.base_idx, item.id.clone()))
            .collect();
        let hydrated = self.hydrate_notes(&search_bases, &keys, explicit)?;

        let mut points = Vec::with_capacity(n);
        let mut present: Vec<bool> = vec![false; n];
        for (idx, item) in kept_items.iter().enumerate() {
            if let Some(note) = hydrated.get(&(item.base_idx, item.id.clone())) {
                let (x, y) = coords[idx];
                points.push(SimilarityPoint {
                    knowledge: note.clone(),
                    x,
                    y,
                    cluster: cluster_ids[idx],
                });
                present[idx] = true;
            }
        }

        let edges = edge_list
            .into_iter()
            .filter(|&(i, j, _)| present[i] && present[j])
            .map(|(i, j, score)| SimilarityEdge {
                a_base: search_bases[kept_items[i].base_idx].clone(),
                a_id: kept_items[i].id.clone(),
                b_base: search_bases[kept_items[j].base_idx].clone(),
                b_id: kept_items[j].id.clone(),
                score,
            })
            .collect();

        Ok(SimilarityMapResult {
            model: Some(model),
            bases: search_bases,
            min_score: floor,
            total_embedded,
            clusters,
            points,
            edges,
        })
    }

    fn resolve_similarity_bases(&self, bases: &[BaseId]) -> Result<Vec<BaseId>> {
        if bases.is_empty() {
            return self.visible_bases();
        }
        let mut seen = HashSet::new();
        let mut out = Vec::with_capacity(bases.len());
        for id in bases {
            if seen.insert(id.clone()) {
                out.push(id.clone());
            }
        }
        Ok(out)
    }

    /// Open a single base for a similarity scan. When the caller explicitly named the base,
    /// errors propagate; when scanning all visible bases, an unreadable provider is skipped
    /// (matching [`Self::embedding_summary`]) so one broken base does not break the whole view.
    fn open_similarity_base(
        &self,
        id: &BaseId,
        explicit: bool,
    ) -> Result<Option<std::sync::Arc<dyn crate::backend::Backend>>> {
        let stored = match self.require_base(id) {
            Ok(b) => b,
            Err(e) if explicit => return Err(e),
            Err(e) => {
                tracing::warn!(base = %id, error = %e, "skipping unreadable base in similarity scan");
                return Ok(None);
            }
        };
        self.reader.require_read(id)?;
        match self.open_backend(&stored) {
            Ok(backend) => Ok(Some(backend)),
            Err(e) if explicit => Err(e),
            Err(e) => {
                tracing::warn!(base = %id, error = %e, "skipping base whose backend failed to open");
                Ok(None)
            }
        }
    }

    /// Hydrate a set of `(base_idx, note_id)` pairs by grouping per base and opening at most
    /// one backend at a time.
    fn hydrate_notes(
        &self,
        bases: &[BaseId],
        keys: &[(usize, String)],
        explicit: bool,
    ) -> Result<HashMap<(usize, String), Knowledge>> {
        let mut by_base: BTreeMap<usize, Vec<String>> = BTreeMap::new();
        let mut dedup: HashSet<(usize, &str)> = HashSet::new();
        for (base_idx, id) in keys {
            if dedup.insert((*base_idx, id.as_str())) {
                by_base.entry(*base_idx).or_default().push(id.clone());
            }
        }
        let mut out = HashMap::with_capacity(dedup.len());
        for (base_idx, ids) in by_base {
            let base_id = &bases[base_idx];
            let Some(backend) = self.open_similarity_base(base_id, explicit)? else {
                continue;
            };
            for id in ids {
                if let Some(mut note) = backend.get(&id)? {
                    note.base = Some(base_id.clone());
                    out.insert((base_idx, id), note);
                }
            }
        }
        Ok(out)
    }

    /// Pick which embedding model's vectors to compare without triggering a model load.
    ///
    /// Prefers the already-loaded embedder's model name when one is loaded; otherwise chooses the
    /// most frequent stored `embed_model` across `bases`, opening one base at a time.
    fn pick_similarity_model(&self, bases: &[BaseId], explicit: bool) -> Result<Option<String>> {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for id in bases {
            let Some(backend) = self.open_similarity_base(id, explicit)? else {
                continue;
            };
            for note in backend.list(&Query::default())? {
                if let Some(m) = note.embedding.model.as_deref()
                    && !m.is_empty()
                    && note.is_embedded()
                {
                    *counts.entry(m.to_string()).or_default() += 1;
                }
            }
        }
        if let Some(loaded) = self.embedder.model_name_if_known()
            && counts.contains_key(&loaded)
        {
            return Ok(Some(loaded));
        }
        Ok(counts
            .into_iter()
            .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
            .map(|(model, _)| model))
    }

    fn collect_indexed_notes(
        &self,
        bases: &[BaseId],
        model: &str,
        explicit: bool,
    ) -> Result<(Vec<IndexedNote>, usize)> {
        let mut items = Vec::new();
        for (base_idx, id) in bases.iter().enumerate() {
            let Some(backend) = self.open_similarity_base(id, explicit)? else {
                continue;
            };
            for (note_id, raw_chunks) in backend.all_vectors(model)? {
                let chunks = normalize_chunks(&raw_chunks);
                if !chunks.is_empty() {
                    items.push(IndexedNote {
                        base_idx,
                        id: note_id,
                        chunks,
                    });
                }
            }
        }
        let total = items.len();
        Ok((items, total))
    }
}

fn normalize_vec(v: &[f32]) -> Option<Vec<f32>> {
    if v.is_empty() {
        return None;
    }
    let norm_sq: f32 = v.iter().map(|x| x * x).sum();
    if norm_sq <= 0.0 || !norm_sq.is_finite() {
        return None;
    }
    let inv = norm_sq.sqrt().recip();
    Some(v.iter().map(|x| x * inv).collect())
}

fn normalize_chunks(chunks: &[Vec<f32>]) -> Vec<Vec<f32>> {
    chunks.iter().filter_map(|v| normalize_vec(v)).collect()
}

fn dot_clamped(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    dot.clamp(0.0, 1.0)
}

/// Best chunk-to-chunk cosine similarity between two lists of L2-normalized chunk vectors.
fn best_chunk_pair(a: &[Vec<f32>], b: &[Vec<f32>]) -> (f32, u32, u32) {
    let mut best = 0.0f32;
    let mut best_a = 0u32;
    let mut best_b = 0u32;
    for (ia, va) in a.iter().enumerate() {
        for (ib, vb) in b.iter().enumerate() {
            let score = dot_clamped(va, vb);
            if score > best {
                best = score;
                best_a = ia as u32;
                best_b = ib as u32;
            }
        }
    }
    (best, best_a, best_b)
}

/// Mean of L2-normalized chunk vectors, re-normalized to unit length.
fn centroid_unit(chunks: &[Vec<f32>]) -> Option<Vec<f32>> {
    let dim = chunks.first()?.len();
    if dim == 0 {
        return None;
    }
    if chunks.len() == 1 {
        return Some(chunks[0].clone());
    }
    let mut sum = vec![0.0f32; dim];
    let mut count = 0usize;
    for v in chunks {
        if v.len() == dim {
            for (s, &x) in sum.iter_mut().zip(v) {
                *s += x;
            }
            count += 1;
        }
    }
    if count == 0 {
        return None;
    }
    normalize_vec(&sum)
}

/// Connected components over similarity edges; clusters of size >= 2 get ids `0..k` ordered by
/// size descending, while isolated singletons get `None`.
fn assign_clusters(n: usize, edges: &[(usize, usize, f32)]) -> (Vec<Option<usize>>, usize) {
    let mut parent: Vec<usize> = (0..n).collect();
    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }
    for &(a, b, _) in edges {
        let ra = find(&mut parent, a);
        let rb = find(&mut parent, b);
        if ra != rb {
            if ra < rb {
                parent[rb] = ra;
            } else {
                parent[ra] = rb;
            }
        }
    }

    let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for i in 0..n {
        let root = find(&mut parent, i);
        groups.entry(root).or_default().push(i);
    }

    let mut multi: Vec<Vec<usize>> = groups
        .into_values()
        .filter(|members| members.len() >= 2)
        .collect();
    multi.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a[0].cmp(&b[0])));

    let mut labels = vec![None; n];
    for (cluster_idx, members) in multi.iter().enumerate() {
        for &m in members {
            labels[m] = Some(cluster_idx);
        }
    }
    (labels, multi.len())
}

/// Deterministic 2D PCA projection of unit vectors via power iteration with deflation, normalized
/// into `[-1.0, 1.0]` with a light separation pass for overlapping duplicate points.
fn project_2d_pca(vectors: &[Vec<f32>]) -> Vec<(f32, f32)> {
    let n = vectors.len();
    if n == 0 {
        return Vec::new();
    }
    if n == 1 {
        return vec![(0.0, 0.0)];
    }
    let dim = vectors[0].len();
    if dim == 0 || vectors.iter().any(|v| v.len() != dim) {
        return vec![(0.0, 0.0); n];
    }
    if n == 2 {
        return vec![(-0.6, 0.0), (0.6, 0.0)];
    }

    // Center vectors around their mean.
    let mut mean = vec![0.0f64; dim];
    for v in vectors {
        for (m, &x) in mean.iter_mut().zip(v) {
            *m += f64::from(x);
        }
    }
    let inv_n = 1.0 / (n as f64);
    for m in &mut mean {
        *m *= inv_n;
    }

    let centered: Vec<Vec<f64>> = vectors
        .iter()
        .map(|v| {
            v.iter()
                .zip(&mean)
                .map(|(&x, &m)| f64::from(x) - m)
                .collect()
        })
        .collect();

    let pc1 = power_iteration_pc(&centered, None, 0);
    let pc2 = power_iteration_pc(&centered, pc1.as_deref(), 1);

    let mut coords: Vec<(f64, f64)> = centered
        .iter()
        .map(|row| {
            let x = pc1.as_deref().map_or(0.0, |p| dot64(row, p));
            let y = pc2.as_deref().map_or(0.0, |p| dot64(row, p));
            (x, y)
        })
        .collect();

    // Normalize into [-0.92, 0.92].
    let max_x = coords.iter().map(|(x, _)| x.abs()).fold(0.0f64, f64::max);
    let max_y = coords.iter().map(|(_, y)| y.abs()).fold(0.0f64, f64::max);

    if max_x > 1e-9 || max_y > 1e-9 {
        let sx = if max_x > 1e-9 { 0.92 / max_x } else { 0.0 };
        let sy = if max_y > 1e-9 {
            if max_x > 1e-9 && max_y / max_x < 0.12 {
                sx
            } else {
                0.92 / max_y
            }
        } else {
            0.0
        };
        for (x, y) in &mut coords {
            *x *= sx;
            *y *= sy;
        }
    }

    // Light deterministic overlap separation so identical embeddings remain individually clickable.
    let min_dist = 0.045f64;
    for _ in 0..8 {
        let mut moved = false;
        for i in 0..n {
            for j in (i + 1)..n {
                let mut dx = coords[j].0 - coords[i].0;
                let mut dy = coords[j].1 - coords[i].1;
                let dist = (dx * dx + dy * dy).sqrt();
                if dist < min_dist {
                    moved = true;
                    if dist < 1e-6 {
                        let angle = ((i * 31 + j * 17) % 360) as f64 * std::f64::consts::PI / 180.0;
                        dx = angle.cos();
                        dy = angle.sin();
                    } else {
                        dx /= dist;
                        dy /= dist;
                    }
                    let push = (min_dist - dist) * 0.5;
                    coords[i].0 = (coords[i].0 - dx * push).clamp(-1.0, 1.0);
                    coords[i].1 = (coords[i].1 - dy * push).clamp(-1.0, 1.0);
                    coords[j].0 = (coords[j].0 + dx * push).clamp(-1.0, 1.0);
                    coords[j].1 = (coords[j].1 + dy * push).clamp(-1.0, 1.0);
                }
            }
        }
        if !moved {
            break;
        }
    }

    coords
        .into_iter()
        .map(|(x, y)| (x.clamp(-1.0, 1.0) as f32, y.clamp(-1.0, 1.0) as f32))
        .collect()
}

fn dot64(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn normalize64(v: &mut [f64]) -> bool {
    let norm = dot64(v, v).sqrt();
    if norm <= 1e-12 || !norm.is_finite() {
        return false;
    }
    let inv = norm.recip();
    for x in v.iter_mut() {
        *x *= inv;
    }
    true
}

fn power_iteration_pc(
    centered: &[Vec<f64>],
    orthogonal_to: Option<&[f64]>,
    seed: usize,
) -> Option<Vec<f64>> {
    let dim = centered.first()?.len();
    let mut v: Vec<f64> = (0..dim)
        .map(|i| {
            let phase = (i.wrapping_mul(37).wrapping_add(seed.wrapping_mul(97)) % 19) as f64 - 9.0;
            if phase == 0.0 { 1.0 } else { phase }
        })
        .collect();
    if let Some(prev) = orthogonal_to {
        let proj = dot64(&v, prev);
        for (x, &p) in v.iter_mut().zip(prev) {
            *x -= proj * p;
        }
    }
    if !normalize64(&mut v) {
        return None;
    }

    let mut next = vec![0.0f64; dim];
    for _ in 0..40 {
        next.fill(0.0);
        for row in centered {
            let coeff = dot64(row, &v);
            if coeff != 0.0 {
                for (acc, &x) in next.iter_mut().zip(row) {
                    *acc += coeff * x;
                }
            }
        }
        if let Some(prev) = orthogonal_to {
            let proj = dot64(&next, prev);
            for (x, &p) in next.iter_mut().zip(prev) {
                *x -= proj * p;
            }
        }
        if !normalize64(&mut next) {
            return None;
        }
        let delta: f64 = v.iter().zip(&next).map(|(a, b)| (a - b).abs()).sum();
        v.copy_from_slice(&next);
        if delta < 1e-7 {
            break;
        }
    }

    // Stabilize sign so the layout never randomly flips orientation between runs.
    let anchor = v
        .iter()
        .copied()
        .max_by(|a, b| {
            a.abs()
                .partial_cmp(&b.abs())
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .unwrap_or(1.0);
    if anchor < 0.0 {
        for x in &mut v {
            *x = -*x;
        }
    }
    Some(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::embed::HashEmbedder;
    use crate::note::{EmbeddingState, NewKnowledge};
    use adi_config::Config;
    use std::sync::Arc;

    fn store_with_hash() -> (tempfile::TempDir, KnowledgeStore) {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = KnowledgeStore::with_config(Config::with_root(dir.path()))
            .with_embedder(Arc::new(HashEmbedder));
        (dir, store)
    }

    fn base(id: &str) -> BaseId {
        id.parse().expect("base id")
    }

    #[test]
    fn similar_notes_ranks_closest_across_bases_and_excludes_self() {
        let (_dir, store) = store_with_hash();
        let b1 = base("global/ops");
        let b2 = base("global/notes");
        store.ensure_base(&b1).unwrap();
        store.ensure_base(&b2).unwrap();

        let n1 = store
            .add(
                &b1,
                NewKnowledge::new(
                    "Restarting the control panel",
                    "launchctl kickstart gui family adi app control panel",
                ),
            )
            .unwrap()
            .knowledge;
        let n2 = store
            .add(
                &b2,
                NewKnowledge::new(
                    "Control panel restart procedure",
                    "Use launchctl kickstart to restart the adi control panel",
                ),
            )
            .unwrap()
            .knowledge;
        let _n3 = store
            .add(
                &b1,
                NewKnowledge::new(
                    "Sourdough bread hydration",
                    "Mix flour water starter salt and ferment overnight",
                ),
            )
            .unwrap()
            .knowledge;

        let res = store.similar_notes(&b1, &n1.id, &[], 5, 0.0).unwrap();
        assert_eq!(res.model.as_deref(), Some("hash-bow-256"));
        assert!(!res.hits.iter().any(|h| h.knowledge.id == n1.id));
        assert_eq!(res.hits[0].knowledge.id, n2.id);
        assert_eq!(res.hits[0].knowledge.base.as_ref(), Some(&b2));
        assert!(res.hits[0].score > 0.3);

        let narrowed = store
            .similar_notes(&b1, &n1.id, std::slice::from_ref(&b1), 5, 0.0)
            .unwrap();
        assert!(!narrowed.hits.iter().any(|h| h.knowledge.id == n2.id));
    }

    #[test]
    fn similar_notes_returns_empty_for_unembedded_note_without_error() {
        let dir = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::with_config(Config::with_root(dir.path()));
        let b = base("global/unembedded");
        store.ensure_base(&b).unwrap();
        let stored_base = store.get_base(&b).unwrap().unwrap();
        let backend = store.open_backend(&stored_base).unwrap();
        let note = Knowledge {
            id: "plain".into(),
            base: None,
            title: "Plain".into(),
            body: "No vectors yet".into(),
            tags: Vec::new(),
            source: None,
            content_hash: "abc".into(),
            embedding: EmbeddingState::default(),
            created_at: 1,
            updated_at: 1,
        };
        backend.put(&note).unwrap();

        let res = store.similar_notes(&b, "plain", &[], 5, 0.0).unwrap();
        assert!(res.model.is_none());
        assert!(res.hits.is_empty());
    }

    #[test]
    fn similar_pairs_finds_near_duplicates_and_respects_threshold() {
        let (_dir, store) = store_with_hash();
        let b = base("global/docs");
        store.ensure_base(&b).unwrap();

        let a = store
            .add(
                &b,
                NewKnowledge::new("Postgres backups", "pg_dump daily backup to s3"),
            )
            .unwrap()
            .knowledge;
        let b_note = store
            .add(
                &b,
                NewKnowledge::new("Postgres backup guide", "pg_dump daily backup to s3 bucket"),
            )
            .unwrap()
            .knowledge;
        let _c = store
            .add(
                &b,
                NewKnowledge::new("Garden tomatoes", "water seedlings every morning in spring"),
            )
            .unwrap()
            .knowledge;

        let pairs = store.similar_pairs(&[], 0.5, 10).unwrap();
        assert_eq!(pairs.scanned, 3);
        assert_eq!(pairs.total_embedded, 3);
        assert_eq!(pairs.pairs.len(), 1);
        let top = &pairs.pairs[0];
        let ids = [top.a.id.as_str(), top.b.id.as_str()];
        assert!(ids.contains(&a.id.as_str()));
        assert!(ids.contains(&b_note.id.as_str()));
        assert!(top.score >= 0.5);
    }

    #[test]
    fn similarity_map_projects_points_and_clusters_related_notes() {
        let (_dir, store) = store_with_hash();
        let b = base("global/map");
        store.ensure_base(&b).unwrap();

        for (title, body) in [
            (
                "Docker compose setup",
                "docker compose up build container network",
            ),
            (
                "Docker container networking",
                "docker compose container network ports",
            ),
            (
                "Rust cargo build",
                "cargo build release target workspace crates",
            ),
            (
                "Rust workspace crates",
                "cargo build workspace crates target release",
            ),
            (
                "Espresso grind size",
                "finely ground coffee beans portafilter extraction",
            ),
        ] {
            store.add(&b, NewKnowledge::new(title, body)).unwrap();
        }

        let map = store.similarity_map(&[], 0.4, 100).unwrap();
        assert_eq!(map.points.len(), 5);
        assert!(
            map.clusters >= 2,
            "expected at least 2 clusters, got {}",
            map.clusters
        );
        assert!(!map.edges.is_empty());
        for pt in &map.points {
            assert!((-1.0..=1.0).contains(&pt.x), "x out of bounds: {}", pt.x);
            assert!((-1.0..=1.0).contains(&pt.y), "y out of bounds: {}", pt.y);
        }
        let coffee = map
            .points
            .iter()
            .find(|p| p.knowledge.id == "espresso-grind-size")
            .unwrap();
        assert!(
            coffee.cluster.is_none(),
            "expected isolated note, got {:?}",
            coffee.cluster
        );
    }

    #[test]
    fn pca_is_deterministic_and_handles_small_inputs() {
        assert!(project_2d_pca(&[]).is_empty());
        assert_eq!(project_2d_pca(&[vec![1.0, 0.0]]), vec![(0.0, 0.0)]);
        assert_eq!(project_2d_pca(&[vec![1.0, 0.0], vec![0.0, 1.0]]).len(), 2);

        let vecs = vec![
            vec![1.0, 0.0, 0.0],
            vec![0.9, 0.1, 0.0],
            vec![0.0, 1.0, 0.0],
            vec![0.0, 0.0, 1.0],
        ];
        let a = project_2d_pca(&vecs);
        let b = project_2d_pca(&vecs);
        assert_eq!(a, b);
    }
}
