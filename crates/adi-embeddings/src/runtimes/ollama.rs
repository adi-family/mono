//! `ollama` — a local model server's batched `/api/embed` endpoint (`input: [...]`).
//!
//! The HTTP core moved down from `adi-facts` (`adi_facts::embed::OllamaEmbedder` wraps this type
//! so every existing caller keeps working unchanged), and it is deliberately **env-agnostic**:
//! `adi-facts`'s version read `ADI_FACTS_OLLAMA`/`ADI_FACTS_EMBED` at construction, but a
//! registry backend's host and model are dials on the manifest, not ambient configuration — those
//! two environment variables are honoured once, at seed time, by [`crate::seed`], and never read
//! again.

use std::time::Duration;

use adi_indexer::embed::{EmbedError, Embedder};
use serde_json::json;

/// The prototype's 900s. A cold model load plus a batch of many texts is minutes, not seconds,
/// and a timeout that fires mid-sweep costs the whole batch. Matches `adi_facts::ollama::Ollama`.
const TIMEOUT: Duration = Duration::from_secs(900);

/// Maximum number of texts per `/api/embed` request. Keeps memory and request latency bounded
/// when a caller hands in a large slice while still amortizing HTTP and inference overhead.
const DEFAULT_BATCH_SIZE: usize = 32;

/// An embedder backed by a local ollama.
#[derive(Debug, Clone)]
pub struct OllamaEmbedder {
    host: String,
    model: String,
    dimensions: u32,
    batch_size: usize,
}

impl OllamaEmbedder {
    /// Point it at a specific host and model — the whole of this runtime's configuration, read
    /// off the backend manifest's `base_url`, `model` and `dimensions` fields.
    ///
    /// `dimensions` is carried, not measured: ollama's answer never states a width up front, and
    /// nothing here validates a vector against it (see [`Embedder::dimensions`]) — it exists so
    /// the reported width matches whatever the manifest declares rather than a guess.
    #[must_use]
    pub fn new(host: impl Into<String>, model: impl Into<String>, dimensions: u32) -> Self {
        Self {
            host: host.into(),
            model: model.into(),
            dimensions,
            batch_size: DEFAULT_BATCH_SIZE,
        }
    }

    /// Override the maximum number of texts sent in a single `/api/embed` request.
    #[must_use]
    pub fn with_batch_size(mut self, batch_size: usize) -> Self {
        self.batch_size = batch_size.max(1);
        self
    }

    fn embed_batch(
        &self,
        client: &reqwest::blocking::Client,
        url: &str,
        texts: &[&str],
    ) -> Result<Vec<Vec<f32>>, EmbedError> {
        let response = client
            .post(url)
            .json(&json!({
                "model": self.model,
                "input": texts,
                "truncate": true,
            }))
            .send()
            .map_err(|e| EmbedError::Embedding(format!("{url}: {e}")))?;
        if !response.status().is_success() {
            return Err(super::unsuccessful(url, response));
        }
        let answer: serde_json::Value = response
            .json()
            .map_err(|e| EmbedError::Embedding(format!("{url}: reading the answer: {e}")))?;
        let raw_list = answer["embeddings"].as_array().ok_or_else(|| {
            EmbedError::Embedding(format!(
                "{}: no `embeddings` array in the answer — is `{}` pulled? (`ollama pull {}`)",
                self.host, self.model, self.model
            ))
        })?;
        if raw_list.len() != texts.len() {
            return Err(EmbedError::Embedding(format!(
                "{url}: expected {} embeddings, the answer had {}",
                texts.len(),
                raw_list.len()
            )));
        }
        let mut out = Vec::with_capacity(raw_list.len());
        for entry in raw_list {
            let raw = entry.as_array().ok_or_else(|| {
                EmbedError::Embedding(format!(
                    "{}: an embedding entry was not an array",
                    self.model
                ))
            })?;
            let vector: Vec<f32> = raw
                .iter()
                .filter_map(serde_json::Value::as_f64)
                .map(|v| v as f32)
                .collect();
            if vector.len() != raw.len() || vector.is_empty() {
                return Err(EmbedError::Embedding(format!(
                    "{}: the embedding was not a vector of numbers",
                    self.model
                )));
            }
            // Normalized here rather than at every comparison, matching `adi-facts`'s prior
            // behaviour, so a cosine is a dot product and the cached blob is directly comparable
            // to any other.
            let norm = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
            if norm <= 0.0 || !norm.is_finite() {
                return Err(EmbedError::Embedding(format!(
                    "{}: the embedding was all zeros",
                    self.model
                )));
            }
            out.push(vector.into_iter().map(|x| x / norm).collect());
        }
        Ok(out)
    }
}

impl Embedder for OllamaEmbedder {
    /// Batched `/api/embed` (`input: [...]`), chunked to [`Self::batch_size`] texts per HTTP call.
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        if texts.is_empty() {
            return Ok(vec![]);
        }
        super::install_tls_provider();
        super::on_own_thread(|| {
            let client = reqwest::blocking::Client::builder()
                .timeout(TIMEOUT)
                .build()
                .map_err(|e| EmbedError::Embedding(format!("building the http client: {e}")))?;
            let url = format!("{}/api/embed", self.host.trim_end_matches('/'));
            let mut out = Vec::with_capacity(texts.len());
            for chunk in texts.chunks(self.batch_size.max(1)) {
                out.extend(self.embed_batch(&client, &url, chunk)?);
            }
            Ok(out)
        })
    }

    fn dimensions(&self) -> u32 {
        self.dimensions
    }

    fn model_name(&self) -> &str {
        &self.model
    }
}

#[cfg(test)]
pub(super) mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    use super::*;

    pub(in crate::runtimes) fn spawn_mock_ollama(
        responses: Vec<(&'static str, String)>,
    ) -> (String, Arc<Mutex<Vec<String>>>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock ollama");
        let addr = listener.local_addr().expect("local addr");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&requests);

        let handle = std::thread::spawn(move || {
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut content_length: Option<usize> = None;
                let mut header_end: Option<usize> = None;
                loop {
                    let n = stream.read(&mut tmp).expect("read");
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let headers = String::from_utf8_lossy(&buf[..pos]);
                        for line in headers.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.eq_ignore_ascii_case("content-length")
                            {
                                content_length = v.trim().parse().ok();
                            }
                        }
                    }
                    if let (Some(end), Some(len)) = (header_end, content_length)
                        && buf.len() >= end + len
                    {
                        break;
                    }
                }
                captured
                    .lock()
                    .expect("lock")
                    .push(String::from_utf8_lossy(&buf).into_owned());
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(reply.as_bytes()).expect("write");
            }
        });

        (format!("http://{addr}"), requests, handle)
    }

    #[test]
    fn the_model_name_travels_with_the_vectors_it_makes() {
        let embedder = OllamaEmbedder::new("http://box:11434", "mxbai-embed-large", 1024);
        assert_eq!(embedder.model_name(), "mxbai-embed-large");
        assert_eq!(embedder.dimensions(), 1024);
    }

    #[test]
    fn empty_input_returns_empty_without_network_call() {
        let embedder = OllamaEmbedder::new("http://127.0.0.1:1", "embeddinggemma", 768);
        assert!(embedder.embed(&[]).expect("empty").is_empty());
    }

    #[test]
    fn batches_requests_to_api_embed_and_normalizes_vectors() {
        let (host, requests, handle) = spawn_mock_ollama(vec![(
            "200 OK",
            json!({
                "model": "embeddinggemma",
                "embeddings": [[3.0, 4.0], [0.0, 5.0]]
            })
            .to_string(),
        )]);

        let embedder = OllamaEmbedder::new(&host, "embeddinggemma", 2);
        let vectors = embedder.embed(&["alpha", "beta"]).expect("embed");
        handle.join().expect("server thread");

        assert_eq!(vectors.len(), 2);
        assert!((vectors[0][0] - 0.6).abs() < 1e-6);
        assert!((vectors[0][1] - 0.8).abs() < 1e-6);
        assert!((vectors[1][0] - 0.0).abs() < 1e-6);
        assert!((vectors[1][1] - 1.0).abs() < 1e-6);

        let recorded = requests.lock().expect("lock");
        assert_eq!(recorded.len(), 1, "both texts went in one batched request");
        assert!(
            recorded[0].starts_with("POST /api/embed "),
            "{}",
            recorded[0]
        );
        let body = recorded[0].split("\r\n\r\n").nth(1).expect("body");
        let payload: serde_json::Value = serde_json::from_str(body).expect("json");
        assert_eq!(payload["model"], "embeddinggemma");
        assert_eq!(payload["input"], json!(["alpha", "beta"]));
        assert_eq!(payload["truncate"], json!(true));
    }

    #[test]
    fn chunks_large_inputs_by_batch_size() {
        let (host, requests, handle) = spawn_mock_ollama(vec![
            (
                "200 OK",
                json!({"embeddings": [[1.0, 0.0], [0.0, 1.0]]}).to_string(),
            ),
            ("200 OK", json!({"embeddings": [[1.0, 0.0]]}).to_string()),
        ]);

        let embedder = OllamaEmbedder::new(&host, "embeddinggemma", 2).with_batch_size(2);
        let vectors = embedder.embed(&["a", "b", "c"]).expect("embed");
        handle.join().expect("server thread");

        assert_eq!(vectors.len(), 3);
        assert_eq!(requests.lock().expect("lock").len(), 2);
    }

    #[test]
    fn rejects_mismatched_embedding_count() {
        let (host, _requests, handle) = spawn_mock_ollama(vec![(
            "200 OK",
            json!({"embeddings": [[1.0, 0.0]]}).to_string(),
        )]);

        let embedder = OllamaEmbedder::new(&host, "embeddinggemma", 2);
        let err = embedder.embed(&["a", "b"]).expect_err("mismatch");
        handle.join().expect("server thread");
        assert!(err.to_string().contains("expected 2 embeddings"), "{err}");
    }

    #[test]
    fn a_refusal_is_told_from_a_failure_that_may_pass() {
        for (status, refused) in [
            ("400 Bad Request", true),
            ("404 Not Found", false),
            ("500 Internal Server Error", false),
        ] {
            let (host, _requests, handle) = spawn_mock_ollama(vec![(status, "why".into())]);
            let err = OllamaEmbedder::new(&host, "embeddinggemma", 2)
                .embed(&["a"])
                .expect_err("no vectors");
            handle.join().expect("server thread");
            assert_eq!(matches!(err, EmbedError::Refused(_)), refused, "{err:?}");
            assert!(err.to_string().contains(&format!("{status}: why")), "{err}");
        }
    }
}
