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

use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};

use crate::KnowledgeStore;
use crate::backend::{Query, SQLITE, decode_vector};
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

/// SQLite file name inside a base directory, matching `backend::sqlite`.
const SQLITE_DB_FILE: &str = "knowledge.db";

/// Time-to-live for cached normalized similarity corpora (also invalidated immediately when
/// SQLite database or WAL fingerprints change).
const SIMILARITY_CACHE_TTL: Duration = Duration::from_secs(10);

/// Maximum number of cached similarity corpora retained in process memory.
const SIMILARITY_CACHE_MAX_ENTRIES: usize = 16;

#[derive(Debug, Clone)]
struct IndexedNote {
    base_idx: usize,
    id: String,
    chunks: Vec<Vec<f32>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CorpusCacheKey {
    store_dir: PathBuf,
    bases: Vec<BaseId>,
    loaded_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SqliteBaseFingerprint {
    db_len: u64,
    db_mtime: Option<SystemTime>,
    wal_len: u64,
    wal_mtime: Option<SystemTime>,
    wal_salt: [u8; 8],
}

#[derive(Debug, Clone)]
struct CachedCorpus {
    model: Option<String>,
    total_embedded: usize,
    cap: usize,
    items: Vec<IndexedNote>,
}

struct CacheEntry {
    key: CorpusCacheKey,
    fingerprints: Vec<SqliteBaseFingerprint>,
    inserted_at: Instant,
    corpus: Arc<CachedCorpus>,
}

static SIMILARITY_CACHE: OnceLock<Mutex<Vec<CacheEntry>>> = OnceLock::new();

fn similarity_cache() -> &'static Mutex<Vec<CacheEntry>> {
    SIMILARITY_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

/// What tells one state of a base's database from the next, from its files alone.
///
/// The database itself is only looked at, never opened. On Unix a process that closes any
/// descriptor of a file loses every lock it holds on that file, those of its SQLite connections
/// too. Another process may then take itself for the last user of the database, and delete the
/// `-wal` that this one goes on writing to. Nothing is locked in the `-wal`, so that can be read.
fn sqlite_base_fingerprint(db_path: &Path) -> SqliteBaseFingerprint {
    let mut fp = SqliteBaseFingerprint {
        db_len: 0,
        db_mtime: None,
        wal_len: 0,
        wal_mtime: None,
        wal_salt: [0u8; 8],
    };

    if let Ok(meta) = std::fs::metadata(db_path) {
        fp.db_len = meta.len();
        fp.db_mtime = meta.modified().ok();
    }

    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_path = PathBuf::from(wal_os);
    if let Ok(meta) = std::fs::metadata(&wal_path) {
        fp.wal_len = meta.len();
        fp.wal_mtime = meta.modified().ok();
        if fp.wal_len >= 24
            && let Ok(mut f) = std::fs::File::open(&wal_path)
            && f.seek(SeekFrom::Start(16)).is_ok()
        {
            let mut buf = [0u8; 8];
            if f.read_exact(&mut buf).is_ok() {
                fp.wal_salt = buf;
            }
        }
    }

    fp
}

/// Pair entry stored in a bounded top-K `BinaryHeap`.
///
/// Rust's `BinaryHeap` pops the *largest* element first, so `Ord` orders **worse** pairs as
/// `Greater` (higher eviction priority) and **better** pairs as `Less`. Calling
/// `BinaryHeap::into_sorted_vec` therefore yields pairs in best-first order directly.
#[derive(Debug, Clone)]
struct TopKPair {
    score: f32,
    i: usize,
    j: usize,
    chunk_a: u32,
    chunk_b: u32,
    tie_key: (String, String, String, String),
}

impl TopKPair {
    fn cmp_quality(&self, other: &Self) -> Ordering {
        // Better = higher score, or on ties, smaller (base_a, id_a, base_b, id_b).
        // Since the heap pops the *worst* element, worse compares Greater.
        other
            .score
            .total_cmp(&self.score)
            .then_with(|| self.tie_key.cmp(&other.tie_key))
    }
}

impl PartialEq for TopKPair {
    fn eq(&self, other: &Self) -> bool {
        self.cmp_quality(other) == Ordering::Equal
    }
}

impl Eq for TopKPair {}

impl PartialOrd for TopKPair {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for TopKPair {
    fn cmp(&self, other: &Self) -> Ordering {
        self.cmp_quality(other)
    }
}

fn push_bounded_pair(heap: &mut BinaryHeap<TopKPair>, limit: usize, candidate: TopKPair) {
    if limit == 0 {
        return;
    }
    if heap.len() < limit {
        heap.push(candidate);
        return;
    }
    if let Some(worst) = heap.peek()
        && candidate < *worst
    {
        heap.pop();
        heap.push(candidate);
    }
}

/// Distribute `cap` slots fairly across bases using round-robin water-filling so earlier large
/// bases cannot starve later bases.
///
/// The resulting quotas are prefix-consistent with round-robin interleaving: taking the first `k`
/// items of a `cap`-sized interleaved list yields the exact same items as building with `cap = k`.
fn compute_round_robin_quotas(counts: &[usize], cap: usize) -> Vec<usize> {
    let mut quotas = vec![0usize; counts.len()];
    let mut remaining = cap;
    let mut active: Vec<usize> = counts
        .iter()
        .enumerate()
        .filter_map(|(idx, &c)| (c > 0).then_some(idx))
        .collect();

    while remaining > 0 && !active.is_empty() {
        let share = remaining / active.len();
        if share == 0 {
            for &idx in active.iter().take(remaining) {
                quotas[idx] += 1;
            }
            break;
        }
        let mut next_active = Vec::with_capacity(active.len());
        for idx in active {
            let room = counts[idx] - quotas[idx];
            let give = share.min(room);
            quotas[idx] += give;
            remaining -= give;
            if quotas[idx] < counts[idx] {
                next_active.push(idx);
            }
        }
        active = next_active;
    }
    quotas
}

fn open_sqlite_readonly(db_path: &Path) -> Result<Option<Connection>> {
    if !db_path.exists() {
        return Ok(None);
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(Duration::from_secs(5))?;
    Ok(Some(conn))
}

/// Count embedded notes per model in a SQLite knowledge base without loading note bodies or
/// decoding vector blobs.
fn sqlite_model_counts(db_path: &Path) -> Result<BTreeMap<String, usize>> {
    let Some(conn) = open_sqlite_readonly(db_path)? else {
        return Ok(BTreeMap::new());
    };
    let mut stmt = match conn.prepare(
        "select n.embed_model, count(*) from notes n \
         where n.embed_model is not null and n.embed_model != '' \
           and n.embed_hash is not null \
           and exists (select 1 from vectors v where v.note_id = n.id) \
         group by n.embed_model",
    ) {
        Ok(s) => s,
        Err(rusqlite::Error::SqliteFailure(_, Some(ref msg))) if msg.contains("no such table") => {
            return Ok(BTreeMap::new());
        }
        Err(e) => return Err(e.into()),
    };
    let rows = stmt.query_map([], |row| {
        let model: String = row.get(0)?;
        let count: i64 = row.get(1)?;
        Ok((model, count.max(0) as usize))
    })?;
    let mut counts = BTreeMap::new();
    for row in rows {
        let (model, count) = row?;
        if count > 0 {
            counts.insert(model, count);
        }
    }
    Ok(counts)
}

type RawNoteVectors = Vec<(String, Vec<Vec<f32>>)>;

/// Load at most `limit` newest-updated embedded notes' chunk vectors for `model` from a SQLite
/// base, avoiding decoding vector blobs for notes beyond the per-base quota.
fn sqlite_top_vectors(db_path: &Path, model: &str, limit: usize) -> Result<RawNoteVectors> {
    if model.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    let Some(conn) = open_sqlite_readonly(db_path)? else {
        return Ok(Vec::new());
    };
    let mut stmt = match conn.prepare(
        "select v.note_id, v.vector from vectors v \
         join ( \
             select id, updated_at from notes \
             where embed_model = ?1 \
               and exists (select 1 from vectors v2 where v2.note_id = notes.id) \
             order by updated_at desc, id asc \
             limit ?2 \
         ) top_n on top_n.id = v.note_id \
         order by top_n.updated_at desc, v.note_id asc, v.chunk asc",
    ) {
        Ok(s) => s,
        Err(rusqlite::Error::SqliteFailure(_, Some(ref msg))) if msg.contains("no such table") => {
            return Ok(Vec::new());
        }
        Err(e) => return Err(e.into()),
    };
    let sql_limit = i64::try_from(limit).unwrap_or(i64::MAX);
    let rows = stmt.query_map(params![model, sql_limit], |row| {
        let id: String = row.get(0)?;
        let blob: Vec<u8> = row.get(1)?;
        Ok((id, decode_vector(&blob)))
    })?;
    let mut out: Vec<(String, Vec<Vec<f32>>)> = Vec::new();
    for row in rows {
        let (id, vec) = row?;
        if vec.is_empty() {
            continue;
        }
        if let Some(last) = out.last_mut()
            && last.0 == id
        {
            last.1.push(vec);
        } else {
            out.push((id, vec![vec]));
        }
    }
    Ok(out)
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

        let corpus = self.load_similarity_corpus(&search_bases, explicit, MAX_PAIR_SCAN_NOTES)?;
        let Some(model) = corpus.model.clone() else {
            return Ok(SimilarPairsResult {
                model: None,
                bases: search_bases,
                min_score: floor,
                scanned: 0,
                total_embedded: 0,
                pairs: Vec::new(),
            });
        };

        let items = &corpus.items[..corpus.items.len().min(MAX_PAIR_SCAN_NOTES)];
        let scanned = items.len();
        let total_embedded = corpus.total_embedded;
        let base_names: Vec<String> = search_bases.iter().map(ToString::to_string).collect();

        // Bounded top-K heap so low min_score thresholds never allocate O(N^2) pairs in memory.
        let mut heap: BinaryHeap<TopKPair> = BinaryHeap::with_capacity(limit.min(1024));
        for i in 0..items.len() {
            for j in (i + 1)..items.len() {
                let (score, ca, cb) = best_chunk_pair(&items[i].chunks, &items[j].chunks);
                if score <= 0.0 || score < floor {
                    continue;
                }
                if heap.len() == limit
                    && let Some(worst) = heap.peek()
                    && score < worst.score
                {
                    continue;
                }
                let base_i = base_names[items[i].base_idx].as_str();
                let base_j = base_names[items[j].base_idx].as_str();
                let (ai, bi, chunk_a, chunk_b, tie_key) =
                    if (base_i, items[i].id.as_str()) <= (base_j, items[j].id.as_str()) {
                        (
                            i,
                            j,
                            ca,
                            cb,
                            (
                                base_i.to_string(),
                                items[i].id.clone(),
                                base_j.to_string(),
                                items[j].id.clone(),
                            ),
                        )
                    } else {
                        (
                            j,
                            i,
                            cb,
                            ca,
                            (
                                base_j.to_string(),
                                items[j].id.clone(),
                                base_i.to_string(),
                                items[i].id.clone(),
                            ),
                        )
                    };
                push_bounded_pair(
                    &mut heap,
                    limit,
                    TopKPair {
                        score,
                        i: ai,
                        j: bi,
                        chunk_a,
                        chunk_b,
                        tie_key,
                    },
                );
            }
        }

        let top_pairs = heap.into_sorted_vec();

        let mut keys: Vec<(usize, String)> = Vec::with_capacity(top_pairs.len() * 2);
        for pair in &top_pairs {
            keys.push((items[pair.i].base_idx, items[pair.i].id.clone()));
            keys.push((items[pair.j].base_idx, items[pair.j].id.clone()));
        }
        let cache = self.hydrate_notes(&search_bases, &keys, explicit)?;

        let mut pairs = Vec::with_capacity(top_pairs.len());
        for pair in top_pairs {
            let key_a = (items[pair.i].base_idx, items[pair.i].id.clone());
            let key_b = (items[pair.j].base_idx, items[pair.j].id.clone());
            if let (Some(a), Some(b)) = (cache.get(&key_a), cache.get(&key_b)) {
                pairs.push(SimilarPair {
                    a: a.clone(),
                    b: b.clone(),
                    score: pair.score,
                    chunk_a: pair.chunk_a,
                    chunk_b: pair.chunk_b,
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

        let corpus = self.load_similarity_corpus(&search_bases, explicit, cap)?;
        let Some(model) = corpus.model.clone() else {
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

        let total_embedded = corpus.total_embedded;
        let items = &corpus.items[..corpus.items.len().min(cap)];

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
        let mut kept_items: Vec<&IndexedNote> = Vec::with_capacity(items.len());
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

    /// Load (or retrieve from the in-process TTL/fingerprint cache) a fairly stratified corpus of
    /// normalized note vectors across `bases`, capped at `cap` notes.
    ///
    /// - For SQLite bases, model discovery uses a lightweight metadata `GROUP BY` query without
    ///   reading note bodies or decoding vectors, and vector loading fetches only each base's
    ///   round-robin quota (`LIMIT ?`) so excess vectors are never decoded.
    /// - Candidates are interleaved round-robin across bases (newest-updated first within each
    ///   base), guaranteeing later bases are never starved and making cached corpora
    ///   prefix-reusable across Pairs (`cap = 1000`) and Map (`cap = 300`).
    fn load_similarity_corpus(
        &self,
        bases: &[BaseId],
        explicit: bool,
        cap: usize,
    ) -> Result<Arc<CachedCorpus>> {
        enum ResolvedBase {
            Skipped,
            Sqlite(PathBuf),
            Other(crate::base::Base),
        }

        let mut resolved_bases = Vec::with_capacity(bases.len());
        let mut all_sqlite = true;
        let mut fingerprints = Vec::with_capacity(bases.len());

        for id in bases {
            let stored = match self.require_base(id) {
                Ok(b) => b,
                Err(e) if explicit => return Err(e),
                Err(e) => {
                    tracing::warn!(base = %id, error = %e, "skipping unreadable base in similarity scan");
                    resolved_bases.push(ResolvedBase::Skipped);
                    continue;
                }
            };
            self.reader.require_read(id)?;
            if stored.manifest.provider == SQLITE {
                let db_path = self.base_dir(id).join(SQLITE_DB_FILE);
                fingerprints.push(sqlite_base_fingerprint(&db_path));
                resolved_bases.push(ResolvedBase::Sqlite(db_path));
            } else {
                all_sqlite = false;
                resolved_bases.push(ResolvedBase::Other(stored));
            }
        }

        let loaded_model = self.embedder.model_name_if_known();
        let cache_key = CorpusCacheKey {
            store_dir: self.dir(),
            bases: bases.to_vec(),
            loaded_model: loaded_model.clone(),
        };

        if all_sqlite && let Ok(mut guard) = similarity_cache().lock() {
            let now = Instant::now();
            guard.retain(|e| now.duration_since(e.inserted_at) < SIMILARITY_CACHE_TTL);
            if let Some(entry) = guard.iter().find(|e| {
                e.key == cache_key
                    && e.fingerprints == fingerprints
                    && (e.corpus.cap >= cap || e.corpus.items.len() >= e.corpus.total_embedded)
            }) {
                return Ok(Arc::clone(&entry.corpus));
            }
        }

        // Pass 1: Discover model counts and per-base counts without loading SQLite note bodies.
        let mut total_model_counts: BTreeMap<String, usize> = BTreeMap::new();
        let mut per_base_model_counts: Vec<BTreeMap<String, usize>> =
            vec![BTreeMap::new(); bases.len()];
        let mut preloaded_other: HashMap<usize, RawNoteVectors> = HashMap::new();

        for (base_idx, resolved) in resolved_bases.iter().enumerate() {
            match resolved {
                ResolvedBase::Skipped => {}
                ResolvedBase::Sqlite(db_path) => {
                    let counts = match sqlite_model_counts(db_path) {
                        Ok(c) => c,
                        Err(e) if explicit => return Err(e),
                        Err(e) => {
                            tracing::warn!(
                                base = %bases[base_idx],
                                error = %e,
                                "skipping SQLite base whose metadata query failed"
                            );
                            continue;
                        }
                    };
                    for (m, count) in counts {
                        *total_model_counts.entry(m.clone()).or_default() += count;
                        *per_base_model_counts[base_idx].entry(m).or_default() += count;
                    }
                }
                ResolvedBase::Other(stored) => {
                    let backend = match self.open_backend(stored) {
                        Ok(b) => b,
                        Err(e) if explicit => return Err(e),
                        Err(e) => {
                            tracing::warn!(
                                base = %bases[base_idx],
                                error = %e,
                                "skipping base whose backend failed to open"
                            );
                            continue;
                        }
                    };
                    let mut used_loaded = false;
                    if let Some(loaded) = loaded_model.as_deref() {
                        let vecs = backend.all_vectors(loaded)?;
                        if !vecs.is_empty() {
                            let count = vecs.len();
                            *total_model_counts.entry(loaded.to_string()).or_default() += count;
                            *per_base_model_counts[base_idx]
                                .entry(loaded.to_string())
                                .or_default() += count;
                            preloaded_other.insert(base_idx, vecs);
                            used_loaded = true;
                        }
                    }
                    if !used_loaded {
                        for note in backend.list(&Query::default())? {
                            if let Some(m) = note.embedding.model.as_deref()
                                && !m.is_empty()
                                && note.is_embedded()
                            {
                                *total_model_counts.entry(m.to_string()).or_default() += 1;
                                *per_base_model_counts[base_idx]
                                    .entry(m.to_string())
                                    .or_default() += 1;
                            }
                        }
                    }
                }
            }
        }

        let chosen_model = if let Some(loaded) = loaded_model.as_ref()
            && total_model_counts.contains_key(loaded)
        {
            Some(loaded.clone())
        } else {
            total_model_counts
                .into_iter()
                .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
                .map(|(m, _)| m)
        };

        let Some(model) = chosen_model else {
            let corpus = Arc::new(CachedCorpus {
                model: None,
                total_embedded: 0,
                cap,
                items: Vec::new(),
            });
            if all_sqlite {
                insert_similarity_cache(cache_key, fingerprints, Arc::clone(&corpus));
            }
            return Ok(corpus);
        };

        let per_base_counts: Vec<usize> = per_base_model_counts
            .iter()
            .map(|counts| counts.get(&model).copied().unwrap_or(0))
            .collect();
        let mut total_embedded: usize = per_base_counts.iter().sum();
        let quotas = compute_round_robin_quotas(&per_base_counts, cap);

        // Pass 2: Load only up to each base's fair quota, one base at a time.
        let mut per_base_queues: Vec<VecDeque<IndexedNote>> = Vec::with_capacity(bases.len());
        for (base_idx, resolved) in resolved_bases.iter().enumerate() {
            let quota = quotas[base_idx];
            if quota == 0 {
                per_base_queues.push(VecDeque::new());
                continue;
            }
            let raw_notes: RawNoteVectors = match resolved {
                ResolvedBase::Skipped => Vec::new(),
                ResolvedBase::Sqlite(db_path) => match sqlite_top_vectors(db_path, &model, quota) {
                    Ok(v) => v,
                    Err(e) if explicit => return Err(e),
                    Err(e) => {
                        tracing::warn!(
                            base = %bases[base_idx],
                            error = %e,
                            "skipping SQLite base whose vector read failed"
                        );
                        Vec::new()
                    }
                },
                ResolvedBase::Other(stored) => {
                    let mut vecs = if loaded_model.as_deref() == Some(model.as_str())
                        && let Some(cached) = preloaded_other.remove(&base_idx)
                    {
                        cached
                    } else {
                        match self.open_backend(stored) {
                            Ok(b) => b.all_vectors(&model)?,
                            Err(e) if explicit => return Err(e),
                            Err(e) => {
                                tracing::warn!(
                                    base = %bases[base_idx],
                                    error = %e,
                                    "skipping base whose backend failed to open"
                                );
                                Vec::new()
                            }
                        }
                    };
                    vecs.truncate(quota);
                    vecs
                }
            };

            let mut queue = VecDeque::with_capacity(raw_notes.len());
            for (note_id, raw_chunks) in raw_notes {
                let chunks = normalize_chunks(&raw_chunks);
                if chunks.is_empty() {
                    total_embedded = total_embedded.saturating_sub(1);
                } else {
                    queue.push_back(IndexedNote {
                        base_idx,
                        id: note_id,
                        chunks,
                    });
                }
            }
            per_base_queues.push(queue);
        }

        // Round-robin interleave across bases for prefix-consistent fairness.
        let total_loaded: usize = per_base_queues.iter().map(VecDeque::len).sum();
        let mut items = Vec::with_capacity(total_loaded);
        loop {
            let mut progressed = false;
            for queue in &mut per_base_queues {
                if let Some(note) = queue.pop_front() {
                    items.push(note);
                    progressed = true;
                }
            }
            if !progressed {
                break;
            }
        }

        let corpus = Arc::new(CachedCorpus {
            model: Some(model),
            total_embedded,
            cap,
            items,
        });
        if all_sqlite {
            insert_similarity_cache(cache_key, fingerprints, Arc::clone(&corpus));
        }
        Ok(corpus)
    }
}

fn insert_similarity_cache(
    key: CorpusCacheKey,
    fingerprints: Vec<SqliteBaseFingerprint>,
    corpus: Arc<CachedCorpus>,
) {
    let Ok(mut guard) = similarity_cache().lock() else {
        return;
    };
    let now = Instant::now();
    guard.retain(|e| now.duration_since(e.inserted_at) < SIMILARITY_CACHE_TTL && e.key != key);
    if guard.len() >= SIMILARITY_CACHE_MAX_ENTRIES {
        guard.remove(0);
    }
    guard.push(CacheEntry {
        key,
        fingerprints,
        inserted_at: now,
        corpus,
    });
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

    #[test]
    fn bounded_top_k_heap_retains_best_pairs_with_deterministic_order() {
        let mut heap = BinaryHeap::new();
        let samples = [
            (0.60, "b1", "c", "b1", "d"),
            (0.95, "b1", "a", "b1", "b"),
            (0.80, "b2", "b", "b2", "c"),
            (0.80, "b1", "a", "b1", "c"),
            (0.40, "b3", "x", "b3", "y"),
            (0.90, "b1", "e", "b1", "f"),
        ];
        for (idx, (score, ba, ia, bb, ib)) in samples.into_iter().enumerate() {
            push_bounded_pair(
                &mut heap,
                3,
                TopKPair {
                    score,
                    i: idx,
                    j: idx + 10,
                    chunk_a: 0,
                    chunk_b: 0,
                    tie_key: (ba.into(), ia.into(), bb.into(), ib.into()),
                },
            );
            assert!(heap.len() <= 3);
        }

        let sorted = heap.into_sorted_vec();
        assert_eq!(sorted.len(), 3);
        assert!((sorted[0].score - 0.95).abs() < 1e-6);
        assert!((sorted[1].score - 0.90).abs() < 1e-6);
        assert!((sorted[2].score - 0.80).abs() < 1e-6);
        // Tie-breaker picks lexicographically smaller (b1, a, b1, c) over (b2, b, b2, c).
        assert_eq!(sorted[2].tie_key.0, "b1");
        assert_eq!(sorted[2].tie_key.1, "a");

        // End-to-end check with low min_score and tight limit.
        let (_dir, store) = store_with_hash();
        let b = base("global/topk");
        store.ensure_base(&b).unwrap();
        for i in 0..6 {
            store
                .add(
                    &b,
                    NewKnowledge::new(
                        format!("Shared topic note {i}"),
                        format!("kubernetes pod deployment rollout strategy variant {i}"),
                    ),
                )
                .unwrap();
        }
        let res = store.similar_pairs(&[], 0.0, 3).unwrap();
        assert_eq!(res.pairs.len(), 3);
        assert!(res.pairs[0].score >= res.pairs[1].score);
        assert!(res.pairs[1].score >= res.pairs[2].score);
    }

    #[test]
    fn multi_base_fairness_prevents_earlier_base_from_starving_later_bases() {
        // Direct quota checks, including prefix consistency.
        assert_eq!(compute_round_robin_quotas(&[10, 2, 10], 5), vec![2, 2, 1]);
        assert_eq!(compute_round_robin_quotas(&[10, 2, 10], 8), vec![3, 2, 3]);
        assert_eq!(compute_round_robin_quotas(&[1, 10, 10], 4), vec![1, 2, 1]);
        assert_eq!(compute_round_robin_quotas(&[0, 5, 5], 4), vec![0, 2, 2]);

        // End-to-end check: base A has 6 notes, base B has 4 notes, max_points = 4 -> 2 from each.
        let (_dir, store) = store_with_hash();
        let b1 = base("global/alpha");
        let b2 = base("global/beta");
        store.ensure_base(&b1).unwrap();
        store.ensure_base(&b2).unwrap();

        for i in 0..6 {
            store
                .add(
                    &b1,
                    NewKnowledge::new(
                        format!("Alpha note {i}"),
                        format!("alpha service architecture doc {i}"),
                    ),
                )
                .unwrap();
        }
        for i in 0..4 {
            store
                .add(
                    &b2,
                    NewKnowledge::new(
                        format!("Beta note {i}"),
                        format!("beta deployment playbook doc {i}"),
                    ),
                )
                .unwrap();
        }

        let map = store
            .similarity_map(&[b1.clone(), b2.clone()], 0.0, 4)
            .unwrap();
        assert_eq!(map.total_embedded, 10);
        assert_eq!(map.points.len(), 4);
        let alpha_count = map
            .points
            .iter()
            .filter(|p| p.knowledge.base.as_ref() == Some(&b1))
            .count();
        let beta_count = map
            .points
            .iter()
            .filter(|p| p.knowledge.base.as_ref() == Some(&b2))
            .count();
        assert_eq!(
            alpha_count, 2,
            "expected 2 notes from alpha, got {alpha_count}"
        );
        assert_eq!(
            beta_count, 2,
            "expected 2 notes from beta, got {beta_count}"
        );
    }

    /// The database for the other process of the next test; an ordinary run does not set it.
    #[cfg(unix)]
    const LEAVE_WAL: &str = "ADI_KNOWLEDGE_TEST_LEAVE_WAL";

    /// The other process of the next test, which starts this one by its name.
    #[cfg(unix)]
    #[test]
    fn another_process_leaves_wal() {
        let Some(path) = std::env::var_os(LEAVE_WAL) else {
            return;
        };
        let conn = Connection::open(path).unwrap();
        let mode = conn.query_row("pragma journal_mode = delete", [], |r| {
            r.get::<_, String>(0)
        });
        println!("journal mode: {mode:?}");
    }

    /// SQLite lets nobody leave WAL while another process has the database open, which it knows by
    /// that process's lock.
    #[cfg(unix)]
    #[test]
    fn a_fingerprint_keeps_the_locks_of_this_process() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.db");
        let ours = Connection::open(&path).unwrap();
        ours.execute_batch(
            "pragma journal_mode = wal; create table t (x); insert into t values (1)",
        )
        .unwrap();
        let other_process_leaves_wal = || {
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "similarity::tests::another_process_leaves_wal"])
                .arg("--nocapture")
                .env(LEAVE_WAL, &path)
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&out.stdout).into_owned();
            assert!(said.contains("journal mode: "), "{said}");
            said.contains(r#"Ok("delete")"#)
        };
        assert!(!other_process_leaves_wal(), "before the fingerprint");
        assert!(sqlite_base_fingerprint(&path).db_len > 0);
        assert!(!other_process_leaves_wal(), "after the fingerprint");
        drop(ours);
        assert!(
            other_process_leaves_wal(),
            "once this process has closed it"
        );
    }

    #[test]
    fn similarity_corpus_cache_invalidates_after_note_added() {
        let (_dir, store) = store_with_hash();
        let b = base("global/cache-test");
        store.ensure_base(&b).unwrap();

        store
            .add(
                &b,
                NewKnowledge::new("First note", "rust async tokio runtime"),
            )
            .unwrap();
        store
            .add(
                &b,
                NewKnowledge::new("Second note", "rust async tokio executor"),
            )
            .unwrap();

        let first = store.similar_pairs(&[], 0.1, 10).unwrap();
        assert_eq!(first.total_embedded, 2);
        // Switching to map reuses the cached corpus cleanly.
        let map_before = store.similarity_map(&[], 0.1, 10).unwrap();
        assert_eq!(map_before.total_embedded, 2);

        // Adding a third note mutates SQLite/WAL fingerprint and invalidates the cache.
        store
            .add(
                &b,
                NewKnowledge::new("Third note", "rust async tokio tasks"),
            )
            .unwrap();

        let after = store.similar_pairs(&[], 0.1, 10).unwrap();
        assert_eq!(after.total_embedded, 3);
        assert_eq!(after.scanned, 3);
    }
}
