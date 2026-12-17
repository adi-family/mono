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
//! and kept for the life of the store.

use std::sync::{Arc, RwLock};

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

/// The embedder a store uses: whatever was injected, else a lazily built default.
///
/// `adi-facts` holds one of these too, over a different model, which is why it is public rather
/// than private to this crate — the laziness and the cached failure are worth exactly as much
/// there, and a second copy of them would be a second thing to get wrong.
///
/// The failure is cached too. A machine with no network is going to fail on the second note as
/// surely as the first, and retrying a multi-second model load per note would turn one clear
/// error into a store that merely feels broken.
type CachedEmbedder = std::result::Result<Arc<dyn Embedder>, String>;

#[derive(Clone)]
pub struct EmbedderSlot {
    injected: Option<Arc<dyn Embedder>>,
    build: Arc<dyn Fn() -> Result<Arc<dyn Embedder>> + Send + Sync>,
    lazy: Arc<RwLock<Option<CachedEmbedder>>>,
}

impl Default for EmbedderSlot {
    /// A slot that will resolve [`default_embedder`] against the standard config (`~/.adi/mono`,
    /// honoring `$ADI_DIR`) when something first needs a vector.
    fn default() -> Self {
        Self::lazily(|| default_embedder(&Config::open()))
    }
}

impl std::fmt::Debug for EmbedderSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let guard = self.lazy.read().ok();
        let cached = guard.as_deref().and_then(Option::as_ref);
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
            build: Arc::new(|| {
                Err(Error::Embed(
                    "unreachable: an injected slot never builds".into(),
                ))
            }),
            lazy: Arc::default(),
        }
    }

    /// A slot that builds its embedder with `build` on first use — how `adi-facts` asks for the
    /// prose model instead of the code one without reimplementing any of the laziness.
    #[must_use]
    pub fn lazily(build: impl Fn() -> Result<Arc<dyn Embedder>> + Send + Sync + 'static) -> Self {
        Self {
            injected: None,
            build: Arc::new(build),
            lazy: Arc::default(),
        }
    }

    /// The embedder, building it on first use.
    ///
    /// # Errors
    /// [`Error::Embed`] when the model cannot be built — and the same error every time after,
    /// from cache.
    pub fn get(&self) -> Result<Arc<dyn Embedder>> {
        if let Some(embedder) = &self.injected {
            return Ok(embedder.clone());
        }
        if let Ok(guard) = self.lazy.read()
            && let Some(cached) = guard.as_ref()
        {
            return cached.clone().map_err(Error::Embed);
        }
        let built = (self.build)().map_err(|e| e.to_string());
        if let Ok(mut guard) = self.lazy.write() {
            *guard = Some(built.clone());
        }
        built.map_err(Error::Embed)
    }

    /// Clear any lazily cached embedder so the next call resolves fresh from `embeddings/settings.toml`.
    pub fn reset(&self) {
        if let Ok(mut guard) = self.lazy.write() {
            *guard = None;
        }
    }

    /// The model name without paying to load a model that isn't loaded yet.
    ///
    /// Used where the answer only labels a report — `status`, a listing — so a build that has
    /// never embedded anything doesn't download a model to print a column.
    #[must_use]
    pub fn model_name_if_known(&self) -> Option<String> {
        let guard = self.lazy.read().ok();
        let cached = guard.as_deref().and_then(Option::as_ref);
        match (&self.injected, cached) {
            (Some(e), _) => Some(e.model_name().to_string()),
            (None, Some(Ok(e))) => Some(e.model_name().to_string()),
            _ => None,
        }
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
}
