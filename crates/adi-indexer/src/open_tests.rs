use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Debug)]
struct SmallEmbedder;

impl Embedder for SmallEmbedder {
    fn embed(&self, texts: &[&str]) -> embed::Result<Vec<Vec<f32>>> {
        Ok(texts.iter().map(|_| vec![1.0, 0.0, 0.0, 0.0]).collect())
    }

    fn dimensions(&self) -> u32 {
        4
    }

    fn model_name(&self) -> &'static str {
        "small-test-model"
    }
}

fn project() -> tempfile::TempDir {
    let dir = tempfile::TempDir::with_prefix("indexer-open-").unwrap();
    std::fs::create_dir(dir.path().join(".adi")).unwrap();
    Config::default().save_project(dir.path()).unwrap();
    std::fs::write(dir.path().join("lib.rs"), "pub fn example() {}\n").unwrap();
    dir
}

#[test]
fn supplied_embedder_width_survives_indexing_and_reopening() {
    let dir = project();
    let mut config = Config::default();
    config.embedding.provider = "caller-supplied".into();
    config.embedding.model = "overridden-by-small-embedder".into();
    config.save_project(dir.path()).unwrap();
    let cache_dir = tempfile::tempdir().unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let open = || {
        Indexer::open_with_cache(
            dir.path(),
            Arc::new(SmallEmbedder),
            GlobalCache::open_at(cache_dir.path()).unwrap(),
        )
        .unwrap()
    };

    let indexer = open();
    runtime.block_on(indexer.index()).unwrap();
    assert_eq!(indexer.index.count(), 1);
    assert_eq!(indexer.status().unwrap().embedding_dimensions, 4);
    drop(indexer);

    let indexer = open();
    let results = runtime.block_on(indexer.search("example", 1)).unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].symbol.name, "example");
}

#[test]
fn no_embedder_still_opens_and_indexes_for_fts() {
    let dir = project();
    let cache_dir = tempfile::tempdir().unwrap();
    let indexer = Indexer::open_with_cache(
        dir.path(),
        Arc::new(embed::NoEmbedder),
        GlobalCache::open_at(cache_dir.path()).unwrap(),
    )
    .unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(indexer.index()).unwrap();
    let results = runtime
        .block_on(indexer.search_symbols("example", 1))
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].name, "example");
}

#[test]
fn unsupported_storage_and_zero_batch_size_fail_before_opening_project_storage() {
    for (backend, batch_size, expected) in [
        ("postgres", 32, "storage.backend"),
        ("sqlite", 0, "embedding.batch_size"),
    ] {
        let dir = project();
        let cache_dir = tempfile::tempdir().unwrap();
        let mut config = Config::default();
        config.storage.backend = backend.into();
        config.embedding.batch_size = batch_size;
        config.save_project(dir.path()).unwrap();

        let error = Indexer::open_with_cache(
            dir.path(),
            Arc::new(SmallEmbedder),
            GlobalCache::open_at(cache_dir.path()).unwrap(),
        )
        .expect_err("invalid runtime config must be rejected");
        assert!(matches!(error, Error::Config(_)), "{error}");
        assert!(error.to_string().contains(expected), "{error}");
        assert!(!paths::index_dir(dir.path()).exists());
    }
}

#[test]
fn invalid_builtin_configuration_is_rejected_before_model_loading_or_index_creation() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    for (field, value, expected) in [
        ("provider", "openai", "embedding.provider"),
        ("model", "unimplemented-model", "embedding.model"),
        ("dimensions", "16", "embedding.dimensions"),
        ("backend", "postgres", "storage.backend"),
        ("batch_size", "0", "embedding.batch_size"),
    ] {
        let dir = project();
        let mut config = Config::default();
        config.embedding.provider = "candle".into();
        match field {
            "provider" => config.embedding.provider = value.into(),
            "model" => config.embedding.model = value.into(),
            "dimensions" => config.embedding.dimensions = value.parse().unwrap(),
            "backend" => config.storage.backend = value.into(),
            "batch_size" => config.embedding.batch_size = value.parse().unwrap(),
            _ => unreachable!(),
        }
        config.save_project(dir.path()).unwrap();
        let error = runtime.block_on(Indexer::open(dir.path())).unwrap_err();
        assert!(matches!(error, Error::Config(_)), "{error}");
        assert!(error.to_string().contains(expected), "{error}");
        assert!(!paths::index_dir(dir.path()).exists());
    }
}

#[test]
fn explicit_none_provider_indexes_and_searches_without_a_model() {
    let dir = project();
    let cache_dir = tempfile::tempdir().unwrap();
    let mut config = Config::default();
    config.embedding.provider = "none".into();
    let embedder = Indexer::configured_embedder(&config).unwrap();
    assert_eq!(embedder.dimensions(), 0);
    assert_eq!(embedder.model_name(), "none");
    let indexer = Indexer::open_configured(
        dir.path(),
        config,
        embedder,
        GlobalCache::open_at(cache_dir.path()).unwrap(),
    )
    .unwrap();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(indexer.index()).unwrap();
    assert_eq!(indexer.index.count(), 0);
    let results = runtime
        .block_on(indexer.search_symbols("example", 1))
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].name, "example");
    assert!(matches!(
        runtime.block_on(indexer.search("example", 1)),
        Err(Error::Embed(embed::EmbedError::Unavailable(_)))
    ));
}

#[cfg(not(feature = "candle"))]
#[test]
fn lean_build_defaults_to_none_but_rejects_an_explicit_candle_request() {
    let mut config = Config::default();
    assert_eq!(config.embedding.provider, "none");
    assert_eq!(
        Indexer::configured_embedder(&config).unwrap().model_name(),
        "none"
    );
    config.embedding.provider = "candle".into();
    let error = Indexer::configured_embedder(&config).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("requires a build with the `candle` feature"),
        "{error}"
    );
}

#[test]
fn no_embedder_rejects_a_zero_width_vector_index() {
    let mut config = Config::default();
    config.embedding.provider = "none".into();
    config.embedding.dimensions = 0;
    assert!(
        Indexer::configured_embedder(&config)
            .unwrap_err()
            .to_string()
            .contains("embedding.dimensions")
    );
}

/// An embedder of any model and width, which dies once it has answered `left` calls.
#[derive(Debug)]
struct Model {
    name: &'static str,
    dimensions: u32,
    left: AtomicUsize,
}

impl Model {
    fn new(name: &'static str, dimensions: u32) -> Self {
        Self::dying_after(usize::MAX, name, dimensions)
    }

    fn dying_after(left: usize, name: &'static str, dimensions: u32) -> Self {
        Self {
            name,
            dimensions,
            left: left.into(),
        }
    }
}

impl Embedder for Model {
    fn embed(&self, texts: &[&str]) -> embed::Result<Vec<Vec<f32>>> {
        assert_ne!(self.left.fetch_sub(1, Ordering::SeqCst), 0, "killed");
        Ok(vec![vec![1.0; self.dimensions as usize]; texts.len()])
    }

    fn dimensions(&self) -> u32 {
        self.dimensions
    }

    fn model_name(&self) -> &'static str {
        self.name
    }
}

/// A project that is opened with one model after another.
struct Reopened {
    dir: tempfile::TempDir,
    cache: tempfile::TempDir,
    runtime: tokio::runtime::Runtime,
}

impl Reopened {
    fn new() -> Self {
        Self {
            dir: project(),
            cache: tempfile::tempdir().unwrap(),
            runtime: tokio::runtime::Runtime::new().unwrap(),
        }
    }

    fn open(&self, embedder: impl Embedder + 'static) -> Indexer {
        self.try_open(embedder)
            .expect("no change of model may lock the project")
    }

    fn try_open(&self, embedder: impl Embedder + 'static) -> Result<Indexer> {
        let cache = GlobalCache::open_at(self.cache.path()).unwrap();
        Indexer::open_with_cache(self.dir.path(), Arc::new(embedder), cache)
    }

    /// What an indexing run holds from its start to its end.
    fn lock(&self) -> std::fs::File {
        indexer::lock_project(self.dir.path()).unwrap()
    }

    fn index(&self, indexer: &Indexer) {
        let progress = self.runtime.block_on(indexer.index()).unwrap();
        assert!(progress.errors.is_empty(), "{:?}", progress.errors);
    }

    /// Runs `index`, which is expected not to live to its end.
    fn index_and_die(&self, indexer: &Indexer) {
        let run = std::panic::AssertUnwindSafe(|| self.runtime.block_on(indexer.index()));
        assert!(!matches!(std::panic::catch_unwind(run), Ok(Ok(_))));
    }

    fn search(&self, indexer: &Indexer) -> Result<Vec<String>> {
        let results = self.runtime.block_on(indexer.search("example", 5))?;
        Ok(results.into_iter().map(|r| r.symbol.name).collect())
    }

    fn database(&self) -> rusqlite::Connection {
        let path = paths::index_dir(self.dir.path()).join("index.sqlite");
        rusqlite::Connection::open(path).unwrap()
    }
}

#[track_caller]
fn assert_refused(result: Result<Vec<String>>, stored: &str, current: &str) {
    let error = result.expect_err("vectors of two models were ranked against each other");
    let message = error.to_string();
    for expected in [
        format!("built with embedding model {stored} "),
        format!("the current one is {current} "),
        "run `adi-mono indexer index`".into(),
    ] {
        assert!(
            message.contains(&expected),
            "no {expected:?} in {message:?}"
        );
    }
}

#[test]
fn search_refuses_the_vectors_of_another_model_of_the_same_width() {
    let project = Reopened::new();
    project.index(&project.open(Model::new("model-a", 4)));

    // The backend is not even asked: were it down, its error would hide the reason.
    let indexer = project.open(Model::dying_after(0, "model-b", 4));
    assert_refused(project.search(&indexer), "model-a", "model-b");

    let indexer = project.open(Model::new("model-b", 4));
    project.index(&indexer);
    assert_eq!(project.search(&indexer).unwrap(), ["example"]);
}

#[test]
fn a_model_of_another_width_opens_the_index_and_can_rebuild_it() {
    let project = Reopened::new();
    project.index(&project.open(Model::new("model-a", 4)));

    let indexer = project.open(Model::new("model-c", 8));
    let symbols = project
        .runtime
        .block_on(indexer.search_symbols("example", 5))
        .unwrap();
    assert_eq!(symbols.len(), 1);
    assert_refused(project.search(&indexer), "model-a", "model-c");
    project.index(&indexer);

    let indexer = project.open(Model::new("model-c", 8));
    assert_eq!(project.search(&indexer).unwrap(), ["example"]);
    assert_eq!(indexer.index.count(), 1);
    assert_eq!(indexer.status().unwrap().embedding_dimensions, 8);
}

#[test]
fn handles_of_different_models_can_take_turns() {
    let project = Reopened::new();
    let narrow = project.open(Model::new("model-a", 4));
    project.index(&narrow);
    let wide = project.open(Model::new("model-c", 8));
    project.index(&wide);

    assert_refused(project.search(&narrow), "model-c", "model-a");
    project.index(&narrow);
    assert_eq!(project.search(&narrow).unwrap(), ["example"]);
    assert_refused(project.search(&wide), "model-a", "model-c");
}

#[test]
fn no_embedder_opens_an_index_of_any_width_and_still_says_it_cannot_embed() {
    let project = Reopened::new();
    project.index(&project.open(Model::new("model-a", 4)));

    let indexer = project.open(embed::NoEmbedder);
    assert_eq!(indexer.find_symbols_by_name("example").unwrap().len(), 1);
    // Telling this caller to run `index` would do harm: without an embedder it drops the vectors.
    assert!(matches!(
        project.search(&indexer),
        Err(Error::Embed(embed::EmbedError::Unavailable(_)))
    ));
    assert_eq!(indexer.vector_count(), 1);
    project.index(&indexer);
    assert_eq!(indexer.vector_count(), 0);
}

#[test]
fn a_change_of_model_that_dies_half_way_can_be_finished_or_taken_back() {
    // Recording the new model, or embedding the first file with it: the index is empty by then.
    for (dies_recording, on_record) in [(true, "model-a"), (false, "model-c")] {
        for next in [("model-c", 8), ("model-a", 4)] {
            let project = Reopened::new();
            project.index(&project.open(Model::new("model-a", 4)));

            if dies_recording {
                project
                    .database()
                    .execute_batch(
                        "CREATE TRIGGER die BEFORE INSERT ON status WHEN NEW.value = 'model-c' \
                         BEGIN SELECT RAISE(FAIL, 'killed'); END;",
                    )
                    .unwrap();
            }
            // The one call it answers is the question whether the backend works.
            project.index_and_die(&project.open(Model::dying_after(1, "model-c", 8)));
            project
                .database()
                .execute_batch("DROP TRIGGER IF EXISTS die;")
                .unwrap();

            let indexer = project.open(Model::new(next.0, next.1));
            let status = indexer.status().unwrap();
            assert_eq!(status.embedding_model, on_record);
            assert_eq!(status.pipeline_version, 0);
            assert!(status.incomplete, "nobody would learn what is missing");
            assert_eq!((indexer.index.dimensions(), indexer.index.count()), (8, 0));

            project.index(&indexer);
            assert_eq!(project.search(&indexer).unwrap(), ["example"]);
            assert_eq!(indexer.index.count(), 1);
            assert!(!indexer.status().unwrap().incomplete);
        }
    }
}

#[test]
fn a_first_run_that_dies_has_left_its_model_on_record() {
    // The built-in model is also what an index with nothing on record is reported to have.
    for name in ["model-a", embed::CANDLE_MODEL_ID] {
        let project = Reopened::new();
        project.index_and_die(&project.open(Model::dying_after(0, name, 4)));

        let indexer = project.open(Model::new("model-b", 4));
        assert_refused(project.search(&indexer), name, "model-b");
        assert!(indexer.status().unwrap().incomplete);
    }
}

#[test]
fn vectors_a_first_run_left_in_the_journal_do_not_lock_out_another_width() {
    let project = Reopened::new();
    let indexer = project.open(Model::new("model-a", 4));
    project.index(&indexer);
    let symbol = indexer.find_symbols_by_name("example").unwrap().remove(0);

    // As a build that records nothing before the end leaves it, killed while it was filling the
    // index: symbols and vectors are committed, and there is no index file.
    let storage = indexer.storage();
    storage
        .queue_vector_update(symbol.id, Some(&[1.0; 4]))
        .unwrap();
    project
        .database()
        .execute("DELETE FROM status", [])
        .unwrap();
    let embeddings = paths::index_dir(project.dir.path()).join("embeddings");
    std::fs::remove_file(embeddings.join("symbols.idx")).unwrap();

    let indexer = project.open(Model::new("model-c", 8));
    project.index(&indexer);
    assert_eq!(project.search(&indexer).unwrap(), ["example"]);
    assert_eq!(indexer.index.count(), 1);
}

#[test]
fn a_project_can_be_read_but_not_indexed_while_it_is_being_indexed() {
    let project = Reopened::new();
    let first = project.open(SmallEmbedder);
    assert!(!first.opened_during_run());
    project.index(&first);

    let run = project.lock();
    let reader = project
        .try_open(SmallEmbedder)
        .expect("what the run has committed can be read");
    assert!(reader.opened_during_run());
    let symbols = project
        .runtime
        .block_on(reader.search_symbols("example", 5))
        .unwrap();
    assert_eq!(symbols.len(), 1);
    assert_eq!(project.search(&reader).unwrap(), ["example"]);

    std::fs::write(project.dir.path().join("lib.rs"), "pub fn changed() {}\n").unwrap();
    assert!(matches!(
        project.runtime.block_on(reader.index()),
        Err(Error::Locked)
    ));
    assert_eq!(project.search(&reader).unwrap(), ["example"]);

    drop(run);
    project.index(&reader);
    assert_eq!(project.search(&reader).unwrap(), ["changed"]);
    assert!(!project.open(SmallEmbedder).opened_during_run());
}

/// The vectors are loaded when the reader opens, and the model on record is read when it searches. In
/// between, a run can have put the reader's own model on record without having got to a file, so that
/// the symbols the old vectors belong to are still there.
#[test]
fn a_reader_from_before_a_change_of_model_does_not_rank_the_old_vectors() {
    for width in [4, 8] {
        let project = Reopened::new();
        project.index(&project.open(Model::new("model-a", 4)));
        let run = project.open(Model::dying_after(1, "model-b", width));

        let before = project.open(Model::new("model-b", width));
        let lock = project.lock();
        let during = project.open(Model::new("model-b", width));
        drop(lock);
        project.index_and_die(&run);
        for reader in [&before, &during] {
            assert_eq!(reader.status().unwrap().embedding_model, "model-b");
            assert_eq!(reader.find_symbols_by_name("example").unwrap().len(), 1);
            assert!(project.search(reader).unwrap().is_empty());
        }

        project.index(&project.open(Model::new("model-b", width)));
        for reader in [&before, &during] {
            assert_eq!(project.search(reader).unwrap(), ["example"]);
        }
    }
}

/// An index that has a whole run go by when a search asks whether the vectors are still current.
#[derive(Debug)]
struct Overtaken {
    index: Arc<dyn VectorIndex>,
    by: std::sync::Mutex<Option<Indexer>>,
}

impl VectorIndex for Overtaken {
    fn refresh(&self) -> Result<bool> {
        if let Some(run) = self.by.lock().unwrap().take() {
            let run = || tokio::runtime::Runtime::new()?.block_on(run.index());
            std::thread::scope(|scope| scope.spawn(run).join().unwrap())?;
        }
        self.index.refresh()
    }

    fn dimensions(&self) -> usize {
        self.index.dimensions()
    }

    fn search(&self, query: &[f32], limit: usize) -> Result<Vec<(i64, f32)>> {
        self.index.search(query, limit)
    }

    fn reload(&self) -> Result<()> {
        unimplemented!()
    }

    fn reset(&self, _: usize) -> Result<()> {
        unimplemented!()
    }

    fn add(&self, _: i64, _: &[f32]) -> Result<()> {
        unimplemented!()
    }

    fn remove(&self, _: i64) -> Result<()> {
        unimplemented!()
    }

    fn get_vector(&self, _: i64) -> Result<Option<Vec<f32>>> {
        unimplemented!()
    }

    fn save(&self) -> Result<()> {
        unimplemented!()
    }

    fn count(&self) -> usize {
        unimplemented!()
    }
}

/// The other way round: here it is the new vectors that must not be ranked for the old model.
#[test]
fn a_run_that_overtakes_a_search_is_noticed() {
    let project = Reopened::new();
    project.index(&project.open(Model::new("model-a", 4)));
    let mut reader = project.open(Model::new("model-a", 4));
    let run = project.open(Model::new("model-b", 4));
    reader.index = Arc::new(Overtaken {
        index: reader.index.clone(),
        by: Some(run).into(),
    });
    assert_refused(project.search(&reader), "model-b", "model-a");
}

#[test]
fn an_open_during_a_run_leaves_the_repairs_to_the_run() {
    let project = Reopened::new();
    let indexer = project.open(SmallEmbedder);
    project.index(&indexer);
    let symbol = indexer.find_symbols_by_name("example").unwrap().remove(0);

    // As a run has it between two checkpoints.
    let storage = indexer.storage();
    storage.set_references_dirty(true).unwrap();
    storage
        .queue_vector_update(symbol.id, Some(&[1.0; 4]))
        .unwrap();

    let run = project.lock();
    project.open(SmallEmbedder);
    assert!(storage.references_dirty().unwrap());
    assert_eq!(storage.pending_vector_updates().unwrap().len(), 1);

    drop(run);
    project.open(SmallEmbedder);
    assert!(!storage.references_dirty().unwrap());
    assert!(storage.pending_vector_updates().unwrap().is_empty());
}

#[test]
fn an_open_during_a_run_neither_creates_nor_migrates_the_database() {
    let project = Reopened::new();
    let database = paths::index_dir(project.dir.path()).join("index.sqlite");
    let run = project.lock();
    assert!(matches!(
        project.try_open(SmallEmbedder),
        Err(Error::Locked)
    ));
    assert!(!database.exists());
    drop(run);
    project.index(&project.open(SmallEmbedder));

    // As a build older than the vector journal leaves it.
    project
        .database()
        .execute_batch(
            "DROP TABLE vector_updates; DELETE FROM schema_migrations WHERE version >= 5;",
        )
        .unwrap();
    let version = || {
        project
            .database()
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
    };
    let run = project.lock();
    assert!(matches!(
        project.try_open(SmallEmbedder),
        Err(Error::Locked)
    ));
    assert_eq!(version(), 4);

    drop(run);
    let indexer = project.open(SmallEmbedder);
    assert!(version() >= 5);
    assert_eq!(project.search(&indexer).unwrap(), ["example"]);
}
