//! The four runtimes behind [`adi_indexer::embed::Embedder`].
//!
//! `candle` has no module of its own here: it is `adi_indexer::embed::CandleEmbedder`, built
//! directly by `crate::backend::EmbeddingBackends::build` behind the `candle` feature. The other
//! three each need
//! either state a bare function call doesn't have anywhere to live (`hash`'s constants) or a
//! network client (`ollama`, `openai`), so they get one file each.

use adi_indexer::embed::EmbedError;

pub mod hash;
pub mod ollama;
pub mod openai;

/// Install the process-wide `ring` crypto provider `reqwest`'s `rustls-no-provider` feature
/// leaves unset — every blocking client in this crate needs this called first, exactly once.
/// Idempotent: a second install returns `Err`, which is why the result is dropped. See the note
/// on this in the root `Cargo.toml` and `adi_facts::ollama::Ollama::post`, which carries the same
/// line for the same reason — the two crates cannot share it without one depending on the other.
pub(crate) fn install_tls_provider() {
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();
}

/// Run `request` on a thread of its own and wait for what it returns.
///
/// [`Embedder`](adi_indexer::embed::Embedder) is a synchronous trait, which does not keep callers
/// from being async: the indexer calls its embedder on the thread that drives its runtime. A
/// `reqwest::blocking` client may not be used there. In a debug build it panics on being built, on
/// sending and on reading the answer, so all three belong in `request`.
pub(crate) fn on_own_thread<T: Send>(
    request: impl FnOnce() -> Result<T, EmbedError> + Send,
) -> Result<T, EmbedError> {
    std::thread::scope(|scope| {
        std::thread::Builder::new()
            .name("embedding-request".into())
            .spawn_scoped(scope, request)?
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

/// The error behind an answer that is not a success.
///
/// `400`, `413` and `422` are the endpoint's verdict on the request itself. Anything else can pass,
/// or is no fault of the texts: a rate limit, a model that is not there, a wrong key.
pub(crate) fn unsuccessful(url: &str, response: reqwest::blocking::Response) -> EmbedError {
    let status = response.status();
    let text = response.text().unwrap_or_default();
    let message = format!("{url}: {status}: {}", text.trim());
    match status.as_u16() {
        400 | 413 | 422 => EmbedError::Refused(message),
        _ => EmbedError::Embedding(message),
    }
}

#[cfg(test)]
mod tests {
    use adi_indexer::embed::Embedder;
    use adi_secrets::Secrets;
    use serde_json::json;

    use super::ollama::{OllamaEmbedder, tests::spawn_mock_ollama};
    use super::openai::OpenAiEmbedder;

    /// The way the indexer calls its embedder: from async code, on the thread that drives it.
    fn embed_in_a_runtime(embedder: &dyn Embedder) -> Vec<Vec<f32>> {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(async { embedder.embed(&["text"]) })
            .expect("embed")
    }

    #[test]
    fn ollama_can_be_called_inside_an_async_runtime() {
        let answer = json!({"embeddings": [[3.0, 4.0]]});
        let (host, _, server) = spawn_mock_ollama(vec![("200 OK", answer.to_string())]);

        let vectors = embed_in_a_runtime(&OllamaEmbedder::new(host, "model", 2));
        server.join().expect("server thread");
        assert_eq!(vectors, [[0.6, 0.8]]);
    }

    #[test]
    fn openai_can_be_called_inside_an_async_runtime() {
        let root = tempfile::tempdir().expect("tempdir");
        let secrets = Secrets::with_config(adi_config::Config::with_root(root.path()));
        secrets
            .set(None, "ADI_EMBEDDINGS_TEST_RUNTIME_KEY", "sk-test", None)
            .expect("set");
        let answer = json!({"data": [{"index": 0, "embedding": [3.0, 4.0]}]});
        let (host, requests, server) = spawn_mock_ollama(vec![("200 OK", answer.to_string())]);

        let key = Some("ADI_EMBEDDINGS_TEST_RUNTIME_KEY".into());
        let vectors =
            embed_in_a_runtime(&OpenAiEmbedder::new(host, "model", 2, key).with_secrets(secrets));
        server.join().expect("server thread");
        assert_eq!(vectors, [[3.0, 4.0]]);
        assert!(requests.lock().expect("lock")[0].starts_with("POST /v1/embeddings "));
    }

    #[test]
    #[should_panic(expected = "a bug in the request")]
    fn a_panic_in_a_request_is_the_callers() {
        let _ = super::on_own_thread::<()>(|| panic!("a bug in the request"));
    }
}
