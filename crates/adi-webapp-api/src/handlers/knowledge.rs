//! `/api/knowledge/*` — the control panel over [`adi_knowledge`].
//!
//! The panel acts for the person who owns the store, so every handler runs as the
//! [admin](adi_knowledge::Reader::admin) reader that [`KnowledgeStore::open`] gives: the three
//! isolation levels shape what an *agent* reaches, and the operator looking at their own machine
//! is not an agent. What the page shows about the levels is therefore descriptive — which base
//! sits at which level, whose it is — not a fence it is standing behind.
//!
//! The store is held by the host for the life of the process ([`adi-app`](../adi-app)'s `App`),
//! which is what keeps the embedding model resident. A handler that opened its own store per
//! request would reload ~300MB of weights on every search.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError, Weak};

use adi_knowledge::{
    BaseId, DEFAULT_MAP_MAX_POINTS, DEFAULT_MAP_MIN_SCORE, DEFAULT_PAIR_LIMIT,
    DEFAULT_PAIR_MIN_SCORE, DEFAULT_SIMILAR_LIMIT, Error as KnowledgeStoreError, Filter, Knowledge,
    KnowledgePatch, KnowledgeStore, NewKnowledge, ReembedReport, Saved,
};

use crate::types::{
    KnowledgeBaseDto, KnowledgeBaseRef, KnowledgeHitDto, KnowledgeNoteDto, KnowledgeNoteRef,
    KnowledgeNotes, KnowledgeProviderDto, KnowledgeReembed, KnowledgeResults, KnowledgeSaved,
    KnowledgeSearch, KnowledgeSimilarPairDto, KnowledgeSimilarPairsRequest,
    KnowledgeSimilarPairsResponse, KnowledgeSimilarRequest, KnowledgeSimilarResponse,
    KnowledgeSimilarityEdgeDto, KnowledgeSimilarityMapRequest, KnowledgeSimilarityMapResponse,
    KnowledgeSimilarityPointDto, KnowledgeState, NewKnowledgeBase, NewKnowledgeNote,
};

use super::response::{FromBody, Response, clean, error, ok_json};

/// How many notes a list returns when the request names no limit. Generous for a page that
/// shows one base at a time, and bounded so a base grown to thousands cannot wedge the panel.
const LIST_LIMIT: usize = 200;

/// How many hits a search returns by default.
const SEARCH_LIMIT: usize = 20;

/// `GET /api/knowledge` — every base with its counts, plus the providers this build offers.
///
/// Every mutation below answers with this same state, so the page refreshes from one round-trip.
#[must_use]
pub fn knowledge(store: &KnowledgeStore) -> Response {
    let bases = match store.list_bases(None) {
        Ok(bases) => bases,
        Err(e) => return Response::from(&e),
    };
    let mut out = Vec::with_capacity(bases.len());
    for base in bases {
        out.push(base_dto(store, &base));
    }
    ok_json(&KnowledgeState {
        bases: out,
        providers: store
            .providers()
            .all()
            .iter()
            .map(|p| KnowledgeProviderDto {
                name: p.name().to_string(),
                description: p.description().to_string(),
            })
            .collect(),
        model: store.model_name_if_loaded(),
    })
}

/// `POST /api/knowledge/base/create` — make a base, then report the fresh state.
#[must_use]
pub fn create_knowledge_base(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, NewKnowledgeBase);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match store.create_base(
        &id,
        clean(req.provider).as_deref(),
        clean(req.description).as_deref(),
        BTreeMap::new(),
    ) {
        Ok(_) => knowledge(store),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/base/remove` — delete a base and everything in it.
#[must_use]
pub fn remove_knowledge_base(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeBaseRef);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match store.delete_base(&id) {
        Ok(_) => knowledge(store),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/reembed` — embed everything in a base that needs it.
///
/// This is the one endpoint that can take a while: it waits for any other run over the same base,
/// loads the model if nothing has yet, then embeds every note that is still stale. The page calls
/// it deliberately, from a button, and shows the report.
#[must_use]
pub fn reembed_knowledge(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeBaseRef);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match reembed_base(store, &id, false) {
        Ok(report) => ok_json(&KnowledgeReembed {
            base: id.to_string(),
            scanned: report.scanned,
            embedded: report.embedded,
            unchanged: report.unchanged,
            chunks: report.chunks,
            failed: report
                .failed
                .into_iter()
                .map(|f| format!("{}: {}", f.id, f.error))
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// Re-embed one base, once no other run in this process is going over it.
///
/// A run embeds every note that was stale when it listed the base, so two at once would put the
/// same notes through the model twice. The later one waits, and then finds them current. A request
/// for one base and the run over all of them ([`reembed_consumer`](super::reembed_consumer)) both
/// come through here.
///
/// It waits rather than being refused, because the run over all of them can neither skip a base
/// that is busy nor fail on it.
pub(super) fn reembed_base(
    store: &KnowledgeStore,
    base: &BaseId,
    force: bool,
) -> adi_knowledge::Result<ReembedReport> {
    let turn = reembed_turn(base);
    let _turn = turn.lock().unwrap_or_else(PoisonError::into_inner);
    store.reembed(base, force)
}

/// The locks that [`reembed_turn`] has given out, each for as long as somebody has it.
static REEMBED_TURNS: Mutex<BTreeMap<BaseId, Weak<Mutex<()>>>> = Mutex::new(BTreeMap::new());

/// The lock that every run over `base` takes.
///
/// Entries whose lock nobody has any more are cleared out on the way: a request can name any base,
/// even one that does not exist, so they would add up.
pub(super) fn reembed_turn(base: &BaseId) -> Arc<Mutex<()>> {
    let mut turns = REEMBED_TURNS.lock().unwrap_or_else(PoisonError::into_inner);
    turns.retain(|_, turn| turn.strong_count() > 0);
    if let Some(turn) = turns.get(base).and_then(Weak::upgrade) {
        return turn;
    }
    let turn = Arc::new(Mutex::new(()));
    turns.insert(base.clone(), Arc::downgrade(&turn));
    turn
}

/// `POST /api/knowledge/notes` — the notes in one base, newest first.
#[must_use]
pub fn knowledge_notes(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeBaseRef);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let filter = Filter {
        tags: req.tags,
        limit: Some(req.limit.unwrap_or(LIST_LIMIT)),
        stale_only: false,
    };
    match store.list(&id, &filter) {
        Ok(notes) => ok_json(&KnowledgeNotes {
            base: id.to_string(),
            notes: notes.iter().map(note_dto).collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/note/get` — one note in full.
#[must_use]
pub fn knowledge_note(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeNoteRef);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match store.get(&id, req.id.trim()) {
        Ok(Some(note)) => ok_json(&note_dto(&note)),
        Ok(None) => error(404, &format!("no such knowledge: {}", req.id.trim())),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/note/add` — write a note, embedding it on the way in.
#[must_use]
pub fn add_knowledge_note(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, NewKnowledgeNote);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let new = NewKnowledge {
        title: req.title,
        body: req.body,
        tags: req.tags,
        source: clean(req.source),
        id: None,
    };
    match store.add(&id, new) {
        Ok(saved) => ok_json(&saved_dto(saved)),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/note/edit` — change a note; absent fields are left alone.
///
/// A change to the embedded text re-embeds; a change to anything else keeps the vectors, which
/// is the store's rule and not this handler's — it only forwards the patch.
#[must_use]
pub fn edit_knowledge_note(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, EditNote);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let patch = KnowledgePatch {
        title: req.title,
        body: req.body,
        tags: req.tags,
        // `Some(None)` clears the source; the page sends a blank string for that, and omitting
        // the field entirely leaves whatever the note already had.
        source: req.source.map(|s| clean(Some(s))),
    };
    match store.update(&id, req.id.trim(), patch) {
        Ok(saved) => ok_json(&saved_dto(saved)),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/note/remove` — delete a note, then report the base's fresh list.
#[must_use]
pub fn remove_knowledge_note(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeNoteRef);
    let id = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match store.remove(&id, req.id.trim()) {
        Ok(_) => {
            let listing = KnowledgeBaseRef {
                base: req.base,
                tags: Vec::new(),
                limit: None,
            };
            match serde_json::to_vec(&listing) {
                Ok(bytes) => knowledge_notes(store, &bytes),
                Err(e) => error(500, &format!("re-listing the base: {e}")),
            }
        }
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/search` — rank by meaning, or by words with `text: true`.
///
/// With no `bases` named this searches every base, which is what the page's search box does: a
/// question is rarely about one collection, and the query is embedded once however many bases
/// it is put to. One that cannot be read is then missing from the `bases` of the answer; a base
/// that was named fails the request instead.
#[must_use]
pub fn search_knowledge(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeSearch);
    let query = req.query.trim();
    let limit = req.limit.unwrap_or(SEARCH_LIMIT);
    let found = if req.bases.is_empty() {
        let found = if req.text {
            store.search_text_visible(query, limit)
        } else {
            store.search_visible(query, limit)
        };
        found.map(|found| (found.bases, found.hits))
    } else {
        let bases = match parse_bases(&req.bases) {
            Ok(bases) => bases,
            Err(resp) => return resp,
        };
        let hits = if req.text {
            store.search_text(&bases, query, limit)
        } else {
            store.search(&bases, query, limit)
        };
        hits.map(|hits| (bases, hits))
    };
    match found {
        Ok((bases, hits)) => ok_json(&KnowledgeResults {
            query: req.query,
            semantic: !req.text,
            bases: bases.iter().map(ToString::to_string).collect(),
            hits: hits
                .into_iter()
                .map(|h| KnowledgeHitDto {
                    note: note_dto(&h.knowledge),
                    score: h.score,
                    chunk: h.chunk,
                })
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/similar` — notes most similar to a given note by stored embeddings.
#[must_use]
pub fn similar_knowledge_notes(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeSimilarRequest);
    let base = match parse_base(&req.base) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let bases = match parse_bases(&req.bases) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let limit = req.limit.unwrap_or(DEFAULT_SIMILAR_LIMIT).clamp(1, 50);
    let min_score = req.min_score.unwrap_or(0.0);
    match store.similar_notes(&base, req.id.trim(), &bases, limit, min_score) {
        Ok(res) => ok_json(&KnowledgeSimilarResponse {
            base: res.base.to_string(),
            id: res.id,
            model: res.model,
            bases: res.bases.iter().map(ToString::to_string).collect(),
            hits: res
                .hits
                .into_iter()
                .map(|h| KnowledgeHitDto {
                    note: note_dto(&h.knowledge),
                    score: h.score,
                    chunk: h.chunk,
                })
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/similar/pairs` — pairwise embedding similarity / near-duplicate scan.
#[must_use]
pub fn similar_knowledge_pairs(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeSimilarPairsRequest);
    let bases = match parse_bases(&req.bases) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let min_score = req.min_score.unwrap_or(DEFAULT_PAIR_MIN_SCORE);
    let limit = req.limit.unwrap_or(DEFAULT_PAIR_LIMIT).clamp(1, 200);
    match store.similar_pairs(&bases, min_score, limit) {
        Ok(res) => ok_json(&KnowledgeSimilarPairsResponse {
            model: res.model,
            bases: res.bases.iter().map(ToString::to_string).collect(),
            min_score: res.min_score,
            scanned: res.scanned,
            total_embedded: res.total_embedded,
            pairs: res
                .pairs
                .into_iter()
                .map(|p| KnowledgeSimilarPairDto {
                    a: note_dto(&p.a),
                    b: note_dto(&p.b),
                    score: p.score,
                    chunk_a: p.chunk_a,
                    chunk_b: p.chunk_b,
                })
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/knowledge/similar/map` — 2D PCA similarity map and clusters over stored embeddings.
#[must_use]
pub fn knowledge_similarity_map(store: &KnowledgeStore, body: &[u8]) -> Response {
    let req = require!(body, KnowledgeSimilarityMapRequest);
    let bases = match parse_bases(&req.bases) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let min_score = req.min_score.unwrap_or(DEFAULT_MAP_MIN_SCORE);
    let max_points = req.max_points.unwrap_or(DEFAULT_MAP_MAX_POINTS);
    match store.similarity_map(&bases, min_score, max_points) {
        Ok(res) => ok_json(&KnowledgeSimilarityMapResponse {
            model: res.model,
            bases: res.bases.iter().map(ToString::to_string).collect(),
            min_score: res.min_score,
            total_embedded: res.total_embedded,
            clusters: res.clusters,
            points: res
                .points
                .into_iter()
                .map(|p| KnowledgeSimilarityPointDto {
                    note: note_dto(&p.knowledge),
                    x: p.x,
                    y: p.y,
                    cluster: p.cluster,
                })
                .collect(),
            edges: res
                .edges
                .into_iter()
                .map(|e| KnowledgeSimilarityEdgeDto {
                    a_base: e.a_base.to_string(),
                    a_id: e.a_id,
                    b_base: e.b_base.to_string(),
                    b_id: e.b_id,
                    score: e.score,
                })
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// The edit request. Declared here rather than in `types` because every field is a
/// three-state (absent = unchanged), which only this endpoint speaks.
#[derive(Debug, serde::Deserialize)]
struct EditNote {
    base: String,
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
    #[serde(default)]
    source: Option<String>,
}

fn base_dto(store: &KnowledgeStore, base: &adi_knowledge::Base) -> KnowledgeBaseDto {
    let mut dto = KnowledgeBaseDto {
        id: base.id.to_string(),
        level: base.level().to_string(),
        owner: base.id.scope.owner().map(ToString::to_string),
        name: base.id.name.clone(),
        provider: base.manifest.provider.clone(),
        description: base.manifest.description.clone(),
        memory: base.is_memory(),
        notes: 0,
        embedded: 0,
        stale: 0,
        error: None,
        created_at: base.manifest.created_at,
        updated_at: base.manifest.updated_at,
    };
    // A base whose provider this build cannot open still belongs in the listing — saying so is
    // the point. Reporting it as empty would read as "nothing in here", which is a different and
    // wrong answer.
    match store.base_status(&base.id) {
        Ok(status) => {
            dto.notes = status.notes;
            dto.embedded = status.embedded;
            dto.stale = status.stale;
        }
        Err(e) => dto.error = Some(e.to_string()),
    }
    dto
}

fn note_dto(note: &Knowledge) -> KnowledgeNoteDto {
    KnowledgeNoteDto {
        id: note.id.clone(),
        base: note
            .base
            .as_ref()
            .map(ToString::to_string)
            .unwrap_or_default(),
        title: note.title.clone(),
        body: note.body.clone(),
        tags: note.tags.clone(),
        source: note.source.clone(),
        embedded: note.is_embedded(),
        chunks: note.embedding.chunks,
        model: note.embedding.model.clone(),
        created_at: note.created_at,
        updated_at: note.updated_at,
    }
}

fn saved_dto(saved: Saved) -> KnowledgeSaved {
    KnowledgeSaved {
        note: note_dto(&saved.knowledge),
        embedded: saved.embedded,
        embed_error: saved.embed_error,
    }
}

/// Parse a written base id, answering with a 400 rather than a panic on anything else.
fn parse_base(raw: &str) -> Result<BaseId, Response> {
    raw.trim()
        .parse::<BaseId>()
        .map_err(|e| error(400, &e.to_string()))
}

fn parse_bases(raws: &[String]) -> Result<Vec<BaseId>, Response> {
    let mut out = Vec::with_capacity(raws.len());
    for raw in raws {
        out.push(parse_base(raw)?);
    }
    Ok(out)
}

impl FromBody for NewKnowledgeBase {
    const EXPECTED: &'static str = "expected JSON body { \"base\": \"global/<name>\", \"provider\"?: \"…\", \"description\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.base.trim().is_empty()
    }
}

impl FromBody for KnowledgeBaseRef {
    const EXPECTED: &'static str = "expected JSON body { \"base\": \"global/<name>\" }";

    fn is_complete(&self) -> bool {
        !self.base.trim().is_empty()
    }
}

impl FromBody for KnowledgeNoteRef {
    const EXPECTED: &'static str =
        "expected JSON body { \"base\": \"global/<name>\", \"id\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.base.trim().is_empty() && !self.id.trim().is_empty()
    }
}

impl FromBody for NewKnowledgeNote {
    const EXPECTED: &'static str = "expected JSON body { \"base\": \"global/<name>\", \"title\": \"…\", \"body\"?: \"…\", \"tags\"?: [], \"source\"?: \"…\" } — a note needs a title or a body";

    fn is_complete(&self) -> bool {
        let has_content = !self.title.trim().is_empty() || !self.body.trim().is_empty();
        !self.base.trim().is_empty() && has_content
    }
}

impl FromBody for EditNote {
    const EXPECTED: &'static str = "expected JSON body { \"base\": \"global/<name>\", \"id\": \"…\", \"title\"?, \"body\"?, \"tags\"?, \"source\"? } — omitted fields are left as they are";

    fn is_complete(&self) -> bool {
        !self.base.trim().is_empty() && !self.id.trim().is_empty()
    }
}

impl FromBody for KnowledgeSearch {
    const EXPECTED: &'static str =
        "expected JSON body { \"query\": \"…\", \"bases\"?: [], \"limit\"?: 20, \"text\"?: false }";

    fn is_complete(&self) -> bool {
        !self.query.trim().is_empty()
    }
}

impl FromBody for KnowledgeSimilarRequest {
    const EXPECTED: &'static str = "expected JSON body { \"base\": \"global/<name>\", \"id\": \"…\", \"bases\"?: [], \"limit\"?: 10, \"min_score\"?: 0.0 }";

    fn is_complete(&self) -> bool {
        !self.base.trim().is_empty() && !self.id.trim().is_empty()
    }
}

impl FromBody for KnowledgeSimilarPairsRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"bases\"?: [], \"min_score\"?: 0.55, \"limit\"?: 50 }";
}

impl FromBody for KnowledgeSimilarityMapRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"bases\"?: [], \"min_score\"?: 0.55, \"max_points\"?: 300 }";
}

// A store error's HTTP status: a malformed name or id is the caller's (400), a missing base or
// note is a 404, a refusal is a 403, and everything else is the machine's (500).
impl From<&KnowledgeStoreError> for Response {
    fn from(e: &KnowledgeStoreError) -> Self {
        let status = match e {
            KnowledgeStoreError::InvalidName(_)
            | KnowledgeStoreError::BadBaseId(_)
            | KnowledgeStoreError::Empty => 400,
            KnowledgeStoreError::NoSuchBase(_)
            | KnowledgeStoreError::NoSuchKnowledge(_)
            | KnowledgeStoreError::NoSuchProvider(_) => 404,
            // Another write holding the base right now is a conflict, not a fault — the same
            // code `BaseExists` already uses, and recoverable the same way: ask again.
            KnowledgeStoreError::BaseExists(_) | KnowledgeStoreError::Busy(_) => 409,
            KnowledgeStoreError::Denied { .. } => 403,
            // An embedder that will not load is a machine problem, and the message says which —
            // no model on disk, no network on a first run. A 503 rather than a 500 because it is
            // the kind of failure that stops being true.
            KnowledgeStoreError::Embed(_) => 503,
            KnowledgeStoreError::Backend(_)
            | KnowledgeStoreError::Config(_)
            | KnowledgeStoreError::Io(_) => 500,
        };
        error(status, &e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;
    use adi_indexer::embed::EmbedError;
    use adi_knowledge::{Embedder, HashEmbedder, Providers};

    /// A store on a scratch root with a stand-in embedder — the handlers are what is under test,
    /// not the model. Same rooting convention as the other handler tests here.
    fn scratch(tag: &str) -> KnowledgeStore {
        let root = std::env::temp_dir().join(format!(
            "adi-knowledge-api-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        KnowledgeStore::with_config(adi_config::Config::with_root(root))
            .with_providers(Arc::new(Providers::builtin()))
            .with_embedder(Arc::new(HashEmbedder))
    }

    fn json(resp: &Response) -> serde_json::Value {
        serde_json::from_str(&resp.body).expect("json body")
    }

    fn body<T: serde::Serialize>(value: &T) -> Vec<u8> {
        serde_json::to_vec(value).expect("encode")
    }

    /// A setup call that has to have worked. A test whose fixture failed silently proves
    /// nothing — it just asserts against an empty store.
    fn must(resp: Response) {
        assert!(
            (200..300).contains(&resp.status),
            "setup failed: {} {}",
            resp.status,
            resp.body
        );
    }

    #[test]
    fn the_state_lists_bases_with_their_level_and_counts() {
        let store = scratch("state");
        assert_eq!(
            create_knowledge_base(
                &store,
                &body(&serde_json::json!({ "base": "global/runbooks", "description": "ops" }))
            )
            .status,
            200
        );
        let resp = knowledge(&store);
        assert_eq!(resp.status, 200);
        let v = json(&resp);
        assert_eq!(v["bases"][0]["id"], "global/runbooks");
        assert_eq!(v["bases"][0]["level"], "global");
        assert_eq!(v["bases"][0]["provider"], "sqlite");
        assert_eq!(v["bases"][0]["notes"], 0);
        // The providers this build offers travel with the state, so the create form can offer them.
        assert!(v["providers"].as_array().expect("providers").len() >= 2);
    }

    #[test]
    fn a_note_is_added_embedded_and_listed() {
        let store = scratch("notes");
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));

        let resp = add_knowledge_note(
            &store,
            &body(&serde_json::json!({
                "base": "global/n", "title": "Restarting the panel",
                "body": "launchctl kickstart", "tags": ["ops"],
            })),
        );
        assert_eq!(resp.status, 200);
        let v = json(&resp);
        assert_eq!(v["note"]["id"], "restarting-the-panel");
        assert_eq!(v["embedded"], true, "{v}");

        let listed = json(&knowledge_notes(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        assert_eq!(listed["notes"].as_array().expect("notes").len(), 1);
        assert_eq!(listed["notes"][0]["tags"][0], "ops");
    }

    #[test]
    fn search_ranks_and_says_what_it_covered() {
        let store = scratch("search");
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        for title in ["Restart the control panel", "Sourdough hydration"] {
            must(add_knowledge_note(
                &store,
                &body(&serde_json::json!({ "base": "global/n", "title": title })),
            ));
        }
        let v = json(&search_knowledge(
            &store,
            &body(&serde_json::json!({ "query": "restart the panel" })),
        ));
        assert_eq!(v["semantic"], true);
        assert_eq!(
            v["bases"][0], "global/n",
            "an empty request covers everything"
        );
        assert_eq!(v["hits"][0]["id"], "restart-the-control-panel");
        assert!(v["hits"][0]["score"].as_f64().expect("score") > 0.0);

        // …and the word path needs no model at all.
        let text = json(&search_knowledge(
            &store,
            &body(&serde_json::json!({ "query": "sourdough", "text": true })),
        ));
        assert_eq!(text["semantic"], false);
        assert_eq!(text["hits"][0]["id"], "sourdough-hydration");
    }

    /// With no base named, one that cannot be read must not cost the answer from all the others,
    /// and the answer must not claim to have looked in it.
    #[test]
    fn a_search_over_every_base_answers_without_the_one_it_cannot_read() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = KnowledgeStore::with_config(adi_config::Config::with_root(dir.path()))
            .with_embedder(Arc::new(HashEmbedder));
        let break_base = |base: &str| {
            let id: BaseId = base.parse().expect("base id");
            std::fs::write(
                store.base_dir(&id).join("base.toml"),
                "provider = \"qdrant\"\n",
            )
            .expect("write the manifest");
        };
        for base in ["global/a", "global/b", "global/c"] {
            must(create_knowledge_base(
                &store,
                &body(&serde_json::json!({ "base": base })),
            ));
            must(add_knowledge_note(
                &store,
                &body(&serde_json::json!({ "base": base, "title": "Deploy the panel" })),
            ));
        }
        let search = |bases: &[&str], text: bool| {
            search_knowledge(
                &store,
                &body(&serde_json::json!({
                    "query": "deploy the panel", "bases": bases, "text": text,
                })),
            )
        };

        break_base("global/b");
        for text in [false, true] {
            let every = search(&[], text);
            assert_eq!(every.status, 200, "text: {text}, {}", every.body);
            let every = json(&every);
            assert_eq!(every["bases"], serde_json::json!(["global/a", "global/c"]));
            let hits = every["hits"].as_array().expect("hits");
            let found: Vec<_> = hits.iter().map(|hit| &hit["base"]).collect();
            assert_eq!(found, ["global/a", "global/c"]);

            // A base that was named is one the question was put to.
            let named = search(&["global/a", "global/b"], text);
            assert_eq!(named.status, 404, "text: {text}, {}", named.body);
            assert!(named.body.contains("qdrant"), "{}", named.body);
        }

        break_base("global/a");
        break_base("global/c");
        for text in [false, true] {
            let none = search(&[], text);
            assert_eq!(none.status, 404, "text: {text}, {}", none.body);
            assert!(none.body.contains("qdrant"), "{}", none.body);
        }
    }

    #[test]
    fn an_edit_that_names_no_new_text_keeps_the_note_embedded() {
        let store = scratch("edit");
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        must(add_knowledge_note(
            &store,
            &body(&serde_json::json!({ "base": "global/n", "title": "A", "body": "one" })),
        ));
        let v = json(&edit_knowledge_note(
            &store,
            &body(&serde_json::json!({ "base": "global/n", "id": "a", "source": "docs/x.md" })),
        ));
        assert_eq!(v["note"]["source"], "docs/x.md");
        assert_eq!(v["note"]["body"], "one", "an omitted field is left alone");
        assert_eq!(v["embedded"], true);
    }

    #[test]
    fn removing_a_note_answers_with_the_bases_fresh_list() {
        let store = scratch("remove");
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        must(add_knowledge_note(
            &store,
            &body(&serde_json::json!({ "base": "global/n", "title": "A" })),
        ));
        let v = json(&remove_knowledge_note(
            &store,
            &body(&serde_json::json!({ "base": "global/n", "id": "a" })),
        ));
        assert_eq!(v["notes"].as_array().expect("notes").len(), 0);
    }

    /// The statuses the page keys its messages off: a bad id is the caller's fault, a missing
    /// base is a 404, and a base that already exists is a 409 rather than a silent overwrite.
    #[test]
    fn store_errors_map_onto_the_statuses_the_page_expects() {
        let store = scratch("errors");
        assert_eq!(
            create_knowledge_base(&store, &body(&serde_json::json!({ "base": "team:x/y" }))).status,
            400
        );
        assert_eq!(
            knowledge_notes(&store, &body(&serde_json::json!({ "base": "global/nope" }))).status,
            404
        );
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        assert_eq!(
            create_knowledge_base(&store, &body(&serde_json::json!({ "base": "global/n" }))).status,
            409
        );
        assert_eq!(
            knowledge_note(
                &store,
                &body(&serde_json::json!({ "base": "global/n", "id": "ghost" }))
            )
            .status,
            404
        );
    }

    /// ADI-52: a base another write is using right now is a conflict, not a server fault — the
    /// same 409 `BaseExists` already answers with, and for the same reason: retrying is the
    /// right response, not giving up.
    #[test]
    fn a_busy_base_answers_409_not_500() {
        let resp: Response = (&KnowledgeStoreError::Busy("database is locked".into())).into();
        assert_eq!(resp.status, 409);
    }

    #[test]
    fn a_malformed_body_says_what_it_wanted() {
        let store = scratch("bad");
        for resp in [
            search_knowledge(&store, b"{}"),
            add_knowledge_note(&store, b"{}"),
            knowledge_notes(&store, b"{}"),
            create_knowledge_base(&store, b"not json"),
        ] {
            assert_eq!(resp.status, 400);
            assert!(resp.body.contains("expected JSON body"), "{}", resp.body);
        }
    }

    /// Says when a run has asked it for vectors, and gives them once it is told to.
    #[derive(Debug)]
    struct HeldEmbedder {
        asked: mpsc::Sender<()>,
        told: Mutex<mpsc::Receiver<()>>,
    }

    impl Embedder for HeldEmbedder {
        fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
            self.asked.send(()).expect("the test listens");
            let told = self.told.lock().expect("no run has failed here");
            told.recv().expect("the test lets this run go on");
            HashEmbedder.embed(texts)
        }

        fn dimensions(&self) -> u32 {
            HashEmbedder.dimensions()
        }

        fn model_name(&self) -> &'static str {
            "held"
        }
    }

    /// The second run is asked for while the first is inside its embedder with nothing written yet,
    /// so it would find the same note stale if it did not wait.
    #[test]
    fn a_second_run_over_a_base_waits_and_finds_its_notes_current() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = KnowledgeStore::with_config(adi_config::Config::with_root(dir.path()))
            .with_embedder(Arc::new(HashEmbedder));
        let base: BaseId = "global/turns".parse().expect("base id");
        let request = body(&serde_json::json!({ "base": "global/turns" }));
        must(create_knowledge_base(&store, &request));
        must(add_knowledge_note(
            &store,
            &body(&serde_json::json!({ "base": "global/turns", "title": "A" })),
        ));

        let (asked, runs) = mpsc::channel();
        let (tell, told) = mpsc::channel();
        let told = Mutex::new(told);
        let store = store.with_embedder(Arc::new(HeldEmbedder { asked, told }));
        let reembed = || json(&reembed_knowledge(&store, &request));

        std::thread::scope(|scope| {
            // Owned here, so that a failed assertion drops it and leaves no run waiting to be told.
            let tell = tell;
            let first = scope.spawn(reembed);
            runs.recv_timeout(Duration::from_secs(60))
                .expect("the first run asks for a vector");

            let second = scope.spawn(reembed);
            let turn = reembed_turn(&base);
            // Held by this test, by the first run, and by the second once it has come to wait.
            while Arc::strong_count(&turn) < 3 {
                assert!(
                    runs.try_recv().is_err() && !second.is_finished(),
                    "the second run did not wait for the first"
                );
                std::thread::yield_now();
            }
            let other = "global/other".parse().expect("base id");
            assert!(
                !Arc::ptr_eq(&turn, &reembed_turn(&other)),
                "bases do not wait for each other"
            );

            tell.send(()).expect("the first run is waiting to be told");
            drop(tell);
            let first = first.join().expect("the first run ends");
            assert_eq!(first["embedded"], 1, "{first}");
            let second = second.join().expect("the second run embeds nothing");
            assert_eq!(second["embedded"], 0, "{second}");
            assert_eq!(second["unchanged"], 1, "{second}");
        });
    }

    #[test]
    fn a_base_that_no_run_is_going_over_is_forgotten() {
        let gone = "global/gone".parse().expect("base id");
        let next = "global/next".parse().expect("base id");
        drop(reembed_turn(&gone));
        let _next = reembed_turn(&next);

        let turns = REEMBED_TURNS.lock().unwrap_or_else(PoisonError::into_inner);
        assert!(turns.contains_key(&next));
        assert!(!turns.contains_key(&gone));
    }

    #[test]
    fn deleting_a_base_takes_it_out_of_the_state() {
        let store = scratch("delbase");
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        let v = json(&remove_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/n" })),
        ));
        assert_eq!(v["bases"].as_array().expect("bases").len(), 0);
    }

    #[test]
    fn similarity_endpoints_return_similar_notes_pairs_and_map() {
        let store = scratch("similarity");
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/a" })),
        ));
        must(create_knowledge_base(
            &store,
            &body(&serde_json::json!({ "base": "global/b" })),
        ));
        for (base, title, text) in [
            (
                "global/a",
                "Restart control panel",
                "launchctl kickstart control panel",
            ),
            (
                "global/b",
                "Control panel restart",
                "launchctl kickstart adi control panel",
            ),
            (
                "global/a",
                "Sourdough starter",
                "flour water fermentation dough",
            ),
        ] {
            must(add_knowledge_note(
                &store,
                &body(&serde_json::json!({ "base": base, "title": title, "body": text })),
            ));
        }

        let sim = similar_knowledge_notes(
            &store,
            &body(&serde_json::json!({ "base": "global/a", "id": "restart-control-panel" })),
        );
        assert_eq!(sim.status, 200, "{}", sim.body);
        let sim_v = json(&sim);
        assert_eq!(sim_v["hits"][0]["id"], "control-panel-restart");
        assert_eq!(sim_v["hits"][0]["base"], "global/b");

        let pairs = similar_knowledge_pairs(
            &store,
            &body(&serde_json::json!({ "min_score": 0.3, "limit": 10 })),
        );
        assert_eq!(pairs.status, 200, "{}", pairs.body);
        let pairs_v = json(&pairs);
        assert!(!pairs_v["pairs"].as_array().expect("pairs").is_empty());
        assert_eq!(pairs_v["scanned"], 3);

        let map = knowledge_similarity_map(&store, &body(&serde_json::json!({ "min_score": 0.3 })));
        assert_eq!(map.status, 200, "{}", map.body);
        let map_v = json(&map);
        assert_eq!(map_v["points"].as_array().expect("points").len(), 3);
        assert!(map_v["clusters"].as_u64().expect("clusters") >= 1);
    }
}
