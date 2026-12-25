//! `/api/embeddings/backends/*` — the registry of embedding backends, and which consumer resolves
//! through each.
//!
//! A **backend** is one complete way to turn text into a vector: a runtime, a model, the dials it
//! runs with, and the fallbacks it may fail over to — set up once here, mirroring
//! `/api/llm/backends`'s flat shape (never built on another backend). It is narrower on purpose:
//! there is no hold, no prober, and no context-window shape to carry, because there is no chat
//! conversation to fail over *within*.
//!
//! Two things only this registry needs of its own, and both are computed rather than stored: **is
//! it here**, and **whether this binary can actually build it** (false only for `candle` without
//! this build's `candle` cargo feature — see [`adi_embeddings::Runtime::available`]), and **which
//! consumer is presently assigned to it** (`embeddings/settings.toml`'s one row per consumer).
//!
//! Like `/api/knowledge/search`, resolving or building an embedder can load a model, so nothing
//! here runs on an async worker (see `adi-app/src/main.rs`'s own note on that route) — not that
//! anything here actually builds one: this whole surface answers off the manifest and the cheap,
//! local [`adi_embeddings::Runtime::available`] check, never [`adi_embeddings::resolve`].

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

use adi_agents::Agents;
use adi_embeddings::{
    CONSUMER_FACTS, CONSUMER_INDEXER, CONSUMER_KNOWLEDGE, EmbeddingBackend,
    EmbeddingBackendManifest, EmbeddingBackends, EmbeddingSettings, Runtime,
};
use adi_facts::FactStore;
use adi_indexer::indexer::PIPELINE_VERSION;
use adi_indexer::storage::Storage;
use adi_indexer::{Indexer, SqliteStorage};
use adi_knowledge::KnowledgeStore;
use adi_projects::Projects;

use crate::types::{
    ConsumerAssignmentDto, ConsumerIndexStatusDto, EmbeddingBackendDto, EmbeddingBackendRef,
    EmbeddingBackendsDto, ReembedConsumerDto, ReembedConsumerRequest, SaveEmbeddingBackend,
    SaveEmbeddingSettings, TestEmbeddingBackend, TestResultDto,
};

use super::knowledge::reembed_base;
use super::response::{FromBody, Response, error, ok_json};

/// Every consumer this build knows to ask, in the order the page shows them — not alphabetical:
/// `indexer` embeds code, `knowledge` embeds notes, `facts` embeds sentences, and that is the order
/// an operator reads them in on the page.
const CONSUMERS: [&str; 3] = [CONSUMER_INDEXER, CONSUMER_KNOWLEDGE, CONSUMER_FACTS];

/// `GET /api/embeddings/backends` — every backend, whether this binary can build it, and which
/// consumer is assigned to it right now.
///
/// A store that has never been seeded (`embeddings/settings.toml` does not exist) answers with an
/// empty registry rather than seeding it — the same laziness [`EmbeddingSettings::load`] documents.
/// `adi-mono embeddings seed` (or simply using an embedding consumer once) is what materializes the
/// defaults; a page view is a read and must stay one.
#[must_use]
pub fn embedding_backends(store: &Agents) -> Response {
    let registry = EmbeddingBackends::with_config(store.config().clone());
    let backends = match registry.list() {
        Ok(backends) => backends,
        Err(e) => return Response::from(&e),
    };
    let settings = match EmbeddingSettings::open(store.config()) {
        Ok(settings) => settings,
        Err(e) => return Response::from(&e),
    };
    ok_json(&backends_dto(store, &backends, &settings))
}

/// `POST /api/embeddings/backends/save` — create or update one backend, then report the fresh
/// registry.
#[must_use]
pub fn save_embedding_backend(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, SaveEmbeddingBackend);
    let runtime = match runtime_from_wire(&req.runtime) {
        Ok(runtime) => runtime,
        Err(resp) => return resp,
    };
    let registry = EmbeddingBackends::with_config(store.config().clone());
    let id = req.id.trim().to_string();
    let manifest = manifest_from(req, runtime);
    if let Err(e) = registry.save(&id, manifest) {
        return Response::from(&e);
    }
    embedding_backends(store)
}

/// `POST /api/embeddings/backends/delete` — remove a backend, then report the fresh registry.
///
/// Refused while a consumer is still assigned to it. Unlike an LLM agent's dangling row (which a
/// chain simply skips over), a consumer whose assignment names nothing cannot resolve *at all* —
/// the next thing that tries to embed with it gets `Error::Unassigned`/`Error::NotFound` instead of
/// a vector, so this refusal is the only warning an operator gets before that happens.
#[must_use]
pub fn delete_embedding_backend(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, EmbeddingBackendRef);
    let id = req.id.trim();
    let settings = match EmbeddingSettings::open(store.config()) {
        Ok(settings) => settings,
        Err(e) => return Response::from(&e),
    };
    let users: Vec<&str> = CONSUMERS
        .into_iter()
        .filter(|consumer| settings.assignments.get(*consumer).map(String::as_str) == Some(id))
        .collect();
    if !users.is_empty() {
        return error(
            409,
            &format!(
                "{id} is still assigned to {} — point {} at another backend first",
                users.join(", "),
                if users.len() == 1 { "it" } else { "them" }
            ),
        );
    }
    let registry = EmbeddingBackends::with_config(store.config().clone());
    match registry.delete(id) {
        Ok(true) => embedding_backends(store),
        Ok(false) => error(404, &format!("no embedding backend named {id}")),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/embeddings/settings` — save the consumer assignments, then report the fresh registry.
///
/// Refused when an assignment names a backend that is not here: worth checking at save time the
/// same way a backend's own fallback list is (`EmbeddingBackends::save`) — a typo caught here never
/// reaches `Error::NotFound` at the next resolve, which is a worse place for an operator to meet it.
#[must_use]
pub fn save_embedding_settings(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, SaveEmbeddingSettings);
    let registry = EmbeddingBackends::with_config(store.config().clone());
    for (consumer, backend) in &req.assignments {
        let backend = backend.trim();
        if backend.is_empty() {
            continue; // clearing a consumer's assignment back out is allowed
        }
        match registry.get(backend) {
            Ok(Some(_)) => {}
            Ok(None) => {
                return error(
                    400,
                    &format!("{consumer} cannot be assigned to {backend} — no such backend"),
                );
            }
            Err(e) => return Response::from(&e),
        }
    }
    let settings = EmbeddingSettings {
        assignments: req
            .assignments
            .into_iter()
            .map(|(consumer, backend)| (consumer, backend.trim().to_string()))
            .filter(|(_, backend)| !backend.is_empty())
            .collect(),
    };
    if let Err(e) = settings.save(&store.config().module(adi_embeddings::EMBEDDINGS_MODULE)) {
        return Response::from(&e);
    }
    embedding_backends(store)
}

/// `POST /api/embeddings/backends/test` — embed one short string through this backend, right now.
/// Either a saved backend's `id`, tested as it stands in the store, or `draft`: the form as
/// currently edited, tested whether or not it has ever been saved — the whole reason
/// [`adi_embeddings::test_manifest`] takes a manifest rather than an id.
///
/// Always a `200` with the verdict inside — a failed test is a successful answer to "does this
/// work", not a broken request.
#[must_use]
pub fn test_embedding_backend(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, TestEmbeddingBackend);
    let manifest = if let Some(draft) = req.draft {
        let runtime = match runtime_from_wire(&draft.runtime) {
            Ok(runtime) => runtime,
            Err(resp) => return resp,
        };
        manifest_from(draft, runtime)
    } else {
        let id = req.id.trim();
        match EmbeddingBackends::with_config(store.config().clone()).get(id) {
            Ok(Some(backend)) => backend.manifest,
            Ok(None) => return error(404, &format!("no embedding backend named {id}")),
            Err(e) => return Response::from(&e),
        }
    };
    ok_json(&test_result_dto(&adi_embeddings::test_manifest(
        store.config(),
        &manifest,
    )))
}

/// `POST /api/embeddings/reembed` — re-embed every base or indexed project for one consumer
/// (`knowledge`, `facts`, or `indexer`) using its currently assigned backend.
///
/// Refused with a 409 while an earlier run for the same consumer is still going. A run takes
/// minutes and does not end when its client gives up on it (a request proxied to a paired node is
/// cut off long before), so a client that asks again must not start a second one beside it.
///
/// This does not apply to a run over a single knowledge base (`POST /api/knowledge/reembed`):
/// whichever of the two gets to that base second waits for the other.
#[must_use]
pub fn reembed_consumer(store: &Agents, body: &[u8]) -> Response {
    let req = require!(body, ReembedConsumerRequest);
    let consumer = req.consumer.trim();
    if !matches!(
        consumer,
        CONSUMER_KNOWLEDGE | CONSUMER_FACTS | CONSUMER_INDEXER
    ) {
        return error(400, "consumer must be one of indexer, knowledge, facts");
    }
    let Some(_guard) = InFlightGuard::enter(consumer) else {
        return error(409, &format!("{consumer} is already being re-embedded"));
    };
    match consumer {
        CONSUMER_KNOWLEDGE => reembed_knowledge_all(store, req.force),
        CONSUMER_FACTS => reembed_facts_all(store, req.force),
        CONSUMER_INDEXER => reembed_indexer_all(store),
        _ => unreachable!(),
    }
}

/// The consumers this process is re-embedding right now.
///
/// A poisoned lock is recovered: a name nobody could take out again would keep its consumer
/// refused until the process restarts.
fn in_flight_set() -> MutexGuard<'static, BTreeSet<String>> {
    static SET: OnceLock<Mutex<BTreeSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(BTreeSet::new()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn is_reembedding(consumer: &str) -> bool {
    in_flight_set().contains(consumer)
}

/// One run's claim on its consumer, given up when dropped.
struct InFlightGuard(String);

impl InFlightGuard {
    /// `None` while another run holds `consumer`. No guard may exist for a claim that was lost:
    /// dropping it would give up the other run's.
    fn enter(consumer: &str) -> Option<Self> {
        if !in_flight_set().insert(consumer.to_string()) {
            return None;
        }
        Some(Self(consumer.to_string()))
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        in_flight_set().remove(&self.0);
    }
}

fn reembed_knowledge_all(store: &Agents, force: bool) -> Response {
    let kb = KnowledgeStore::with_config(store.config().clone());
    let bases = match kb.list_bases(None) {
        Ok(bases) => bases,
        Err(e) => return error(500, &format!("failed to list knowledge bases: {e}")),
    };
    if bases.is_empty() {
        return ok_json(&ReembedConsumerDto {
            consumer: CONSUMER_KNOWLEDGE.to_string(),
            model: String::new(),
            targets: 0,
            embedded: 0,
            skipped: 0,
            failed: 0,
            message: "No knowledge bases to re-embed.".to_string(),
        });
    }

    let mut embedded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut model = String::new();
    for base in &bases {
        match reembed_base(&kb, &base.id, force) {
            Ok(report) => {
                embedded += report.embedded;
                skipped += report.unchanged;
                failed += report.failed.len();
                if model.is_empty()
                    && let Some(m) = report.model
                {
                    model = m;
                }
            }
            Err(e) => return error(500, &format!("failed to re-embed {}: {e}", base.id)),
        }
    }

    let targets = bases.len();
    let base_word = if targets == 1 { "base" } else { "bases" };
    let note_word = if embedded == 1 { "note" } else { "notes" };
    let mut message =
        format!("Re-embedded {embedded} {note_word} across {targets} knowledge {base_word}");
    if skipped > 0 {
        message.push_str(&format!(" ({skipped} up to date)"));
    }
    if failed > 0 {
        message.push_str(&format!(", {failed} failed"));
    }
    if !model.is_empty() {
        message.push_str(&format!(" with {model}"));
    }
    message.push('.');

    ok_json(&ReembedConsumerDto {
        consumer: CONSUMER_KNOWLEDGE.to_string(),
        model,
        targets,
        embedded,
        skipped,
        failed,
        message,
    })
}

fn reembed_facts_all(store: &Agents, force: bool) -> Response {
    let facts = FactStore::with_config(store.config().clone());
    let bases = facts.list_bases(None);
    if bases.is_empty() {
        return ok_json(&ReembedConsumerDto {
            consumer: CONSUMER_FACTS.to_string(),
            model: String::new(),
            targets: 0,
            embedded: 0,
            skipped: 0,
            failed: 0,
            message: "No fact bases to re-embed.".to_string(),
        });
    }

    let mut embedded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut model = String::new();
    for base_id in &bases {
        match facts.reembed(base_id, force) {
            Ok(report) => {
                embedded += report.embedded;
                skipped += report.unchanged;
                failed += report.failed.len();
                if model.is_empty()
                    && let Some(m) = report.model
                {
                    model = m;
                }
            }
            Err(e) => return error(500, &format!("failed to re-embed {base_id}: {e}")),
        }
    }

    let targets = bases.len();
    let base_word = if targets == 1 { "base" } else { "bases" };
    let fact_word = if embedded == 1 { "fact" } else { "facts" };
    let mut message =
        format!("Re-embedded {embedded} {fact_word} across {targets} fact {base_word}");
    if skipped > 0 {
        message.push_str(&format!(" ({skipped} up to date)"));
    }
    if failed > 0 {
        message.push_str(&format!(", {failed} failed"));
    }
    if !model.is_empty() {
        message.push_str(&format!(" with {model}"));
    }
    message.push('.');

    ok_json(&ReembedConsumerDto {
        consumer: CONSUMER_FACTS.to_string(),
        model,
        targets,
        embedded,
        skipped,
        failed,
        message,
    })
}

fn reembed_indexer_all(store: &Agents) -> Response {
    let embedder = match adi_embeddings::resolve(store.config(), CONSUMER_INDEXER) {
        Ok(embedder) => embedder,
        Err(e) => return Response::from(&e),
    };
    let model = embedder.model_name().to_string();
    let dirs = discover_indexed_dirs(store);
    if dirs.is_empty() {
        return ok_json(&ReembedConsumerDto {
            consumer: CONSUMER_INDEXER.to_string(),
            model,
            targets: 0,
            embedded: 0,
            skipped: 0,
            failed: 0,
            message:
                "No indexed repositories found — run `adi-mono indexer index` inside a project first."
                    .to_string(),
        });
    }

    let run = async {
        let mut files_processed = 0usize;
        let mut symbols_indexed = 0usize;
        let mut errors = 0usize;
        for dir in &dirs {
            let indexer = Indexer::open_with_embedder(dir, embedder.clone())
                .await
                .map_err(|e| format!("could not open index at {}: {e}", dir.display()))?;
            let progress = indexer
                .index()
                .await
                .map_err(|e| format!("failed to reindex {}: {e}", dir.display()))?;
            files_processed += usize::try_from(progress.files_processed).unwrap_or(usize::MAX);
            symbols_indexed += usize::try_from(progress.symbols_indexed).unwrap_or(usize::MAX);
            errors += progress.errors.len();
        }
        Ok::<_, String>((files_processed, symbols_indexed, errors))
    };

    let result = match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(run),
        Err(_) => match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => rt.block_on(run),
            Err(e) => Err(format!("could not start async runtime: {e}")),
        },
    };

    let (files_processed, symbols_indexed, failed) = match result {
        Ok(counts) => counts,
        Err(e) => return error(500, &e),
    };

    let targets = dirs.len();
    let proj_word = if targets == 1 { "project" } else { "projects" };
    let file_word = if files_processed == 1 {
        "file"
    } else {
        "files"
    };
    let sym_word = if symbols_indexed == 1 {
        "symbol"
    } else {
        "symbols"
    };
    let mut message = format!(
        "Re-indexed {targets} {proj_word} ({files_processed} {file_word}, {symbols_indexed} {sym_word})"
    );
    if failed > 0 {
        message.push_str(&format!(", {failed} errors"));
    }
    if !model.is_empty() {
        message.push_str(&format!(" with {model}"));
    }
    message.push('.');

    ok_json(&ReembedConsumerDto {
        consumer: CONSUMER_INDEXER.to_string(),
        model,
        targets,
        embedded: files_processed,
        skipped: 0,
        failed,
        message,
    })
}

/// Find every known project or agent working directory that already has a `.adi/tree/index.sqlite`.
fn discover_indexed_dirs(store: &Agents) -> Vec<PathBuf> {
    let mut candidates = BTreeSet::new();
    let projects = Projects::with_config(store.config().clone());
    if let Ok(list) = projects.list() {
        for project in list {
            if !project.is_archived()
                && let Ok(dir) = projects.project_dir(&project.id)
            {
                candidates.insert(dir);
            }
        }
    }
    if let Ok(agents) = store.list() {
        for agent in agents {
            if let Some(raw) = agent
                .manifest
                .arguments
                .get("working_dir")
                .and_then(serde_json::Value::as_str)
            {
                let raw = raw.trim();
                if !raw.is_empty() {
                    candidates.insert(expand_tilde(raw));
                }
            }
        }
    }

    let mut unique = BTreeSet::new();
    for dir in candidates {
        if dir.join(".adi").join("tree").join("index.sqlite").is_file() {
            let canonical = dir.canonicalize().unwrap_or(dir);
            unique.insert(canonical);
        }
    }
    unique.into_iter().collect()
}

fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/")
        && let Ok(home) = std::env::var("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(path)
}

// ------------------------------------------------------------------ mapping

/// A backend definition off the wire — shared by [`save_embedding_backend`] (which writes it) and
/// [`test_embedding_backend`] (which never does). `candle`/`hash` never take a model or width from
/// configuration — the panel and the CLI both leave those fields out of the form entirely for
/// these two runtimes, so whatever arrived here is stale or blank and the fixed pair always wins.
fn manifest_from(req: SaveEmbeddingBackend, runtime: Runtime) -> EmbeddingBackendManifest {
    let (model, dimensions) = match runtime.fixed_model() {
        Some((model, dimensions)) => (model.to_string(), dimensions),
        None => (req.model.trim().to_string(), req.dimensions),
    };
    EmbeddingBackendManifest {
        label: req.label.trim().to_string(),
        runtime,
        model,
        dimensions,
        base_url: blank_to_none(&req.base_url),
        api_key_env: blank_to_none(&req.api_key_env),
        doc_prefix: (!req.doc_prefix.is_empty()).then_some(req.doc_prefix),
        query_prefix: (!req.query_prefix.is_empty()).then_some(req.query_prefix),
        fallbacks: req
            .fallbacks
            .into_iter()
            .map(|f| f.trim().to_string())
            .filter(|f| !f.is_empty())
            .collect(),
        // The store owns the timestamps; a draft under test never reaches it at all.
        created_at: 0,
        updated_at: 0,
    }
}

fn test_result_dto(result: &adi_embeddings::TestResult) -> TestResultDto {
    let dimensions = match &result.verdict {
        adi_embeddings::TestVerdict::Answered { dimensions } => Some(*dimensions),
        adi_embeddings::TestVerdict::Failed { .. } => None,
    };
    TestResultDto {
        verdict: result.verdict.tag().to_string(),
        message: result.message(),
        elapsed_ms: result.elapsed_ms,
        dimensions,
    }
}

/// Every backend as its wire shape, plus one row per consumer saying what it is presently assigned
/// to, whether that assignment would actually resolve, and what is currently indexed on disk.
fn backends_dto(
    store: &Agents,
    backends: &[EmbeddingBackend],
    settings: &EmbeddingSettings,
) -> EmbeddingBackendsDto {
    let out = backends
        .iter()
        .map(|backend| {
            let used_by = CONSUMERS
                .into_iter()
                .filter(|consumer| {
                    settings.assignments.get(*consumer).map(String::as_str)
                        == Some(backend.id.as_str())
                })
                .map(str::to_string)
                .collect();
            backend_dto(backend, used_by)
        })
        .collect();
    let assignments = CONSUMERS
        .into_iter()
        .map(|consumer| {
            let backend_id = settings
                .assignments
                .get(consumer)
                .cloned()
                .unwrap_or_default();
            let assigned = backends.iter().find(|b| b.id == backend_id);
            let resolvable = assigned.is_some_and(|b| b.manifest.runtime.available());
            let expected_model = assigned
                .map(|b| b.manifest.model.as_str())
                .filter(|m| !m.is_empty());
            let index_status = Some(consumer_index_status(store, consumer, expected_model));
            ConsumerAssignmentDto {
                consumer: consumer.to_string(),
                backend: backend_id,
                resolvable,
                index_status,
            }
        })
        .collect();
    EmbeddingBackendsDto {
        backends: out,
        assignments,
    }
}

fn consumer_index_status(
    store: &Agents,
    consumer: &str,
    expected_model: Option<&str>,
) -> ConsumerIndexStatusDto {
    let reembedding = is_reembedding(consumer);
    match consumer {
        CONSUMER_KNOWLEDGE => {
            let kb = KnowledgeStore::with_config(store.config().clone());
            let (total, up_to_date, stale, indexed_models) =
                kb.embedding_summary(expected_model).unwrap_or_default();
            ConsumerIndexStatusDto {
                indexed_models,
                total,
                up_to_date,
                stale,
                last_indexed: None,
                reembedding,
            }
        }
        CONSUMER_FACTS => {
            let facts = FactStore::with_config(store.config().clone());
            let (total, up_to_date, stale, indexed_models) =
                facts.embedding_summary(expected_model);
            ConsumerIndexStatusDto {
                indexed_models,
                total,
                up_to_date,
                stale,
                last_indexed: None,
                reembedding,
            }
        }
        CONSUMER_INDEXER => {
            let dirs = discover_indexed_dirs(store);
            let mut total = 0usize;
            let mut up_to_date = 0usize;
            let mut models = BTreeSet::new();
            let mut last_indexed: Option<String> = None;
            for dir in dirs {
                let db_path = dir.join(".adi").join("tree").join("index.sqlite");
                let Ok(storage) = SqliteStorage::open(&db_path) else {
                    continue;
                };
                let Ok(status) = storage.get_status() else {
                    continue;
                };
                total += 1;
                if !status.embedding_model.is_empty() {
                    models.insert(status.embedding_model.clone());
                }
                // The model alone would pass for a finished index: a rebuild puts it on record
                // before the first file, and the version only once it has been through them all. A
                // later run that could not store some files leaves the version and says incomplete.
                let built = status.pipeline_version == PIPELINE_VERSION && !status.incomplete;
                match expected_model {
                    Some(expected) if built && status.embedding_model == expected => {
                        up_to_date += 1;
                    }
                    None if built && !status.embedding_model.is_empty() => up_to_date += 1,
                    _ => {}
                }
                if let Some(ts) = status.last_indexed
                    && last_indexed.as_deref().is_none_or(|cur| ts.as_str() > cur)
                {
                    last_indexed = Some(ts);
                }
            }
            let stale = total.saturating_sub(up_to_date);
            ConsumerIndexStatusDto {
                indexed_models: models.into_iter().collect(),
                total,
                up_to_date,
                stale,
                last_indexed,
                reembedding,
            }
        }
        _ => ConsumerIndexStatusDto {
            reembedding,
            ..ConsumerIndexStatusDto::default()
        },
    }
}

/// One stored backend as its wire shape, with which consumers name it and whether this binary can
/// build it.
fn backend_dto(backend: &EmbeddingBackend, used_by: Vec<String>) -> EmbeddingBackendDto {
    let m = &backend.manifest;
    EmbeddingBackendDto {
        id: backend.id.clone(),
        label: m.label.clone(),
        runtime: m.runtime.to_string(),
        model: m.model.clone(),
        dimensions: m.dimensions,
        base_url: m.base_url.clone().unwrap_or_default(),
        api_key_env: m.api_key_env.clone().unwrap_or_default(),
        doc_prefix: m.doc_prefix.clone().unwrap_or_default(),
        query_prefix: m.query_prefix.clone().unwrap_or_default(),
        fallbacks: m.fallbacks.clone(),
        created_at: m.created_at,
        updated_at: m.updated_at,
        available: m.runtime.available(),
        used_by,
    }
}

/// The four runtimes, as the closed set they are — an unrecognised spelling is refused by name
/// rather than silently read as one of them (`hash`, being this crate's `#[default]`, is the one a
/// permissive read would quietly fall into).
fn runtime_from_wire(value: &str) -> Result<Runtime, Response> {
    serde_json::from_value(serde_json::Value::String(value.trim().to_string()))
        .map_err(|_| error(400, "runtime must be one of candle, ollama, openai, hash"))
}

fn blank_to_none(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

impl From<&adi_embeddings::Error> for Response {
    fn from(e: &adi_embeddings::Error) -> Self {
        use adi_embeddings::Error;
        let status = match e {
            Error::InvalidName(_) | Error::Arguments(_) => 400,
            Error::NotFound(_) | Error::Unassigned(_) => 404,
            Error::Config(_) | Error::Io(_) | Error::Embed(_) => 500,
        };
        error(status, &e.to_string())
    }
}

impl FromBody for SaveEmbeddingBackend {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"runtime\": \"candle|ollama|openai|hash\", \"model\": \"…\", \"dimensions\": 768, … } with a non-empty id and runtime";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty() && !self.runtime.trim().is_empty()
    }
}

impl FromBody for EmbeddingBackendRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for SaveEmbeddingSettings {
    const EXPECTED: &'static str = "expected JSON body { \"assignments\": { \"indexer\": \"candle\", \"knowledge\": \"candle\", \"facts\": \"ollama\" } }";
}

impl FromBody for TestEmbeddingBackend {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" } or { \"draft\": { \"runtime\": \"candle|ollama|openai|hash\", … } }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
            || self
                .draft
                .as_ref()
                .is_some_and(|d| !d.runtime.trim().is_empty())
    }
}

impl FromBody for ReembedConsumerRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"consumer\": \"indexer|knowledge|facts\" }";

    fn is_complete(&self) -> bool {
        !self.consumer.trim().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use super::*;
    use crate::handlers::knowledge::{reembed_knowledge, reembed_turn};
    use adi_indexer::Status;
    use adi_knowledge::{HashEmbedder, NewKnowledge};
    use serde_json::{Value, json};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::task::JoinHandle;

    fn scratch() -> Agents {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-embedding-backends-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Agents::with_config(adi_config::Config::with_root(root))
    }

    fn save(store: &Agents, id: &str, runtime: &str, model: &str, dimensions: u32) -> Response {
        save_embedding_backend(
            store,
            json!({
                "id": id,
                "runtime": runtime,
                "model": model,
                "dimensions": dimensions,
            })
            .to_string()
            .as_bytes(),
        )
    }

    #[test]
    fn a_fresh_store_lists_nothing_until_something_seeds_it() {
        let store = scratch();
        let v: Value = serde_json::from_str(&embedding_backends(&store).body).unwrap();
        assert!(v["backends"].as_array().unwrap().is_empty());
        // Every known consumer is still reported, unassigned and unresolvable — the page has
        // something to say about `facts` even though nothing has ever embedded through it here.
        assert_eq!(v["assignments"].as_array().unwrap().len(), 3);
        assert!(v["assignments"][0]["backend"].as_str().unwrap().is_empty());
        assert_eq!(v["assignments"][0]["resolvable"], false);
    }

    #[test]
    fn a_backend_round_trips_and_reports_availability() {
        let store = scratch();
        let Response { status, body } = save(&store, "ollama", "ollama", "nomic-embed-text", 768);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["backends"][0]["id"], "ollama");
        assert_eq!(v["backends"][0]["model"], "nomic-embed-text");
        // `ollama` never depends on a cargo feature, so it always reports available.
        assert_eq!(v["backends"][0]["available"], true);
    }

    #[test]
    fn an_unknown_runtime_spelling_is_refused_rather_than_read_as_hash() {
        let store = scratch();
        let Response { status, body } = save(&store, "x", "ollamaa", "m", 8);
        assert_eq!(status, 400, "{body}");
        assert!(body.contains("candle, ollama, openai, hash"), "{body}");
    }

    #[test]
    fn the_settings_report_who_is_assigned_and_whether_it_resolves() {
        let store = scratch();
        save(&store, "ollama", "ollama", "nomic-embed-text", 768);
        let Response { status, body } = save_embedding_settings(
            &store,
            json!({"assignments": {"facts": "ollama"}})
                .to_string()
                .as_bytes(),
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let facts = v["assignments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["consumer"] == "facts")
            .unwrap();
        assert_eq!(facts["backend"], "ollama");
        assert_eq!(facts["resolvable"], true);
        assert_eq!(v["backends"][0]["used_by"], json!(["facts"]));
    }

    /// A rebuild records the new model before its first file, and the pipeline version only once it
    /// has been through all of them.
    #[test]
    fn a_project_is_up_to_date_only_once_its_index_is_built_in_full() {
        let dir = tempfile::tempdir().unwrap();
        let store = Agents::with_config(adi_config::Config::with_root(dir.path()));
        let projects = Projects::with_config(store.config().clone());
        let project = projects.create("Site", None, None).unwrap();
        let tree = projects
            .project_dir(&project.id)
            .unwrap()
            .join(".adi")
            .join("tree");
        std::fs::create_dir_all(&tree).unwrap();
        let index = SqliteStorage::open(&tree.join("index.sqlite")).unwrap();
        let counts = |expected_model| {
            let shown = consumer_index_status(&store, CONSUMER_INDEXER, expected_model);
            assert_eq!(shown.total, 1);
            (shown.up_to_date, shown.stale)
        };

        for (pipeline_version, incomplete, expected) in [
            (0, false, (0, 1)),
            (PIPELINE_VERSION - 1, false, (0, 1)),
            (PIPELINE_VERSION, true, (0, 1)),
            (PIPELINE_VERSION, false, (1, 0)),
        ] {
            let status = Status {
                embedding_model: "assigned".to_string(),
                pipeline_version,
                incomplete,
                ..index.get_status().unwrap()
            };
            index.update_status(&status).unwrap();
            for expected_model in [Some("assigned"), None] {
                assert_eq!(
                    counts(expected_model),
                    expected,
                    "version {pipeline_version}, incomplete {incomplete}, assigned {expected_model:?}"
                );
            }
        }
        assert_eq!(counts(Some("another")), (0, 1));
    }

    #[test]
    fn an_assignment_naming_nothing_is_refused() {
        let store = scratch();
        let Response { status, body } = save_embedding_settings(
            &store,
            json!({"assignments": {"facts": "ghost"}})
                .to_string()
                .as_bytes(),
        );
        assert_eq!(status, 400, "{body}");
        assert!(body.contains("ghost"), "{body}");
    }

    #[test]
    fn a_backend_a_consumer_still_names_is_not_deleted() {
        let store = scratch();
        save(&store, "ollama", "ollama", "nomic-embed-text", 768);
        let _ = save_embedding_settings(
            &store,
            json!({"assignments": {"facts": "ollama"}})
                .to_string()
                .as_bytes(),
        );

        let Response { status, body } = delete_embedding_backend(&store, br#"{"id":"ollama"}"#);
        assert_eq!(status, 409, "{body}");
        assert!(body.contains("facts"), "{body}");

        // Cleared off every consumer, it deletes.
        let _ = save_embedding_settings(
            &store,
            json!({"assignments": {"facts": ""}}).to_string().as_bytes(),
        );
        assert_eq!(
            delete_embedding_backend(&store, br#"{"id":"ollama"}"#).status,
            200
        );
        assert_eq!(
            delete_embedding_backend(&store, br#"{"id":"ollama"}"#).status,
            404
        );
    }

    #[test]
    fn a_body_naming_no_runtime_is_a_400() {
        let store = scratch();
        assert_eq!(save_embedding_backend(&store, br#"{"id":"x"}"#).status, 400);
        assert_eq!(save_embedding_backend(&store, b"{}").status, 400);
        assert_eq!(
            delete_embedding_backend(&store, br#"{"id":""}"#).status,
            400
        );
    }

    /// `hash` never touches a network, which is what makes it a safe fixture for a unit test that
    /// actually embeds — and its width is fixed, so the reported `dimensions` is not a guess.
    #[test]
    fn test_by_id_answers_with_the_embedded_width() {
        let store = scratch();
        save(&store, "hash", "hash", "hash-bow-256", 256);
        let Response { status, body } = test_embedding_backend(&store, br#"{"id":"hash"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["verdict"], "ok", "{body}");
        assert_eq!(v["dimensions"], 256);
    }

    #[test]
    fn test_by_id_of_an_unknown_backend_is_404() {
        let store = scratch();
        assert_eq!(
            test_embedding_backend(&store, br#"{"id":"ghost"}"#).status,
            404
        );
    }

    /// A draft is tested exactly as sent, whether or not it has ever been saved — and nothing about
    /// testing it writes a definition into the store.
    #[test]
    fn a_draft_is_tested_without_ever_being_saved() {
        let store = scratch();
        let Response { status, body } = test_embedding_backend(
            &store,
            br#"{"draft":{"id":"","runtime":"hash","model":"hash-bow-256","dimensions":256}}"#,
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["verdict"], "ok", "{body}");
        assert_eq!(v["dimensions"], 256);
        assert!(
            EmbeddingBackends::with_config(store.config().clone())
                .list()
                .unwrap()
                .is_empty()
        );
    }

    /// `hash`/`candle` never take a model or width from configuration — `manifest_from` overrides
    /// whatever a stale or blank draft sent with the runtime's real, fixed pair, the same override
    /// `save_embedding_backend` applies. A draft naming the wrong width for `hash` therefore still
    /// tests clean, because there is nothing left in the manifest for it to disagree with by the
    /// time [`adi_embeddings::test_manifest`] sees it.
    #[test]
    fn a_fixed_model_runtimes_declared_width_is_never_trusted_from_the_draft() {
        let store = scratch();
        let Response { status, body } = test_embedding_backend(
            &store,
            br#"{"draft":{"id":"","runtime":"hash","model":"whatever","dimensions":9}}"#,
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["verdict"], "ok", "{body}");
        assert_eq!(v["dimensions"], 256);
    }

    #[test]
    fn a_test_body_naming_neither_an_id_nor_a_draft_is_a_400() {
        let store = scratch();
        assert_eq!(test_embedding_backend(&store, b"{}").status, 400);
        assert_eq!(
            test_embedding_backend(&store, br#"{"draft":{"id":"x","runtime":""}}"#).status,
            400
        );
    }

    /// Held by every test that posts a real consumer name: the in-flight set is one per process, so
    /// two of them side by side would refuse each other's runs.
    fn reembeds_take_turns() -> MutexGuard<'static, ()> {
        static TURN: Mutex<()> = Mutex::new(());
        TURN.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[test]
    fn reembed_consumer_validates_consumer_and_handles_empty_stores() {
        let _turn = reembeds_take_turns();
        let store = scratch();
        assert_eq!(reembed_consumer(&store, b"{}").status, 400);
        assert_eq!(
            reembed_consumer(&store, br#"{"consumer":"other"}"#).status,
            400
        );

        save(&store, "hash", "hash", "hash-bow-256", 256);
        let _ = save_embedding_settings(
            &store,
            json!({"assignments": {"indexer": "hash", "knowledge": "hash", "facts": "hash"}})
                .to_string()
                .as_bytes(),
        );

        for consumer in ["knowledge", "facts", "indexer"] {
            let Response { status, body } =
                reembed_consumer(&store, json!({"consumer": consumer}).to_string().as_bytes());
            assert_eq!(status, 200, "{consumer}: {body}");
            let v: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(v["consumer"], consumer);
            assert_eq!(v["targets"], 0);
        }
    }

    /// The names are ones no request can carry, so no other test's run is met here.
    #[test]
    fn a_consumer_is_claimed_by_one_run_until_that_run_ends() {
        let first = InFlightGuard::enter("claimed").expect("nothing holds it yet");
        assert!(InFlightGuard::enter("claimed").is_none());
        assert!(
            is_reembedding("claimed"),
            "the lost claim gave up the first"
        );
        assert!(
            InFlightGuard::enter("another").is_some(),
            "consumers do not wait for each other"
        );

        drop(first);
        assert!(!is_reembedding("claimed"));
        assert!(InFlightGuard::enter("claimed").is_some());
    }

    /// Whether the page is told that `knowledge` is being re-embedded, which is what its button
    /// goes by.
    fn reported_as_reembedding(store: &Agents) -> bool {
        let v: Value = serde_json::from_str(&embedding_backends(store).body).unwrap();
        let knowledge = v["assignments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["consumer"] == "knowledge")
            .unwrap();
        knowledge["index_status"]["reembedding"] == true
    }

    /// A store whose one base, `global/notes`, holds one note. Any model but [`HashEmbedder`]'s finds
    /// that note stale.
    fn store_with_a_note(root: &Path) -> Agents {
        let store = Agents::with_config(adi_config::Config::with_root(root));
        let notes = KnowledgeStore::with_config(store.config().clone())
            .with_embedder(Arc::new(HashEmbedder));
        let base = "global/notes".parse().unwrap();
        notes.ensure_base(&base).unwrap();
        let note = NewKnowledge {
            title: "Deploy".to_string(),
            ..NewKnowledge::default()
        };
        notes.add(&base, note).unwrap();
        store
    }

    /// Assigns `knowledge` to an ollama that answers when the test does. A run is held inside its
    /// embedder until then, so whatever is asked for next always arrives in the middle of it.
    async fn assign_held_ollama(store: &Agents) -> TcpListener {
        let ollama = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend = json!({
            "id": "ollama",
            "runtime": "ollama",
            "model": "nomic-embed-text",
            "dimensions": 1,
            "base_url": format!("http://{}", ollama.local_addr().unwrap()),
        });
        let saved = save_embedding_backend(store, backend.to_string().as_bytes());
        assert_eq!(saved.status, 200, "{}", saved.body);
        let assigned = save_embedding_settings(store, br#"{"assignments":{"knowledge":"ollama"}}"#);
        assert_eq!(assigned.status, 200, "{}", assigned.body);
        ollama
    }

    fn reembed_every_base(store: &Agents) -> JoinHandle<Response> {
        let store = store.clone();
        tokio::task::spawn_blocking(move || {
            reembed_consumer(&store, br#"{"consumer":"knowledge"}"#)
        })
    }

    /// A run over every base, and the connection on which it is waiting for its vector.
    async fn held_run(store: &Agents, ollama: &TcpListener) -> (JoinHandle<Response>, TcpStream) {
        let mut run = reembed_every_base(store);
        let asked = tokio::select! {
            connection = ollama.accept() => connection.unwrap().0,
            ended = &mut run => panic!("the first run never asked for a vector: {ended:?}"),
        };
        (run, asked)
    }

    /// Gives a [`held_run`] its vector, which is all it needs to end.
    async fn let_go((run, mut asked): (JoinHandle<Response>, TcpStream)) {
        crate::http::read_request(&mut asked).await.unwrap();
        crate::http::write_json(&mut asked, 200, r#"{"embeddings":[[1.0]]}"#)
            .await
            .unwrap();
        let Response { status, body } = run.await.unwrap();
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["embedded"], 1, "{body}");
    }

    #[test]
    fn a_second_reembed_is_refused_while_the_first_is_running() {
        let _turn = reembeds_take_turns();
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_a_note(dir.path());
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let ollama = assign_held_ollama(&store).await;
            let first = held_run(&store, &ollama).await;

            let Response { status, body } = tokio::select! {
                second = reembed_every_base(&store) => second.unwrap(),
                _ = ollama.accept() => panic!("a second run is embedding beside the first"),
            };
            assert_eq!(status, 409, "{body}");
            assert!(
                body.contains("knowledge is already being re-embedded"),
                "{body}"
            );
            assert!(
                reported_as_reembedding(&store),
                "the refused request cleared the running one's mark"
            );

            let_go(first).await;
            assert!(!reported_as_reembedding(&store));
            let next = reembed_every_base(&store).await.unwrap();
            assert_eq!(next.status, 200, "the next run starts");
        });
    }

    /// The knowledge page re-embeds one base through an endpoint of its own, over the same notes.
    #[test]
    fn a_base_asked_for_by_name_waits_for_the_run_over_every_base() {
        let _turn = reembeds_take_turns();
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_a_note(dir.path());
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let ollama = assign_held_ollama(&store).await;
            let every_base = held_run(&store, &ollama).await;

            let notes = KnowledgeStore::with_config(store.config().clone());
            let one_base = tokio::task::spawn_blocking(move || {
                reembed_knowledge(&notes, br#"{"base":"global/notes"}"#)
            });
            let turn = reembed_turn(&"global/notes".parse().unwrap());
            // Held by this test, by the run, and by the request once it has come to wait.
            let waiting = async {
                while Arc::strong_count(&turn) < 3 {
                    assert!(!one_base.is_finished(), "the request did not wait");
                    tokio::task::yield_now().await;
                }
            };
            tokio::select! {
                () = waiting => {}
                _ = ollama.accept() => panic!("a second run is embedding beside the first"),
            }

            let_go(every_base).await;
            let Response { status, body } = one_base.await.unwrap();
            assert_eq!(status, 200, "{body}");
            let v: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(v["embedded"], 0, "{body}");
            assert_eq!(v["unchanged"], 1, "{body}");
        });
    }
}
