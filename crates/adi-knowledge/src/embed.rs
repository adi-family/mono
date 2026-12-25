//! Turning notes into vectors — the indexer's embedder, borrowed whole.
//!
//! [`Embedder`] *is* [`adi_indexer::embed::Embedder`], not a parallel trait that happens to look
//! like it: one trait, so a store can be handed any model the indexer can load and the two never
//! drift apart. A note and a symbol are embedded by the same model here, so they are comparable.
//!
//! **That is a property of this store, not of the workspace.** `adi-facts` uses the same trait
//! and a *different* model — [`TextEmbedder`](adi_indexer::embed::TextEmbedder), prose weights
//! rather than code weights — because a fact is a sentence somebody said and the embedder is the
//! largest single effect on how well such sentences rank against each other. Facts and notes
//! therefore sit in **different vector spaces** and must never be compared by cosine. What keeps
//! that honest is not a convention: every stored vector records the
//! [model](adi_indexer::embed::Embedder::model_name) that made it, and a vector whose model no
//! longer matches is treated as absent.
//!
//! Loading is **lazy**. The candle model costs seconds on first use and a download on the very
//! first run ever, and most of what the store does — adding, listing, editing, deleting, reading
//! — needs no vectors at all. So the model is built on the first call that genuinely needs it
//! and kept until the embedding settings change.

use std::sync::{Arc, Once, RwLock};
use std::time::{Duration, Instant};

use adi_config::Config;

use crate::error::{Error, Result};

pub use adi_indexer::embed::{EmbedError, Embedder};

/// The embedder `knowledge` resolves through `adi-embeddings` — the registry that seeds itself
/// to jina-embeddings-v2-base-code on candle (or [`HashEmbedder`] without the feature),
/// reproducing exactly what this crate used to build by hand.
///
/// # Errors
/// [`Error::Embed`] when the assigned backend (and every one of its fallbacks) cannot be built —
/// no network on a first candle download, a corrupt cache, no memory for the weights.
pub fn default_embedder(config: &Config) -> Result<Arc<dyn Embedder>> {
    adi_embeddings::resolve(config, adi_embeddings::CONSUMER_KNOWLEDGE)
        .map_err(|e| Error::Embed(e.to_string()))
}

/// How long a slot answers with a failed build before it tries again.
///
/// A machine with no network is going to fail on the second note as surely as the first, and
/// retrying a multi-second model load per note would turn one clear error into a store that merely
/// feels broken. But the network comes back, and a panel that was started without it is to notice
/// that by itself.
const RETRY_AFTER: Duration = Duration::from_secs(60);

/// The embedder a store uses: whatever was injected, else a lazily built default.
///
/// `adi-facts` holds one of these too, over a different model, which is why it is public rather
/// than private to this crate — the laziness and the cached failure are worth exactly as much
/// there, and a second copy of them would be a second thing to get wrong.
#[derive(Clone)]
pub struct EmbedderSlot {
    injected: Option<Arc<dyn Embedder>>,
    /// What an embedder built now would be built from.
    stamp: Arc<dyn Fn() -> Vec<u8> + Send + Sync>,
    build: Arc<dyn Fn() -> Result<Arc<dyn Embedder>> + Send + Sync>,
    lazy: Arc<RwLock<Option<CachedEmbedder>>>,
}

/// What the last build came to.
#[derive(Clone)]
struct CachedEmbedder {
    built: std::result::Result<Arc<dyn Embedder>, String>,
    /// The slot's stamp from before the build, so that a change made during it is not missed.
    stamp: Vec<u8>,
    /// When a failure is due to be tried again. Nothing but a new stamp outdates an embedder.
    retry_at: Option<Instant>,
}

impl Default for EmbedderSlot {
    /// A slot that will resolve [`default_embedder`] against the standard config (`~/.adi/mono`,
    /// honoring `$ADI_DIR`) when something first needs a vector.
    fn default() -> Self {
        Self::following(Config::open(), default_embedder)
    }
}

impl std::fmt::Debug for EmbedderSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let guard = self.lazy.read().ok();
        let cached = guard.as_deref().and_then(Option::as_ref).map(|c| &c.built);
        let state = match (&self.injected, cached) {
            (Some(e), _) => format!("injected({})", e.model_name()),
            (None, Some(Ok(e))) => format!("loaded({})", e.model_name()),
            (None, Some(Err(e))) => format!("failed({e})"),
            (None, None) => "not yet loaded".to_string(),
        };
        f.debug_tuple("EmbedderSlot").field(&state).finish()
    }
}

impl EmbedderSlot {
    /// A slot holding a caller-supplied embedder.
    #[must_use]
    pub fn injected(embedder: Arc<dyn Embedder>) -> Self {
        Self {
            injected: Some(embedder),
            // Never called — `get` returns the injected embedder before touching `build` — but
            // the field needs some value, and one that says why it is unreachable beats faking a
            // `Config` just to satisfy `default_embedder`'s signature.
            ..Self::lazily(|| {
                Err(Error::Embed(
                    "unreachable: an injected slot never builds".into(),
                ))
            })
        }
    }

    /// A slot that builds its embedder with `build` on first use, and keeps it — how `adi-facts`
    /// asks for the prose model instead of the code one without reimplementing any of the laziness.
    #[must_use]
    pub fn lazily(build: impl Fn() -> Result<Arc<dyn Embedder>> + Send + Sync + 'static) -> Self {
        Self::stamped(Vec::new, build)
    }

    /// A slot that builds its embedder with `build` on first use, and again once the embedding
    /// settings under `config` are not those it was built from.
    ///
    /// A store can outlive its settings: the control panel holds one for days, and
    /// `adi-mono embeddings` changes them from a process of its own. To go on with the old model
    /// then would fail without an error. A query is ranked only against vectors of its own model,
    /// so it would find nothing that has been embedded since.
    #[must_use]
    pub fn following(
        config: Config,
        build: impl Fn(&Config) -> Result<Arc<dyn Embedder>> + Send + Sync + 'static,
    ) -> Self {
        let settings = config.clone();
        let seeded = Once::new();
        Self::stamped(
            move || {
                // Resolving seeds a store that has never been seeded. Left to the build, that would
                // pass for a change made since, and the model would be loaded twice. Only the first
                // stamp does it, which is always one of `get`'s: `model_name_if_known` answers page
                // views, and those must not write.
                seeded.call_once(|| {
                    // The build runs into the same error, and reports it.
                    let _ = adi_embeddings::ensure_seeded(&settings);
                });
                adi_embeddings::config_stamp(&settings)
            },
            move || build(&config),
        )
    }

    /// A slot that builds again whenever `stamp` answers something else than before the last build.
    fn stamped(
        stamp: impl Fn() -> Vec<u8> + Send + Sync + 'static,
        build: impl Fn() -> Result<Arc<dyn Embedder>> + Send + Sync + 'static,
    ) -> Self {
        Self {
            injected: None,
            stamp: Arc::new(stamp),
            build: Arc::new(build),
            lazy: Arc::default(),
        }
    }

    /// The embedder, building it on first use and whenever its settings have changed.
    ///
    /// # Errors
    /// [`Error::Embed`] when the model cannot be built — and the same error from cache for a
    /// minute after, unless the settings change.
    pub fn get(&self) -> Result<Arc<dyn Embedder>> {
        if let Some(embedder) = &self.injected {
            return Ok(embedder.clone());
        }
        let stamp = (self.stamp)();
        if let Ok(guard) = self.lazy.read()
            && let Some(cached) = guard.as_ref()
            && cached.stamp == stamp
            && cached.retry_at.is_none_or(|at| Instant::now() < at)
        {
            return cached.built.clone().map_err(Error::Embed);
        }
        let built = (self.build)().map_err(|e| e.to_string());
        if let Ok(mut guard) = self.lazy.write() {
            *guard = Some(CachedEmbedder {
                built: built.clone(),
                stamp,
                retry_at: built.is_err().then(|| Instant::now() + RETRY_AFTER),
            });
        }
        built.map_err(Error::Embed)
    }

    /// Forget what was built, so that the next call builds again even if no setting has changed.
    pub fn reset(&self) {
        if let Ok(mut guard) = self.lazy.write() {
            *guard = None;
        }
    }

    /// The model name without paying to load a model that isn't loaded yet.
    ///
    /// Used where the answer only labels a report — `status`, a listing — so a build that has
    /// never embedded anything doesn't download a model to print a column. A model the settings
    /// have since moved away from is not loaded either: nothing will be embedded with it again.
    #[must_use]
    pub fn model_name_if_known(&self) -> Option<String> {
        if let Some(embedder) = &self.injected {
            return Some(embedder.model_name().to_string());
        }
        let cached = self.lazy.read().ok()?.clone()?;
        let embedder = cached.built.ok()?;
        (cached.stamp == (self.stamp)()).then(|| embedder.model_name().to_string())
    }
}

/// A deterministic bag-of-words embedder: no model, no download, no network.
///
/// Moved down into `adi-embeddings` — the registry that must be able to list every embedding
/// provider in one place, this one included — and re-exported here so every existing caller in
/// this crate (and its dependents) keeps working unchanged.
pub use adi_embeddings::HashEmbedder;
/// The width of a [`HashEmbedder`] vector.
pub use adi_embeddings::runtimes::hash::HASH_DIMENSIONS;

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

    use super::*;

    #[test]
    fn an_injected_embedder_is_used_instead_of_loading_a_model() {
        let slot = EmbedderSlot::injected(Arc::new(HashEmbedder));
        assert_eq!(slot.get().expect("get").model_name(), "hash-bow-256");
        assert_eq!(slot.model_name_if_known().as_deref(), Some("hash-bow-256"));
    }

    #[test]
    fn an_unused_slot_never_loads_anything() {
        let slot = EmbedderSlot::default();
        assert_eq!(slot.model_name_if_known(), None);
        assert!(format!("{slot:?}").contains("not yet loaded"));
    }

    /// A slot that builds with `build`, the settings its stamp is made from, and a count of its
    /// builds.
    fn counted(
        build: impl Fn(&AtomicU8) -> Result<Arc<dyn Embedder>> + Send + Sync + 'static,
    ) -> (EmbedderSlot, Arc<AtomicU8>, Arc<AtomicUsize>) {
        let settings = Arc::new(AtomicU8::new(0));
        let builds = Arc::new(AtomicUsize::new(0));
        let (stamp, seen, count) = (settings.clone(), settings.clone(), builds.clone());
        let slot = EmbedderSlot::stamped(
            move || vec![stamp.load(Ordering::Relaxed)],
            move || {
                count.fetch_add(1, Ordering::Relaxed);
                build(&seen)
            },
        );
        (slot, settings, builds)
    }

    #[test]
    fn an_embedder_is_kept_until_its_settings_change() {
        let (slot, settings, builds) = counted(|_| Ok(Arc::new(HashEmbedder)));
        slot.get().expect("get");
        slot.get().expect("get");
        assert_eq!(builds.load(Ordering::Relaxed), 1);
        assert_eq!(slot.model_name_if_known().as_deref(), Some("hash-bow-256"));

        settings.store(1, Ordering::Relaxed);
        assert_eq!(slot.model_name_if_known(), None, "outdated");
        assert_eq!(builds.load(Ordering::Relaxed), 1, "a name is not worth one");
        // A clone is the same slot, not one with a model of its own.
        slot.clone().get().expect("get");
        slot.get().expect("get");
        assert_eq!(builds.load(Ordering::Relaxed), 2);
        assert_eq!(slot.model_name_if_known().as_deref(), Some("hash-bow-256"));

        slot.reset();
        assert_eq!(slot.model_name_if_known(), None);
        slot.get().expect("get");
        assert_eq!(
            builds.load(Ordering::Relaxed),
            3,
            "asked to, without a change"
        );
    }

    #[test]
    fn a_failed_build_is_tried_again_after_a_while_or_with_other_settings() {
        let (slot, settings, builds) = counted(|_| Err(Error::Embed("no network".into())));
        let fail = || {
            let error = slot.get().expect_err("no network");
            assert!(error.to_string().contains("no network"), "{error}");
            builds.load(Ordering::Relaxed)
        };
        assert_eq!((fail(), fail()), (1, 1), "the second is from cache");
        assert_eq!(slot.model_name_if_known(), None);

        let retry_at = |at: Instant| {
            let mut cached = slot.lazy.write().expect("lock");
            let cached = cached.as_mut().expect("a failure");
            cached.retry_at.replace(at).expect("a time to retry at")
        };
        let due = retry_at(Instant::now());
        assert!(due <= Instant::now() + RETRY_AFTER);
        assert_eq!((fail(), fail()), (2, 2), "due, and kept once more");

        settings.store(1, Ordering::Relaxed);
        assert_eq!(
            (fail(), fail()),
            (3, 3),
            "other settings are not made to wait"
        );
    }

    /// Loading a model takes long enough for the settings to change under it.
    #[test]
    fn a_change_made_during_a_build_is_not_missed() {
        let (slot, _, builds) = counted(|settings| {
            settings.store(1, Ordering::Relaxed);
            Ok(Arc::new(HashEmbedder))
        });
        slot.get().expect("get");
        assert_eq!(slot.model_name_if_known(), None);
        slot.get().expect("get");
        slot.get().expect("get");
        assert_eq!(builds.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn the_first_use_of_a_store_loads_its_model_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        let builds = Arc::new(AtomicUsize::new(0));
        let count = builds.clone();
        let slot = EmbedderSlot::following(Config::with_root(dir.path()), move |config| {
            count.fetch_add(1, Ordering::Relaxed);
            // As `default_embedder` does, short of loading what it seeds.
            adi_embeddings::ensure_seeded(config).expect("seed");
            Ok(Arc::new(HashEmbedder))
        });
        assert_eq!(slot.model_name_if_known(), None);
        assert!(
            !dir.path().join("embeddings").exists(),
            "a label seeds nothing"
        );
        slot.get().expect("get");
        slot.get().expect("get");
        assert_eq!(builds.load(Ordering::Relaxed), 1);
    }
}
