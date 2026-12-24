//! `openai` — any OpenAI-compatible `/v1/embeddings` endpoint, one batched request per call, and
//! shorter ones after it if the endpoint refuses that.
//!
//! No prior calibration to preserve here, unlike `ollama`: this runtime does not exist anywhere
//! in the tree today. It takes the more efficient shape — every text in one `input` array — and
//! reorders the answer by its own `index` rather than trusting response order, since the API
//! contract promises the field but not the ordering.

use std::time::Duration;

use adi_indexer::embed::{EmbedError, Embedder};
use adi_secrets::Secrets;
use serde_json::json;

/// Long enough for a large batch against a cold-started endpoint; short enough that a genuinely
/// unreachable host fails a call rather than hanging it.
const TIMEOUT: Duration = Duration::from_secs(120);

/// How many bytes of a text are sent, step by step, once the endpoint has refused it whole.
///
/// `candle` and `ollama` shorten what is too long for their model. This API refuses it instead, and
/// only the tokenizer of the model behind the endpoint could tell beforehand what that is. A token
/// is at least one byte, so the first step always fits a model that takes 8,192 of them, as the
/// `text-embedding-3` ones do. The others are for the smaller models that other endpoints serve.
const SHORTER: [usize; 5] = [8_000, 4_000, 2_000, 1_000, 500];

/// An embedder backed by an OpenAI-compatible `/v1/embeddings` endpoint.
#[derive(Debug, Clone)]
pub struct OpenAiEmbedder {
    base_url: String,
    model: String,
    dimensions: u32,
    /// The environment variable the key is read from — a name, not a secret, exactly as
    /// `LlmBackendManifest::api_key_env` carries one. Read fresh on every call rather than once
    /// at construction, so a key rotated by editing the environment takes effect without a
    /// restart.
    api_key_env: Option<String>,
    /// Where the key is looked up when the environment does not carry it. Agent runs get every
    /// global secret injected as a variable, but the control panel and a plain shell do not —
    /// without this, a backend that worked inside a run failed everywhere else.
    secrets: Option<Secrets>,
}

impl OpenAiEmbedder {
    /// Point it at a specific endpoint, model, and width — the whole of this runtime's
    /// configuration, read off the backend manifest.
    #[must_use]
    pub fn new(
        base_url: impl Into<String>,
        model: impl Into<String>,
        dimensions: u32,
        api_key_env: Option<String>,
    ) -> Self {
        Self {
            base_url: base_url.into(),
            model: model.into(),
            dimensions,
            api_key_env,
            secrets: None,
        }
    }

    /// Also accept the key from this store's global secret named by `api_key_env`, when the
    /// environment variable itself is unset.
    #[must_use]
    pub fn with_secrets(mut self, secrets: Secrets) -> Self {
        self.secrets = Some(secrets);
        self
    }

    fn api_key(&self) -> Result<String, EmbedError> {
        let var = self.api_key_env.as_deref().ok_or_else(|| {
            EmbedError::Config("this backend names no `api_key_env` to read a key from".into())
        })?;
        if let Ok(key) = std::env::var(var) {
            return Ok(key);
        }
        let stored = match &self.secrets {
            Some(secrets) => secrets.reveal(None, var).map_err(|e| {
                EmbedError::Config(format!("reading the global secret `{var}`: {e}"))
            })?,
            None => None,
        };
        stored.ok_or_else(|| {
            EmbedError::Config(format!(
                "`{var}` is neither set in the environment nor a global secret — this backend \
                 has no key to send"
            ))
        })
    }
}

impl Embedder for OpenAiEmbedder {
    fn embed(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, EmbedError> {
        if texts.is_empty() {
            return Ok(vec![]);
        }
        super::install_tls_provider();
        let key = self.api_key()?;
        let url = format!("{}/v1/embeddings", self.base_url.trim_end_matches('/'));
        let answer: serde_json::Value = super::on_own_thread(|| {
            let client = reqwest::blocking::Client::builder()
                .timeout(TIMEOUT)
                .build()
                .map_err(|e| EmbedError::Embedding(format!("building the http client: {e}")))?;
            let request = |texts: &[&str]| {
                let response = client
                    .post(&url)
                    .bearer_auth(&key)
                    .json(&json!({"model": self.model, "input": texts}))
                    .send()
                    .map_err(|e| EmbedError::Embedding(format!("{url}: {e}")))?;
                if !response.status().is_success() {
                    return Err(super::unsuccessful(&url, response));
                }
                response
                    .json()
                    .map_err(|e| EmbedError::Embedding(format!("{url}: reading the answer: {e}")))
            };
            let mut answer = request(texts);
            for limit in SHORTER {
                if !matches!(answer, Err(EmbedError::Refused(_))) {
                    break;
                }
                if texts.iter().any(|text| text.len() > limit) {
                    let shorter: Vec<&str> = texts
                        .iter()
                        .map(|text| &text[..text.floor_char_boundary(limit)])
                        .collect();
                    answer = request(&shorter);
                }
            }
            answer
        })?;
        let data = answer["data"].as_array().ok_or_else(|| {
            EmbedError::Embedding(format!("{url}: no `data` array in the answer"))
        })?;
        let mut rows: Vec<(usize, Vec<f32>)> = data
            .iter()
            .map(|row| {
                let index = row["index"].as_u64().unwrap_or(0) as usize;
                let vector = row["embedding"]
                    .as_array()
                    .map(|v| {
                        v.iter()
                            .filter_map(serde_json::Value::as_f64)
                            .map(|x| x as f32)
                            .collect()
                    })
                    .unwrap_or_default();
                (index, vector)
            })
            .collect();
        rows.sort_by_key(|(index, _)| *index);
        let vectors: Vec<Vec<f32>> = rows.into_iter().map(|(_, v)| v).collect();
        if vectors.len() != texts.len() || vectors.iter().any(Vec::is_empty) {
            return Err(EmbedError::Embedding(format!(
                "{url}: expected {} embeddings, the answer had {}",
                texts.len(),
                vectors.len()
            )));
        }
        Ok(vectors)
    }

    fn dimensions(&self) -> u32 {
        self.dimensions
    }

    fn model_name(&self) -> &str {
        &self.model
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtimes::ollama::tests::spawn_mock_ollama;

    /// Embed `texts` at an endpoint that gives these answers: how many vectors came of it, and what
    /// the endpoint was asked.
    fn embed_at(
        answers: Vec<(&'static str, String)>,
        texts: &[&str],
    ) -> (Result<usize, EmbedError>, Vec<Vec<String>>) {
        let root = tempfile::tempdir().expect("tempdir");
        let secrets = Secrets::with_config(adi_config::Config::with_root(root.path()));
        secrets
            .set(None, "ADI_EMBEDDINGS_TEST_MOCK_KEY", "sk-test", None)
            .expect("set");
        let (host, requests, _) = spawn_mock_ollama(answers);
        let key = Some("ADI_EMBEDDINGS_TEST_MOCK_KEY".into());
        let result = OpenAiEmbedder::new(host, "model", 1, key)
            .with_secrets(secrets)
            .embed(texts);
        let requests = requests.lock().expect("lock");
        let asked = requests.iter().map(|request| {
            let (_, body) = request.split_once("\r\n\r\n").expect("body");
            let body: serde_json::Value = serde_json::from_str(body).expect("json");
            serde_json::from_value(body["input"].clone()).expect("texts")
        });
        (result.map(|vectors| vectors.len()), asked.collect())
    }

    fn vectors(count: usize) -> (&'static str, String) {
        let data: Vec<_> = (0..count)
            .map(|index| json!({"index": index, "embedding": [1.0]}))
            .collect();
        ("200 OK", json!({"data": data}).to_string())
    }

    fn refusal() -> (&'static str, String) {
        ("400 Bad Request", "maximum context length".into())
    }

    #[test]
    fn a_backend_with_no_api_key_env_refuses_before_it_ever_sends_a_request() {
        let embedder = OpenAiEmbedder::new("https://api.openai.test", "text-embed-3", 1536, None);
        let err = embedder.embed(&["hello"]).expect_err("refused");
        assert!(err.to_string().contains("api_key_env"), "{err}");
    }

    #[test]
    fn an_unset_variable_is_reported_by_name() {
        let embedder = OpenAiEmbedder::new(
            "https://api.openai.test",
            "text-embed-3",
            1536,
            Some("ADI_EMBEDDINGS_TEST_UNSET_KEY".into()),
        );
        let err = embedder.embed(&["hello"]).expect_err("refused");
        assert!(
            err.to_string().contains("ADI_EMBEDDINGS_TEST_UNSET_KEY"),
            "{err}"
        );
    }

    /// Stops at the HTTP call rather than at the key lookup: the `.test` host never resolves, so
    /// an error naming the URL proves the key was found in the store.
    #[test]
    fn a_key_absent_from_the_environment_is_read_from_the_global_secret_of_that_name() {
        let root = tempfile::tempdir().expect("tempdir");
        let secrets = Secrets::with_config(adi_config::Config::with_root(root.path()));
        secrets
            .set(None, "ADI_EMBEDDINGS_TEST_STORED_KEY", "sk-test", None)
            .expect("set");
        let embedder = OpenAiEmbedder::new(
            "https://api.openai.test",
            "text-embed-3",
            1536,
            Some("ADI_EMBEDDINGS_TEST_STORED_KEY".into()),
        )
        .with_secrets(secrets);
        let err = embedder.embed(&["hello"]).expect_err("no such host");
        assert!(err.to_string().contains("/v1/embeddings"), "{err}");
    }

    /// One symbol with a very long doc comment would otherwise keep its file out of an index on
    /// every run.
    #[test]
    fn a_text_the_endpoint_refuses_is_sent_again_shorter() {
        let long = "€".repeat(3_000);
        let (result, asked) = embed_at(vec![refusal(), vectors(2)], &["short", &long]);
        assert_eq!(result.expect("embed"), 2);
        assert_eq!(asked, [["short", &long], ["short", &long[..7_998]]]);

        let answers = vec![refusal(), refusal(), refusal(), vectors(1)];
        let (result, asked) = embed_at(answers, &[&"x".repeat(3_000)]);
        assert_eq!(result.expect("embed"), 1);
        let lengths: Vec<usize> = asked.iter().map(|texts| texts[0].len()).collect();
        assert_eq!(lengths, [3_000, 2_000, 1_000, 500]);
    }

    #[test]
    fn a_text_refused_at_any_length_is_reported_as_refused() {
        for (text, requests) in [("x".repeat(500), 1), ("x".repeat(9_000), 6)] {
            let (result, asked) = embed_at(vec![refusal(); requests], &[&text]);
            let err = result.expect_err("refused");
            assert!(matches!(err, EmbedError::Refused(_)), "{err:?}");
            assert!(err.to_string().contains("maximum context length"), "{err}");
            assert_eq!(asked.len(), requests);
        }
    }

    /// The text would be embedded in part only, over an error that says nothing about it.
    #[test]
    fn a_text_is_not_shortened_over_a_failure_that_may_pass() {
        for status in [
            "401 Unauthorized",
            "429 Too Many Requests",
            "503 Service Unavailable",
        ] {
            let answers = vec![(status, String::new()), vectors(1)];
            let (result, asked) = embed_at(answers, &[&"x".repeat(9_000)]);
            let err = result.expect_err("failed");
            assert!(matches!(err, EmbedError::Embedding(_)), "{err:?}");
            assert!(err.to_string().contains(status), "{err}");
            assert_eq!(asked.len(), 1);
        }
    }
}
