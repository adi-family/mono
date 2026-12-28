//! Store-level tests: the three isolation levels, the re-embedding contract, pluggable
//! providers, and search across bases.
//!
//! They run against the real SQLite provider (the one that ships) with a stand-in embedder, so
//! what is exercised is the storage and the bookkeeping rather than a 300MB model download. The
//! one thing [`HashEmbedder`] cannot stand in for — that *meaning* ranks above spelling — is not
//! this crate's claim to prove; it is the model's, and the indexer already leans on it.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use adi_config::Config;
use adi_embeddings::{
    CONSUMER_KNOWLEDGE, EMBEDDINGS_MODULE, EmbeddingBackendManifest, EmbeddingBackends,
    EmbeddingSettings, Runtime,
};

use crate::backend::memory::MemoryProvider;
use crate::backend::{Backend, BaseContext, ChunkHit, MEMORY, Provider, Providers, Query, SQLITE};
use crate::embed::{EmbedError, Embedder, HashEmbedder};
use crate::note::{content_hash, embed_text};
use crate::{
    BaseId, EmbeddingState, Error, Filter, Hit, Knowledge, KnowledgePatch, KnowledgeStore,
    NewKnowledge, Reader, SEARCH_THREADS, Scope, SkippedBase, VisibleSearch, resolve_agent_bases,
};

/// A store on a scratch directory, with a deterministic embedder and no model to load.
fn store() -> (tempfile::TempDir, KnowledgeStore) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(HashEmbedder));
    (dir, store)
}

fn base(id: &str) -> BaseId {
    id.parse().expect("base id")
}

/// Counts how many texts it was asked to embed, so a test can assert that nothing re-embedded.
#[derive(Debug, Default)]
struct CountingEmbedder {
    texts: AtomicUsize,
}

impl CountingEmbedder {
    fn texts(&self) -> usize {
        self.texts.load(Ordering::Relaxed)
    }
}

impl Embedder for CountingEmbedder {
    fn embed(&self, texts: &[&str]) -> std::result::Result<Vec<Vec<f32>>, EmbedError> {
        self.texts.fetch_add(texts.len(), Ordering::Relaxed);
        HashEmbedder.embed(texts)
    }

    fn dimensions(&self) -> u32 {
        HashEmbedder.dimensions()
    }

    fn model_name(&self) -> &str {
        "counting"
    }
}

/// An embedder that refuses — a machine with no model on disk and no network to fetch one.
#[derive(Debug)]
struct BrokenEmbedder;

impl Embedder for BrokenEmbedder {
    fn embed(&self, _texts: &[&str]) -> std::result::Result<Vec<Vec<f32>>, EmbedError> {
        Err(EmbedError::Unavailable("no model on this machine".into()))
    }

    fn dimensions(&self) -> u32 {
        0
    }

    fn model_name(&self) -> &str {
        "broken"
    }
}

/// Holds everyone who gets here until `expected` of them have, then lets them all through — how a
/// test makes things overlap without a sleep deciding who gets there first.
#[derive(Debug)]
struct Meeting {
    expected: usize,
    here: Mutex<usize>,
    arrived: Condvar,
}

impl Meeting {
    fn of(expected: usize) -> Self {
        Self {
            expected,
            here: Mutex::new(0),
            arrived: Condvar::new(),
        }
    }

    fn attend(&self) {
        let mut here = self.here.lock().expect("meeting lock");
        *here += 1;
        self.arrived.notify_all();
        // Bounded, so one that never gets this far fails the test instead of hanging it.
        let (here, wait) = self
            .arrived
            .wait_timeout_while(here, Duration::from_secs(60), |n| *n < self.expected)
            .expect("meeting lock");
        drop(here);
        assert!(!wait.timed_out(), "the others never got here");
    }
}

/// Holds every `embed` call until as many of them are waiting as the meeting expects.
///
/// That puts so many adds in flight at once, each with its embedding still to come and nothing
/// written yet — the overlap two `knowledge add` processes have while the model runs.
#[derive(Debug)]
struct MeetingEmbedder(Meeting);

impl Embedder for MeetingEmbedder {
    fn embed(&self, texts: &[&str]) -> std::result::Result<Vec<Vec<f32>>, EmbedError> {
        self.0.attend();
        HashEmbedder.embed(texts)
    }

    fn dimensions(&self) -> u32 {
        HashEmbedder.dimensions()
    }

    fn model_name(&self) -> &str {
        "meeting"
    }
}

/// Runs inside every vector search of a watched base, on the thread that makes it.
type OnSearch = dyn Fn(&BaseId) -> crate::Result<()> + Send + Sync;

/// What a [`WatchedProvider`] does while one of its bases is searched, and what it has counted.
struct Watch {
    on_search: Box<OnSearch>,
    opened: AtomicUsize,
    open: AtomicUsize,
    most_open: AtomicUsize,
}

impl std::fmt::Debug for Watch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Watch")
    }
}

/// The memory provider, under its own name, with a [`Watch`] on every base it opens.
#[derive(Debug)]
struct WatchedProvider {
    inner: MemoryProvider,
    watch: Arc<Watch>,
}

impl Provider for WatchedProvider {
    fn name(&self) -> &str {
        MEMORY
    }

    fn description(&self) -> &'static str {
        "A memory base that is watched."
    }

    fn open(&self, ctx: &BaseContext) -> crate::Result<Arc<dyn Backend>> {
        let inner = self.inner.open(ctx)?;
        self.watch.opened.fetch_add(1, Ordering::Relaxed);
        let open = self.watch.open.fetch_add(1, Ordering::Relaxed) + 1;
        self.watch.most_open.fetch_max(open, Ordering::Relaxed);
        Ok(Arc::new(WatchedBackend {
            id: ctx.id.clone(),
            inner,
            watch: self.watch.clone(),
        }))
    }
}

#[derive(Debug)]
struct WatchedBackend {
    id: BaseId,
    inner: Arc<dyn Backend>,
    watch: Arc<Watch>,
}

impl Drop for WatchedBackend {
    fn drop(&mut self) {
        self.watch.open.fetch_sub(1, Ordering::Relaxed);
    }
}

impl Backend for WatchedBackend {
    fn provider(&self) -> &str {
        self.inner.provider()
    }

    fn put(&self, note: &Knowledge) -> crate::Result<()> {
        self.inner.put(note)
    }

    fn get(&self, id: &str) -> crate::Result<Option<Knowledge>> {
        self.inner.get(id)
    }

    fn list(&self, query: &Query) -> crate::Result<Vec<Knowledge>> {
        self.inner.list(query)
    }

    fn delete(&self, id: &str) -> crate::Result<bool> {
        self.inner.delete(id)
    }

    fn count(&self) -> crate::Result<usize> {
        self.inner.count()
    }

    fn set_vectors(
        &self,
        id: &str,
        state: &EmbeddingState,
        vectors: &[Vec<f32>],
    ) -> crate::Result<()> {
        self.inner.set_vectors(id, state, vectors)
    }

    fn get_vectors(&self, id: &str) -> crate::Result<Option<(String, Vec<Vec<f32>>)>> {
        self.inner.get_vectors(id)
    }

    fn all_vectors(&self, model: &str) -> crate::Result<Vec<(String, Vec<Vec<f32>>)>> {
        self.inner.all_vectors(model)
    }

    fn search_vectors(
        &self,
        query: &[f32],
        model: &str,
        limit: usize,
    ) -> crate::Result<Vec<ChunkHit>> {
        (self.watch.on_search)(&self.id)?;
        self.inner.search_vectors(query, model, limit)
    }

    fn search_text(&self, query: &str, limit: usize) -> crate::Result<Vec<ChunkHit>> {
        self.inner.search_text(query, limit)
    }

    fn clear(&self) -> crate::Result<()> {
        self.inner.clear()
    }
}

/// A store holding `bases` watched ones, `global/base-00` and up, each with the one note
/// `deploy-the-panel` in it.
fn watched_store(
    bases: usize,
    on_search: impl Fn(&BaseId) -> crate::Result<()> + Send + Sync + 'static,
) -> (tempfile::TempDir, KnowledgeStore, Arc<Watch>, Vec<BaseId>) {
    let watch = Arc::new(Watch {
        on_search: Box::new(on_search),
        opened: AtomicUsize::new(0),
        open: AtomicUsize::new(0),
        most_open: AtomicUsize::new(0),
    });
    let mut providers = Providers::builtin();
    providers.register(Arc::new(WatchedProvider {
        inner: MemoryProvider::default(),
        watch: watch.clone(),
    }));
    let (dir, store) = store();
    let store = store.with_providers(Arc::new(providers));
    let ids: Vec<BaseId> = (0..bases)
        .map(|n| base(&format!("global/base-{n:02}")))
        .collect();
    for id in &ids {
        store
            .create_base(id, Some(MEMORY), None, BTreeMap::new())
            .expect("create");
        store
            .add(id, NewKnowledge::new("Deploy the panel", ""))
            .expect("add");
    }
    (dir, store, watch, ids)
}

// ------------------------------------------------------------------- bases

#[test]
fn a_base_has_to_exist_before_anything_can_be_put_in_it() {
    let (_dir, store) = store();
    let id = base("global/runbooks");
    let err = store.add(&id, NewKnowledge::new("T", "B")).unwrap_err();
    assert!(matches!(err, Error::NoSuchBase(_)), "{err:?}");

    store.ensure_base(&id).expect("ensure");
    assert!(store.add(&id, NewKnowledge::new("T", "B")).is_ok());
}

#[test]
fn renaming_a_project_moves_its_bases_and_the_notes_in_them() {
    let (_dir, store) = store();
    let old = base("project:old/runbook");
    store.ensure_base(&old).expect("ensure");
    store
        .add(&old, NewKnowledge::new("Front door", "Rebuild adi-hive"))
        .expect("add");
    let elsewhere = base("project:other/runbook");
    store.ensure_base(&elsewhere).expect("ensure other");
    let global = base("global/notes");
    store.ensure_base(&global).expect("ensure global");

    assert_eq!(store.rename_project("old", "new").expect("rename"), 1);

    let moved = base("project:new/runbook");
    assert!(store.get_base(&moved).expect("get").is_some());
    assert!(store.get_base(&old).expect("get old").is_none());
    let notes = store.list(&moved, &Filter::default()).expect("list");
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].title, "Front door");

    // Bases belonging to another project, or to nobody, stayed where they were.
    assert!(store.get_base(&elsewhere).expect("get").is_some());
    assert!(store.get_base(&global).expect("get").is_some());

    // Nothing to move a second time; a project with no bases is a no-op, not a failure.
    assert_eq!(store.rename_project("old", "new").expect("again"), 0);
    assert_eq!(store.rename_project("ghost", "spirit").expect("none"), 0);
}

#[test]
fn renaming_a_project_onto_an_occupied_base_moves_nothing() {
    let (_dir, store) = store();
    store
        .ensure_base(&base("project:old/runbook"))
        .expect("old");
    store
        .ensure_base(&base("project:old/scratch"))
        .expect("old scratch");
    store
        .ensure_base(&base("project:new/runbook"))
        .expect("new");

    let err = store.rename_project("old", "new").unwrap_err();
    assert!(matches!(err, Error::BaseExists(_)), "{err:?}");
    // The refusal is checked before the first move, so the whole of `old` is still there.
    assert!(
        store
            .get_base(&base("project:old/runbook"))
            .expect("get")
            .is_some()
    );
    assert!(
        store
            .get_base(&base("project:old/scratch"))
            .expect("get")
            .is_some()
    );
}

#[test]
fn creating_a_base_twice_is_refused_but_ensuring_it_twice_is_not() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store
        .create_base(&id, None, Some("shared"), BTreeMap::new())
        .expect("create");
    assert!(matches!(
        store
            .create_base(&id, None, None, BTreeMap::new())
            .unwrap_err(),
        Error::BaseExists(_)
    ));
    assert_eq!(
        store.ensure_base(&id).expect("ensure").manifest.description,
        Some("shared".into()),
        "ensure must not overwrite the base that is there"
    );
}

#[test]
fn a_base_naming_a_provider_nobody_registered_is_never_written() {
    let (_dir, store) = store();
    let id = base("global/hosted");
    let err = store
        .create_base(&id, Some("pinecone"), None, BTreeMap::new())
        .unwrap_err();
    assert!(matches!(err, Error::NoSuchProvider(_)), "{err:?}");
    assert!(
        store.get_base(&id).expect("get").is_none(),
        "a base that cannot be opened must not be left in the listing"
    );
}

#[test]
fn bases_list_across_all_three_levels_and_survive_a_reopen() {
    let (dir, store) = store();
    for id in [
        "global/notes",
        "project:acme/runbook",
        "agent:solver/memory",
    ] {
        store.ensure_base(&base(id)).expect("ensure");
    }
    let listed: Vec<String> = store
        .list_bases(None)
        .expect("list")
        .iter()
        .map(|b| b.id.to_string())
        .collect();
    assert_eq!(
        listed,
        vec![
            "global/notes",
            "project:acme/runbook",
            "agent:solver/memory"
        ],
        "sorted by scope then name"
    );

    // Narrowing to one scope.
    let acme = store
        .list_bases(Some(&Scope::project("acme").unwrap()))
        .expect("list");
    assert_eq!(acme.len(), 1);
    assert_eq!(acme[0].level(), "project");

    // A fresh store over the same directory finds them all again.
    let reopened = KnowledgeStore::with_config(Config::with_root(dir.path()));
    assert_eq!(reopened.list_bases(None).expect("list").len(), 3);
}

#[test]
fn deleting_a_base_takes_its_notes_with_it() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store.add(&id, NewKnowledge::new("A", "body")).expect("add");

    assert!(store.delete_base(&id).expect("delete"));
    assert!(!store.delete_base(&id).expect("second delete"));
    assert!(store.get_base(&id).expect("get").is_none());
    assert!(!store.base_dir(&id).exists());

    // Recreating it gives an empty base, not the old contents.
    store.ensure_base(&id).expect("re-ensure");
    assert!(
        store
            .list(&id, &Filter::default())
            .expect("list")
            .is_empty()
    );
}

// ------------------------------------------------------------------- notes

#[test]
fn a_note_of_any_length_round_trips_and_is_embedded_on_the_way_in() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");

    let long = "This paragraph is here to make the note long. ".repeat(200);
    let saved = store
        .add(
            &id,
            NewKnowledge::new("Restarting the panel", long.as_str()).tagged(["Ops", "adi", "ops"]),
        )
        .expect("add");

    assert!(saved.embedded, "{:?}", saved.embed_error);
    assert_eq!(saved.knowledge.id, "restarting-the-panel");
    assert_eq!(saved.knowledge.tags, vec!["adi", "ops"], "normalized");
    assert_eq!(saved.knowledge.base.as_ref(), Some(&id));
    assert!(
        saved.knowledge.embedding.chunks > 1,
        "a long note must be chunked, not truncated: {:?}",
        saved.knowledge.embedding
    );

    let read = store
        .get(&id, "restarting-the-panel")
        .expect("get")
        .expect("present");
    assert_eq!(read.body, long.trim_end());
    assert!(!read.is_stale("hash-bow-256"));
}

#[test]
fn two_notes_with_the_same_title_are_two_notes() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");

    let first = store
        .add(&id, NewKnowledge::new("Deploy", "one"))
        .expect("add");
    let second = store
        .add(&id, NewKnowledge::new("Deploy", "two"))
        .expect("add");
    assert_eq!(first.knowledge.id, "deploy");
    assert_eq!(second.knowledge.id, "deploy-2");
    assert_eq!(store.list(&id, &Filter::default()).expect("list").len(), 2);
}

/// The same promise when the two adds overlap. Every `knowledge add` is its own process, so each
/// writer here opens the one base through a store handle of its own.
#[test]
fn two_writers_adding_the_same_title_at_once_both_keep_their_note() {
    for provider in [SQLITE, MEMORY] {
        let dir = tempfile::tempdir().expect("tempdir");
        // One registry between the handles: the memory provider's bases live in the provider.
        let providers = Arc::new(Providers::builtin());
        let embedder = Arc::new(MeetingEmbedder(Meeting::of(2)));
        let handle = || {
            KnowledgeStore::with_config(Config::with_root(dir.path()))
                .with_providers(providers.clone())
                .with_embedder(embedder.clone())
        };
        let id = base("global/notes");
        handle()
            .create_base(&id, Some(provider), None, BTreeMap::new())
            .expect("create");

        let (one, two) = std::thread::scope(|scope| {
            let add = |body: &'static str| {
                let (store, id) = (handle(), &id);
                scope.spawn(move || store.add(id, NewKnowledge::new("Deploy", body)))
            };
            let (one, two) = (add("one"), add("two"));
            (
                one.join().expect("first writer"),
                two.join().expect("second writer"),
            )
        });
        let (one, two) = (one.expect("first add"), two.expect("second add"));

        let mut ids = [one.knowledge.id.as_str(), two.knowledge.id.as_str()];
        ids.sort_unstable();
        assert_eq!(
            ids,
            ["deploy", "deploy-2"],
            "{provider}: each writer must be told an id of its own"
        );

        let store = handle();
        for saved in [&one, &two] {
            let read = store
                .get(&id, &saved.knowledge.id)
                .expect("get")
                .expect("present");
            assert_eq!(
                read.body, saved.knowledge.body,
                "{provider}: {} holds the other writer's note",
                saved.knowledge.id
            );
        }
        assert_eq!(
            store.search(&[id], "deploy", 5).expect("search").len(),
            2,
            "{provider}: each note is searchable under its own id"
        );
    }
}

/// The escape hatch an importer needs: a stated id means "this note", run after run.
#[test]
fn an_explicit_id_replaces_rather_than_multiplying() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");

    let first = store
        .add(
            &id,
            NewKnowledge {
                id: Some("upstream-42".into()),
                ..NewKnowledge::new("Title", "first import")
            },
        )
        .expect("add");
    let second = store
        .add(
            &id,
            NewKnowledge {
                id: Some("upstream-42".into()),
                ..NewKnowledge::new("Title", "second import")
            },
        )
        .expect("re-add");

    assert_eq!(store.list(&id, &Filter::default()).expect("list").len(), 1);
    assert_eq!(second.knowledge.body, "second import");
    assert_eq!(
        second.knowledge.created_at, first.knowledge.created_at,
        "a re-import keeps the note's birthday"
    );
}

/// The birthday again, on a note old enough for it to show: two adds a moment apart share a
/// second, where keeping `created_at` and stamping a new one read the same.
#[test]
fn an_explicit_id_landing_on_an_older_note_keeps_that_notes_birthday() {
    for provider in [SQLITE, MEMORY] {
        let (_dir, store) = store();
        let id = base("global/notes");
        let stored = store
            .create_base(&id, Some(provider), None, BTreeMap::new())
            .expect("create");
        store
            .open_backend(&stored)
            .expect("backend")
            .put(&Knowledge {
                id: "upstream-42".into(),
                base: None,
                title: "Title".into(),
                body: "first import".into(),
                tags: Vec::new(),
                source: None,
                content_hash: content_hash(&embed_text("Title", &[], "first import")),
                embedding: EmbeddingState::default(),
                created_at: 100,
                updated_at: 100,
            })
            .expect("put");

        let saved = store
            .add(
                &id,
                NewKnowledge {
                    id: Some("upstream-42".into()),
                    ..NewKnowledge::new("Title", "second import")
                },
            )
            .expect("re-add");
        assert_eq!(saved.knowledge.created_at, 100, "{provider}");

        let notes = store.list(&id, &Filter::default()).expect("list");
        assert_eq!(notes.len(), 1, "{provider}: a stated id took a suffix");
        assert_eq!(
            (notes[0].body.as_str(), notes[0].created_at),
            ("second import", 100),
            "{provider}"
        );
    }
}

#[test]
fn a_note_with_nothing_in_it_is_refused() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    assert!(matches!(
        store
            .add(&id, NewKnowledge::new("   ", "  \n "))
            .unwrap_err(),
        Error::Empty
    ));
}

#[test]
fn a_note_with_only_a_body_still_gets_an_id() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    let saved = store
        .add(
            &id,
            NewKnowledge::new("", "the front door hot-reloads its routes"),
        )
        .expect("add");
    assert_eq!(saved.knowledge.id, "the-front-door-hot-reloads-its-routes");
}

#[test]
fn listing_filters_by_tag_and_respects_its_limit() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store
        .add(&id, NewKnowledge::new("A", "x").tagged(["ops"]))
        .expect("add");
    store
        .add(&id, NewKnowledge::new("B", "x").tagged(["net"]))
        .expect("add");
    store
        .add(&id, NewKnowledge::new("C", "x").tagged(["ops", "net"]))
        .expect("add");

    assert_eq!(
        store
            .list(&id, &Filter::tagged(["OPS"]))
            .expect("list")
            .len(),
        2
    );
    assert_eq!(
        store
            .list(&id, &Filter::tagged(["ops", "net"]))
            .expect("list")
            .len(),
        1
    );
    assert_eq!(store.list(&id, &Filter::limit(2)).expect("list").len(), 2);
}

#[test]
fn removing_a_note_takes_it_out_of_search_too() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store
        .add(&id, NewKnowledge::new("Findable", "unique-token"))
        .expect("add");
    assert_eq!(
        store
            .search(&[id.clone()], "unique-token", 5)
            .expect("search")
            .len(),
        1
    );

    assert!(store.remove(&id, "findable").expect("remove"));
    assert!(!store.remove(&id, "findable").expect("second remove"));
    assert!(
        store
            .search(&[id.clone()], "unique-token", 5)
            .expect("search")
            .is_empty()
    );
    assert!(
        store
            .search_text(&[id], "unique-token", 5)
            .expect("search")
            .is_empty()
    );
}

// -------------------------------------------------------- the re-embedding contract

/// The promise the whole design turns on.
#[test]
fn editing_a_note_re_embeds_it() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store
        .add(&id, NewKnowledge::new("Note", "alpha alpha alpha"))
        .expect("add");

    // Before the edit, the old text is what matches.
    let before = store.search(&[id.clone()], "alpha", 5).expect("search");
    assert_eq!(before.len(), 1);

    let saved = store
        .update(
            &id,
            "note",
            KnowledgePatch {
                body: Some("omega omega omega".into()),
                ..KnowledgePatch::default()
            },
        )
        .expect("update");
    assert!(saved.embedded, "{:?}", saved.embed_error);
    assert!(!saved.knowledge.is_stale("hash-bow-256"));

    // The vectors describe the new text, and no longer the old.
    let omega = store.search(&[id.clone()], "omega", 5).expect("search");
    assert_eq!(omega.len(), 1);
    let alpha = store.search(&[id], "alpha", 5).expect("search");
    assert!(
        alpha.is_empty(),
        "the note is still findable by text it no longer contains"
    );
}

/// The other half: an edit that does not touch the embedded text must not pay to embed again.
#[test]
fn an_edit_that_changes_no_text_does_not_re_embed() {
    let (dir, _) = store();
    let counter = Arc::new(CountingEmbedder::default());
    let store =
        KnowledgeStore::with_config(Config::with_root(dir.path())).with_embedder(counter.clone());
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store
        .add(&id, NewKnowledge::new("Note", "body"))
        .expect("add");
    let after_add = counter.texts();
    assert!(after_add > 0);

    let saved = store
        .update(
            &id,
            "note",
            KnowledgePatch {
                source: Some(Some("docs/deploy.md".into())),
                ..KnowledgePatch::default()
            },
        )
        .expect("update");
    assert_eq!(saved.knowledge.source.as_deref(), Some("docs/deploy.md"));
    assert!(
        saved.embedded,
        "the vectors were still accurate and must be kept"
    );
    assert_eq!(counter.texts(), after_add, "re-embedded for no reason");
}

#[test]
fn an_edit_that_changes_nothing_at_all_does_not_even_touch_the_timestamp() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    let first = store
        .add(&id, NewKnowledge::new("Note", "body"))
        .expect("add");

    let again = store
        .update(&id, "note", KnowledgePatch::default())
        .expect("update");
    assert_eq!(again.knowledge.updated_at, first.knowledge.updated_at);
}

/// A note written while the model was unavailable is kept, marked honestly, and swept up later.
#[test]
fn a_note_that_could_not_be_embedded_is_still_stored_and_says_so() {
    let (dir, _) = store();
    let broken = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(BrokenEmbedder));
    let id = base("global/notes");
    broken.ensure_base(&id).expect("ensure");

    let saved = broken
        .add(&id, NewKnowledge::new("Note", "body"))
        .expect("add");
    assert!(!saved.embedded);
    assert!(
        saved
            .embed_error
            .as_deref()
            .is_some_and(|e| e.contains("no model")),
        "the reason must travel with the result: {:?}",
        saved.embed_error
    );
    // It is there, and full-text finds it even though meaning cannot.
    assert_eq!(broken.list(&id, &Filter::default()).expect("list").len(), 1);
    assert_eq!(
        broken
            .search_text(&[id.clone()], "body", 5)
            .expect("search")
            .len(),
        1
    );

    // The same store with a working embedder sweeps it up.
    let fixed = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(HashEmbedder));
    let report = fixed.reembed(&id, false).expect("reembed");
    assert_eq!(
        (report.scanned, report.embedded, report.unchanged),
        (1, 1, 0)
    );
    assert!(report.failed.is_empty());
    assert_eq!(fixed.search(&[id], "body", 5).expect("search").len(), 1);
}

/// ADI-50: retrying `edit` with identical text on an unembedded note heals its missing embedding
/// rather than silently returning `embedded: false, embed_error: None`.
#[test]
fn retrying_edit_on_unembedded_note_heals_embedding() {
    let (dir, _) = store();
    let broken = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(BrokenEmbedder));
    let id = base("global/notes");
    broken.ensure_base(&id).expect("ensure");

    let initial = broken
        .add(&id, NewKnowledge::new("Handoff", "shared contract"))
        .expect("add");
    assert!(!initial.embedded);

    // Retry the exact same edit once the embedder is back: must embed instead of short-circuiting.
    let working = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(HashEmbedder));
    let retried = working
        .update(
            &id,
            "handoff",
            KnowledgePatch {
                body: Some("shared contract".into()),
                ..KnowledgePatch::default()
            },
        )
        .expect("retry update");
    assert!(retried.embedded, "retry should heal missing embedding");
    assert!(retried.embed_error.is_none());
    assert_eq!(
        working
            .search(&[id], "shared contract", 5)
            .expect("search")
            .len(),
        1
    );
}

/// ADI-50: embedding runs BEFORE mutating storage, so an abrupt interruption during embedding
/// leaves the prior note text and vectors intact.
#[test]
fn edit_embeds_before_touching_storage_so_interruption_leaves_prior_note_intact() {
    #[derive(Debug)]
    struct PanickingEmbedder;
    impl Embedder for PanickingEmbedder {
        fn embed(&self, _texts: &[&str]) -> std::result::Result<Vec<Vec<f32>>, EmbedError> {
            panic!("simulated timeout/kill during embedding");
        }
        fn dimensions(&self) -> u32 {
            8
        }
        fn model_name(&self) -> &str {
            "panic-model"
        }
    }

    let (dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store
        .add(&id, NewKnowledge::new("Contract", "alpha alpha"))
        .expect("add");

    let interrupted = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(PanickingEmbedder));
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = interrupted.update(
            &id,
            "contract",
            KnowledgePatch {
                body: Some("beta beta".into()),
                ..KnowledgePatch::default()
            },
        );
    }));
    assert!(res.is_err(), "embedder panic should abort before write");

    // Prior text AND prior vectors must both still be intact and searchable.
    let note = store.get(&id, "contract").expect("get").expect("present");
    assert_eq!(note.body, "alpha alpha");
    assert!(note.is_embedded());
    assert_eq!(store.search(&[id], "alpha", 5).expect("search").len(), 1);
}

/// Panics on any text containing `poison`, so a test can make exactly one note's embedding blow
/// up while the rest embed normally — unlike [`BrokenEmbedder`], which fails every note the same
/// clean way.
#[derive(Debug)]
struct SelectivelyPanickingEmbedder {
    poison: &'static str,
}

impl Embedder for SelectivelyPanickingEmbedder {
    fn embed(&self, texts: &[&str]) -> std::result::Result<Vec<Vec<f32>>, EmbedError> {
        assert!(
            !texts.iter().any(|t| t.contains(self.poison)),
            "simulated panic: a corrupt model would never return cleanly here"
        );
        HashEmbedder.embed(texts)
    }

    fn dimensions(&self) -> u32 {
        HashEmbedder.dimensions()
    }

    fn model_name(&self) -> &str {
        "selectively-panicking"
    }
}

/// `adi-mono knowledge reembed` used to exit 1 with completely empty output whenever embedding a
/// note panicked three crates down — a corrupt model download, say (ADI-52). A panic must cost
/// the one note it happened on, exactly like an ordinary [`EmbedError`], and the rest of the base
/// must still get embedded.
#[test]
fn reembed_turns_a_panicking_note_into_a_reported_failure_instead_of_crashing() {
    let (dir, _) = store();
    let id = base("global/notes");
    let seed = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(HashEmbedder));
    seed.ensure_base(&id).expect("ensure");
    seed.add(&id, NewKnowledge::new("Fine", "alpha alpha"))
        .expect("add fine");
    seed.add(&id, NewKnowledge::new("Trouble", "boom boom"))
        .expect("add trouble");

    // A different model name than `HashEmbedder`'s, so both notes are stale and `reembed` tries
    // both without needing `--force`.
    let poisoned = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(SelectivelyPanickingEmbedder { poison: "boom" }));
    let report = poisoned
        .reembed(&id, false)
        .expect("reembed itself must not propagate a panic");

    assert_eq!(report.scanned, 2);
    assert_eq!(report.embedded, 1, "the clean note still embeds");
    assert_eq!(report.failed.len(), 1, "only the poisoned note fails");
    assert_eq!(report.failed[0].id, "trouble");
    assert!(
        report.failed[0].error.contains("panicked"),
        "{:?}",
        report.failed[0]
    );
}

#[test]
fn re_embedding_an_up_to_date_base_embeds_nothing() {
    let (dir, _) = store();
    let counter = Arc::new(CountingEmbedder::default());
    let store =
        KnowledgeStore::with_config(Config::with_root(dir.path())).with_embedder(counter.clone());
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store.add(&id, NewKnowledge::new("A", "one")).expect("add");
    store.add(&id, NewKnowledge::new("B", "two")).expect("add");
    let after_adds = counter.texts();

    let report = store.reembed(&id, false).expect("reembed");
    assert_eq!(
        (report.scanned, report.embedded, report.unchanged),
        (2, 0, 2)
    );
    assert_eq!(counter.texts(), after_adds);

    // `--force` is the override, and it does the work.
    let forced = store.reembed(&id, true).expect("forced");
    assert_eq!(forced.embedded, 2);
    assert!(counter.texts() > after_adds);
}

/// Swapping the model invalidates every vector at once — that is what the model name is for.
#[test]
fn changing_the_model_makes_the_whole_base_stale() {
    let (dir, _) = store();
    let first = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(HashEmbedder));
    let id = base("global/notes");
    first.ensure_base(&id).expect("ensure");
    first.add(&id, NewKnowledge::new("A", "one")).expect("add");
    assert_eq!(first.base_status(&id).expect("status").stale, 0);

    let swapped = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(CountingEmbedder::default()));
    let status = swapped.base_status(&id).expect("status");
    assert_eq!((status.notes, status.embedded, status.stale), (1, 0, 1));
    assert_eq!(
        swapped
            .list(
                &id,
                &Filter {
                    stale_only: true,
                    ..Filter::default()
                }
            )
            .expect("list")
            .len(),
        1
    );

    assert_eq!(swapped.reembed(&id, false).expect("reembed").embedded, 1);
    assert_eq!(swapped.base_status(&id).expect("status").stale, 0);
}

// -------------------------------------------------------- the embedding settings

/// Assign the backend `id` to `knowledge` in the settings on disk. That is all another process
/// does for `adi-mono embeddings settings --assign`; a store that is open hears nothing of it.
fn assign(config: &Config, id: &str) {
    let mut settings = EmbeddingSettings::open(config).expect("settings");
    settings
        .assignments
        .insert(CONSUMER_KNOWLEDGE.into(), id.into());
    settings
        .save(&config.module(EMBEDDINGS_MODULE))
        .expect("assign");
}

/// The panel keeps one store for days. If it went on with the model it had, it would rank nothing
/// that was embedded with the new one, and answer every search with an empty list.
#[test]
fn an_open_store_follows_the_embedding_settings() {
    let dir = tempfile::tempdir().expect("tempdir");
    let config = Config::with_root(dir.path());
    let backends = EmbeddingBackends::with_config(config.clone());
    let save = |id: &str, model: &str| {
        // An ollama backend is built without a request; only embedding with it makes one.
        let manifest = EmbeddingBackendManifest {
            runtime: Runtime::Ollama,
            model: model.into(),
            dimensions: 8,
            ..EmbeddingBackendManifest::default()
        };
        backends.save(id, manifest).expect("save");
    };
    save("one", "model-one");
    save("two", "model-two");
    assign(&config, "one");

    let store = KnowledgeStore::with_config(config.clone());
    let in_use = || {
        let embedder = store.embedder.get().expect("embedder");
        embedder.model_name().to_string()
    };
    assert_eq!(in_use(), "model-one");
    assert_eq!(store.model_name_if_loaded().as_deref(), Some("model-one"));

    assign(&config, "two");
    assert_eq!(store.model_name_if_loaded(), None, "labelled with the old");
    assert_eq!(in_use(), "model-two");
    assert_eq!(store.model_name_if_loaded().as_deref(), Some("model-two"));

    save("two", "model-three");
    assert_eq!(in_use(), "model-three", "the backend itself was edited");
}

/// The same for a store that had no embedder to begin with, up to the search that needs one.
#[test]
fn an_open_store_that_could_not_embed_does_once_the_settings_are_mended() {
    let dir = tempfile::tempdir().expect("tempdir");
    let config = Config::with_root(dir.path());
    assign(&config, "hash");
    let panel = KnowledgeStore::with_config(config.clone());
    let id = base("global/notes");
    panel.ensure_base(&id).expect("ensure");
    let saved = panel
        .add(&id, NewKnowledge::new("Deploy the panel", ""))
        .expect("add");
    assert!(!saved.embedded, "there is no backend named hash yet");

    let manifest = EmbeddingBackendManifest {
        runtime: Runtime::Hash,
        model: HashEmbedder.model_name().into(),
        dimensions: HashEmbedder.dimensions(),
        ..EmbeddingBackendManifest::default()
    };
    EmbeddingBackends::with_config(config.clone())
        .save("hash", manifest)
        .expect("save");
    // `adi-mono knowledge reembed`, which has a store of its own.
    let report = KnowledgeStore::with_config(config)
        .reembed(&id, false)
        .expect("reembed");
    assert_eq!(report.embedded, 1);

    let hits = panel
        .search(&[id], "deploy the panel", 5)
        .expect("the panel searches with the backend there is now");
    assert_eq!(hits.len(), 1);
}

// ------------------------------------------------------------------ search

#[test]
fn search_ranks_the_closer_note_first_and_honours_its_limit() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    store
        .add(&id, NewKnowledge::new("Restart the control panel", ""))
        .expect("add");
    store
        .add(&id, NewKnowledge::new("Sourdough hydration", ""))
        .expect("add");

    let hits = store
        .search(&[id.clone()], "restart the panel", 5)
        .expect("search");
    assert_eq!(hits[0].knowledge.id, "restart-the-control-panel");
    assert!(hits[0].score > 0.0);
    assert_eq!(
        store
            .search(&[id], "restart the panel", 1)
            .expect("search")
            .len(),
        1
    );
}

#[test]
fn one_search_spans_several_bases_and_says_which_one_each_hit_came_from() {
    let (_dir, store) = store();
    let shared = base("global/notes");
    let mine = base("agent:solver/memory");
    for id in [&shared, &mine] {
        store.ensure_base(id).expect("ensure");
    }
    store
        .add(&shared, NewKnowledge::new("Deploying the panel", ""))
        .expect("add");
    store
        .add(&mine, NewKnowledge::new("Deploying the panel my way", ""))
        .expect("add");

    let hits = store
        .search(&[shared.clone(), mine.clone()], "deploying the panel", 10)
        .expect("search");
    assert_eq!(hits.len(), 2);
    let bases: Vec<&BaseId> = hits
        .iter()
        .filter_map(|h| h.knowledge.base.as_ref())
        .collect();
    assert!(bases.contains(&&shared) && bases.contains(&&mine));

    // Naming the same base twice does not double the results.
    let twice = store
        .search(&[shared.clone(), shared], "deploying the panel", 10)
        .expect("search");
    assert_eq!(twice.len(), 1);
}

/// Every base is a file of its own, and waiting for the disk to hand them over is most of what a
/// search does once its query is embedded. Those waits have to overlap.
#[test]
fn a_search_reads_several_bases_at_once() {
    let meeting = Meeting::of(2);
    let (_dir, store, _, ids) = watched_store(2, move |_| {
        meeting.attend();
        Ok(())
    });
    let hits = store.search(&ids, "deploy the panel", 5).expect("search");
    assert_eq!(hits.len(), 2);
}

/// An open base costs up to three file descriptors, and a machine can have more bases than a
/// process may have files open.
#[test]
fn a_search_over_many_bases_has_only_a_few_of_them_open_at_once() {
    let meeting = Meeting::of(SEARCH_THREADS);
    let (_dir, store, watch, ids) = watched_store(SEARCH_THREADS * 3, move |_| {
        meeting.attend();
        Ok(())
    });
    let hits = store.search(&ids, "deploy the panel", 100).expect("search");
    assert_eq!(hits.len(), ids.len());
    assert_eq!(watch.most_open.load(Ordering::Relaxed), SEARCH_THREADS);
}

#[test]
fn a_search_over_one_base_stays_on_the_thread_that_asked() {
    let caller = std::thread::current().id();
    let (_dir, store, _, ids) = watched_store(1, move |_| {
        assert_eq!(std::thread::current().id(), caller);
        Ok(())
    });
    let hits = store.search(&ids, "deploy the panel", 5).expect("search");
    assert_eq!(hits.len(), 1);
}

/// Reading the bases side by side must not show in the answer: not in what is found, and not in
/// the order of it, down to the ties that only the order of the bases settles.
#[test]
fn a_search_over_several_bases_is_one_search_per_base_merged() {
    let (_dir, store) = store();
    let mut ids = ["global/a", "global/b", "global/c"].map(base);
    for (id, other) in ids.iter().zip([
        "Deploy the front door",
        "Panel colours",
        "Restart the panel",
    ]) {
        store.ensure_base(id).expect("ensure");
        // The same note in all three, so that it scores the same in all three.
        for title in ["Deploy the panel", other] {
            store.add(id, NewKnowledge::new(title, "")).expect("add");
        }
    }

    for _ in 0..2 {
        for text in [false, true] {
            let search = |bases: &[BaseId], limit: usize| {
                if text {
                    store.search_text(bases, "deploy the panel", limit)
                } else {
                    store.search(bases, "deploy the panel", limit)
                }
                .expect("search")
            };
            let mut merged: Vec<Hit> = ids
                .iter()
                .flat_map(|id| search(std::slice::from_ref(id), 5))
                .collect();
            assert_eq!(merged.len(), 6, "text: {text}");
            merged.sort_by(|a, b| {
                b.score
                    .total_cmp(&a.score)
                    .then_with(|| a.knowledge.id.cmp(&b.knowledge.id))
            });
            assert_eq!(search(&ids, 10), merged, "text: {text}, bases: {ids:?}");
            merged.truncate(2);
            assert_eq!(search(&ids, 2), merged, "text: {text}, bases: {ids:?}");
        }
        ids.reverse();
    }
}

#[test]
fn a_base_that_may_not_be_searched_is_refused_before_any_is_opened() {
    let (_dir, store, watch, mut ids) = watched_store(2, |_| Ok(()));
    let acme = base("project:acme/runbook");
    store.ensure_base(&acme).expect("ensure");
    let outsider = store.clone().as_agent("solver", Some("other"));
    let opened = watch.opened.load(Ordering::Relaxed);

    ids.push(base("global/nowhere"));
    let err = store.search(&ids, "deploy", 5).unwrap_err();
    assert!(matches!(err, Error::NoSuchBase(_)), "{err:?}");

    ids[2] = acme;
    let err = outsider.search(&ids, "deploy", 5).unwrap_err();
    assert!(matches!(err, Error::Denied { .. }), "{err:?}");

    assert_eq!(
        watch.opened.load(Ordering::Relaxed),
        opened,
        "a search that was refused had already opened a base"
    );
}

/// A store whose last base is deleted once a search is reading all the others.
fn store_about_to_lose_a_base() -> (tempfile::TempDir, KnowledgeStore, Vec<BaseId>) {
    let meeting = Meeting::of(SEARCH_THREADS);
    let last_dir = Arc::new(OnceLock::new());
    let deleting = last_dir.clone();
    let (dir, store, _, ids) = watched_store(SEARCH_THREADS + 1, move |_| {
        // Every thread is in here with one of the other bases, so none has come to the last yet.
        meeting.attend();
        let last_dir: &std::path::PathBuf = deleting.get().expect("set before the search");
        // They all delete it, and all but one find that there is nothing left to delete.
        let _ = std::fs::remove_dir_all(last_dir);
        Ok(())
    });
    last_dir
        .set(store.base_dir(&ids[SEARCH_THREADS]))
        .expect("set once");
    (dir, store, ids)
}

/// Opening a base creates whatever is missing of it, so what was true of a base before the others
/// were read is not enough to open it by.
#[test]
fn a_base_deleted_while_others_are_read_is_missing_when_its_turn_comes() {
    let (_dir, store, ids) = store_about_to_lose_a_base();
    let err = store.search(&ids, "deploy", 5).unwrap_err();
    assert!(
        matches!(&err, Error::NoSuchBase(id) if *id == ids[SEARCH_THREADS].to_string()),
        "{err:?}"
    );
}

/// Which base fails first is chance once they are read side by side. Which failure is reported is
/// not.
#[test]
fn a_search_reports_the_failure_of_the_first_base_that_has_one() {
    // The meeting gives every thread one of the first bases, so that no thread has them in a row.
    let meeting = Meeting::of(SEARCH_THREADS);
    let (_dir, store, _, ids) = watched_store(SEARCH_THREADS * 2, move |id| {
        meeting.attend();
        match id.name.as_str() {
            "base-00" => Ok(()),
            name => Err(Error::Backend(name.to_string())),
        }
    });
    let err = store.search(&ids, "deploy", 5).unwrap_err();
    assert!(
        matches!(&err, Error::Backend(name) if name == "base-01"),
        "{err:?}"
    );
}

/// A panic in a backend stays the panic it was, whichever thread was reading the base.
#[test]
fn a_backend_that_panics_away_from_the_caller_is_still_heard() {
    let meeting = Meeting::of(2);
    let caller = std::thread::current().id();
    let (_dir, store, _, ids) = watched_store(2, move |_| {
        // Both bases are being searched at this point, so one of them is on another thread.
        meeting.attend();
        assert_eq!(std::thread::current().id(), caller, "the disk is on fire");
        Ok(())
    });
    let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        store.search(&ids, "deploy", 5)
    }))
    .expect_err("the panic must reach whoever searched");
    let message = panic.downcast_ref::<String>().expect("a formatted panic");
    assert!(message.contains("the disk is on fire"), "{message}");
}

/// A store in which each of `ids` holds the one note `deploy-the-panel`.
fn store_with(ids: &[BaseId]) -> (tempfile::TempDir, KnowledgeStore) {
    let (dir, store) = store();
    for id in ids {
        store.ensure_base(id).expect("ensure");
        store
            .add(id, NewKnowledge::new("Deploy the panel", ""))
            .expect("add");
    }
    (dir, store)
}

/// Nobody asked about the base that cannot be read, so it must not cost the answer from the others
/// — nor may it be left out without a word.
#[test]
fn a_search_over_every_base_goes_on_without_the_one_it_cannot_read() {
    for (file, content) in [
        ("base.toml", "provider = \"qdrant\""),
        ("base.toml", "not a manifest"),
        ("knowledge.db", "not a database"),
    ] {
        let ids = ["global/a", "global/b", "global/c"].map(base);
        let (_dir, store) = store_with(&ids);
        std::fs::write(store.base_dir(&ids[1]).join(file), content).expect("break the base");
        let readable = [ids[0].clone(), ids[2].clone()];

        for text in [false, true] {
            let every = |limit: usize| {
                if text {
                    store.search_text_visible("deploy the panel", limit)
                } else {
                    store.search_visible("deploy the panel", limit)
                }
                .expect(content)
            };
            let named = |bases: &[BaseId]| {
                if text {
                    store.search_text(bases, "deploy the panel", 10)
                } else {
                    store.search(bases, "deploy the panel", 10)
                }
            };
            let found = every(10);
            assert_eq!(found.hits.len(), 2, "text: {text}, {content}");
            assert_eq!(found.hits, named(&readable).expect("search"));
            assert_eq!(every(1).hits, found.hits[..1]);
            assert_eq!(found.bases, readable);
            // Naming the base fails the search, with the reason that was given for leaving it out.
            let error = named(&ids).expect_err(content).to_string();
            let base = ids[1].clone();
            assert_eq!(found.skipped, [SkippedBase { base, error }]);
        }
    }
}

#[test]
fn a_base_deleted_during_a_search_over_every_base_is_left_out_of_it() {
    let (_dir, store, mut ids) = store_about_to_lose_a_base();
    let found = store
        .search_visible("deploy the panel", 100)
        .expect("search");
    let deleted = ids.pop().expect("a last base");
    assert_eq!(found.hits.len(), ids.len());
    assert_eq!(found.bases, ids);
    assert_eq!(found.skipped.len(), 1, "{:?}", found.skipped);
    assert_eq!(found.skipped[0].base, deleted);
}

#[test]
fn a_search_over_every_base_fails_if_it_can_read_none() {
    let ids = ["global/a", "global/b"].map(base);
    let (_dir, store) = store_with(&ids);
    for (id, provider) in ids.iter().zip(["qdrant", "chroma"]) {
        let manifest = format!("provider = \"{provider}\"");
        std::fs::write(store.base_dir(id).join("base.toml"), manifest).expect("break the base");
    }
    for found in [
        store.search_visible("deploy", 5),
        store.search_text_visible("deploy", 5),
    ] {
        let err = found.expect_err("neither base can be read");
        assert!(
            matches!(&err, Error::NoSuchProvider(name) if name == "qdrant"),
            "{err:?}"
        );
    }
}

/// An empty store is not a failure, and not a reason to load a model either.
#[test]
fn a_search_over_every_base_of_an_empty_store_finds_nothing() {
    let (_dir, store) = store();
    let store = store.with_embedder(Arc::new(BrokenEmbedder));
    let found = store
        .search_visible("deploy", 5)
        .expect("nothing to search");
    assert_eq!(found, VisibleSearch::default());
}

/// What a reader may not see is not reported to them as broken either.
#[test]
fn a_search_over_every_base_keeps_to_what_the_reader_may_read() {
    let ids = ["global/a", "project:acme/b", "project:acme/c"].map(base);
    let (_dir, store) = store_with(&ids);
    let broken = store.base_dir(&ids[2]).join("base.toml");
    std::fs::write(broken, "not a manifest").expect("break the base");

    for (project, searched, skipped) in [("acme", 2, 1), ("other", 1, 0)] {
        let reader = store.clone().as_agent("solver", Some(project));
        let found = reader
            .search_visible("deploy the panel", 10)
            .expect("search");
        assert_eq!(found.bases, ids[..searched]);
        assert_eq!(found.hits.len(), searched);
        assert_eq!(found.skipped.len(), skipped, "{:?}", found.skipped);
    }
}

#[test]
fn text_search_works_with_no_embedder_at_all() {
    let (dir, _) = store();
    let broken = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(BrokenEmbedder));
    let id = base("global/notes");
    broken.ensure_base(&id).expect("ensure");
    broken
        .add(&id, NewKnowledge::new("Kickstart the agent", "launchctl"))
        .expect("add");

    assert_eq!(
        broken
            .search_text(&[id.clone()], "kickstart", 5)
            .expect("search")
            .len(),
        1
    );
    // …and the meaning search says plainly that it cannot run.
    let err = broken.search(&[id], "kickstart", 5).unwrap_err();
    assert!(matches!(err, Error::Embed(_)), "{err:?}");
    let err = broken.search_visible("kickstart", 5).unwrap_err();
    assert!(matches!(err, Error::Embed(_)), "{err:?}");
}

// ------------------------------------------------------- the three levels

#[test]
fn an_agent_sees_global_its_own_and_other_agents_but_not_another_project() {
    let (_dir, store) = store();
    for id in [
        "global/notes",
        "project:acme/runbook",
        "project:other/runbook",
        "agent:solver/memory",
        "agent:reviewer/memory",
    ] {
        store.ensure_base(&base(id)).expect("ensure");
    }

    let solver = store.clone().as_agent("solver", Some("acme"));
    let visible: Vec<String> = solver
        .visible_bases()
        .expect("visible")
        .iter()
        .map(ToString::to_string)
        .collect();
    assert_eq!(
        visible,
        vec![
            "global/notes",
            "project:acme/runbook",
            "agent:reviewer/memory",
            "agent:solver/memory",
        ],
        "project:other must not be in there"
    );
}

#[test]
fn an_agent_can_read_another_agents_knowledge_and_cannot_change_it() {
    let (_dir, store) = store();
    let reviewers = base("agent:reviewer/memory");
    store.ensure_base(&reviewers).expect("ensure");
    store
        .clone()
        .as_agent("reviewer", None)
        .add(
            &reviewers,
            NewKnowledge::new("What I learned", "the deploy needs a restart"),
        )
        .expect("add");

    let solver = store.clone().as_agent("solver", None);

    // Reading and searching: yes.
    let hits = solver
        .search(&[reviewers.clone()], "the deploy needs a restart", 5)
        .expect("search");
    assert_eq!(hits.len(), 1);
    assert!(
        solver
            .get(&reviewers, "what-i-learned")
            .expect("get")
            .is_some()
    );
    assert_eq!(
        solver
            .list(&reviewers, &Filter::default())
            .expect("list")
            .len(),
        1
    );

    // Writing to it: no, in every direction.
    for err in [
        solver
            .add(&reviewers, NewKnowledge::new("Mine", "x"))
            .unwrap_err(),
        solver
            .update(
                &reviewers,
                "what-i-learned",
                KnowledgePatch {
                    body: Some("something else".into()),
                    ..KnowledgePatch::default()
                },
            )
            .unwrap_err(),
        solver.remove(&reviewers, "what-i-learned").unwrap_err(),
        solver.reembed(&reviewers, true).unwrap_err(),
        solver.delete_base(&reviewers).unwrap_err(),
    ] {
        assert!(matches!(err, Error::Denied { .. }), "{err:?}");
    }
    // …and the note is untouched.
    assert_eq!(
        store
            .get(&reviewers, "what-i-learned")
            .expect("get")
            .expect("present")
            .body,
        "the deploy needs a restart"
    );
}

#[test]
fn a_project_base_is_closed_to_everyone_outside_that_project() {
    let (_dir, store) = store();
    let acme = base("project:acme/runbook");
    store.ensure_base(&acme).expect("ensure");
    store
        .add(&acme, NewKnowledge::new("Secret", "internal"))
        .expect("add");

    let outsider = store.clone().as_agent("solver", Some("other"));
    assert!(matches!(
        outsider.get(&acme, "secret").unwrap_err(),
        Error::Denied { .. }
    ));
    assert!(matches!(
        outsider.search(&[acme.clone()], "internal", 5).unwrap_err(),
        Error::Denied { .. }
    ));
    assert!(outsider.visible_bases().expect("visible").is_empty());

    // An agent working in the project has it in full.
    let insider = store.clone().as_agent("solver", Some("acme"));
    assert!(insider.get(&acme, "secret").expect("get").is_some());
    assert!(
        insider
            .add(&acme, NewKnowledge::new("Another", "x"))
            .is_ok()
    );
}

#[test]
fn everybody_writes_the_global_base() {
    let (_dir, store) = store();
    let id = base("global/notes");
    store.ensure_base(&id).expect("ensure");
    for reader in [
        Reader::agent("solver", None),
        Reader::agent("reviewer", Some("acme")),
        Reader::project("acme"),
    ] {
        let label = reader.label();
        assert!(
            store
                .clone()
                .as_reader(reader)
                .add(&id, NewKnowledge::new(label.as_str(), "x"))
                .is_ok(),
            "{label} could not write the global base"
        );
    }
    assert_eq!(store.list(&id, &Filter::default()).expect("list").len(), 3);
}

#[test]
fn an_agents_memory_base_is_made_on_demand() {
    let (_dir, store) = store();
    let solver = store.clone().as_agent("solver", None);
    let memory = solver.ensure_memory("solver").expect("ensure memory");
    assert!(memory.is_memory());
    assert_eq!(memory.id.to_string(), "agent:solver/memory");
    assert!(
        solver
            .add(&memory.id, NewKnowledge::new("Learned", "x"))
            .is_ok()
    );
}

#[test]
fn an_agents_configured_bases_resolve_to_the_ones_it_may_actually_read() {
    let bases = resolve_agent_bases(
        "solver",
        Some("acme"),
        &[
            "global/notes".into(),
            "project:acme/runbook".into(),
            "project:other/runbook".into(), // another project's — dropped
            "agent:reviewer/memory".into(), // another agent's — kept, read-only
            "nonsense::".into(),            // unparseable — dropped
            "global/notes".into(),          // duplicate — dropped
        ],
        true,
    )
    .expect("resolve");

    let ids: Vec<String> = bases.iter().map(ToString::to_string).collect();
    assert_eq!(
        ids,
        vec![
            "agent:solver/memory",
            "global/notes",
            "project:acme/runbook",
            "agent:reviewer/memory",
        ],
        "own memory first, then the configured ones in order"
    );

    // With memory off, the agent's own base is not implied.
    let without =
        resolve_agent_bases("solver", None, &["global/notes".into()], false).expect("resolve");
    assert_eq!(without.len(), 1);
    assert_eq!(without[0].to_string(), "global/notes");
}

// -------------------------------------------------------- pluggable providers

#[test]
fn a_base_can_be_held_by_a_different_provider() {
    let (_dir, store) = store();
    let id = base("global/scratch");
    store
        .create_base(&id, Some(MEMORY), Some("ephemeral"), BTreeMap::new())
        .expect("create");
    assert_eq!(
        store
            .get_base(&id)
            .expect("get")
            .expect("base")
            .manifest
            .provider,
        MEMORY
    );

    let saved = store
        .add(&id, NewKnowledge::new("Held in a map", "body"))
        .expect("add");
    assert!(saved.embedded);
    assert_eq!(
        store
            .search(&[id.clone()], "held in a map", 5)
            .expect("search")
            .len(),
        1
    );

    // Nothing landed in the SQLite file the default provider would have made.
    assert!(!store.base_dir(&id).join("knowledge.db").exists());
}

/// The extension point, exercised the way a third crate would: a provider this one has never
/// heard of, registered from outside, holding a real base.
#[test]
fn a_provider_registered_from_outside_serves_a_base_like_any_other() {
    #[derive(Debug)]
    struct Recording {
        opened: AtomicUsize,
        inner: crate::backend::memory::MemoryProvider,
    }

    impl Provider for Recording {
        fn name(&self) -> &str {
            "recording"
        }
        fn description(&self) -> &str {
            "A memory base that counts how often it was opened."
        }
        fn open(&self, ctx: &BaseContext) -> crate::Result<Arc<dyn Backend>> {
            self.opened.fetch_add(1, Ordering::Relaxed);
            self.inner.open(ctx)
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let recording = Arc::new(Recording {
        opened: AtomicUsize::new(0),
        inner: crate::backend::memory::MemoryProvider::default(),
    });
    let mut providers = Providers::builtin();
    providers.register(recording.clone());
    assert!(providers.has("recording") && providers.has(SQLITE));

    let store = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_providers(Arc::new(providers))
        .with_embedder(Arc::new(HashEmbedder));
    let id = base("global/elsewhere");
    store
        .create_base(
            &id,
            Some("recording"),
            None,
            BTreeMap::from([("room".into(), "12".into())]),
        )
        .expect("create");

    store
        .add(&id, NewKnowledge::new("Stored elsewhere", "body"))
        .expect("add");
    assert_eq!(
        store
            .search(&[id.clone()], "stored elsewhere", 5)
            .expect("search")
            .len(),
        1
    );
    assert!(recording.opened.load(Ordering::Relaxed) > 0);

    // Provider settings survive the manifest round trip and reach the provider.
    let manifest = store.get_base(&id).expect("get").expect("base").manifest;
    assert_eq!(
        manifest.settings.get("room").map(String::as_str),
        Some("12")
    );
}

#[test]
fn a_base_whose_provider_is_missing_fails_loudly_rather_than_reading_as_empty() {
    let dir = tempfile::tempdir().expect("tempdir");
    let id = base("global/elsewhere");
    KnowledgeStore::with_config(Config::with_root(dir.path()))
        .create_base(&id, Some(MEMORY), None, BTreeMap::new())
        .expect("create");

    // A build (or a machine) whose registry no longer has that provider.
    let stripped = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_providers(Arc::new(Providers::empty()));
    let err = stripped.list(&id, &Filter::default()).unwrap_err();
    assert!(matches!(err, Error::NoSuchProvider(_)), "{err:?}");
}

// ------------------------------------------------------------------ status

#[test]
fn status_counts_what_is_there_and_what_still_needs_embedding() {
    let (dir, _) = store();
    let broken = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(BrokenEmbedder));
    let id = base("global/notes");
    broken.ensure_base(&id).expect("ensure");
    broken.add(&id, NewKnowledge::new("A", "one")).expect("add");
    broken.add(&id, NewKnowledge::new("B", "two")).expect("add");

    let status = broken.base_status(&id).expect("status");
    assert_eq!((status.notes, status.embedded, status.stale), (2, 0, 2));

    let working = KnowledgeStore::with_config(Config::with_root(dir.path()))
        .with_embedder(Arc::new(HashEmbedder));
    working.reembed(&id, false).expect("reembed");
    let status = working.base_status(&id).expect("status");
    assert_eq!((status.notes, status.embedded, status.stale), (2, 2, 0));
    assert_eq!(status.model.as_deref(), Some("hash-bow-256"));
}
