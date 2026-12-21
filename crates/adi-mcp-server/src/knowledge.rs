//! Knowledge base client abstraction.
//!
//! `adi-app` keeps local embedding weights (~300 MB) resident inside its process-wide
//! `KnowledgeStore`. Calling `adi-app`'s loopback `/api/knowledge/*` API (resolved via the
//! `app`/`http` ports-manager lease) reuses those resident weights instead of loading a second
//! copy inside `adi-mcpd`.

use std::fmt::Debug;
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{Value, json};

use crate::error::{Error, Result};
use crate::service;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Abstract knowledge backend so `McpServer` can call `adi-app` in production and an in-memory
/// stub in unit tests.
pub trait KnowledgeClient: Send + Sync + Debug {
    /// List knowledge bases (returns the JSON array of base objects).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] when the knowledge service is unreachable or rejects the call.
    fn list_bases(&self) -> Result<Vec<Value>>;

    /// List notes in a single knowledge base, newest first.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] or [`Error::NotFound`].
    fn list_notes(
        &self,
        base: &str,
        tags: Option<&[String]>,
        limit: Option<usize>,
    ) -> Result<Value>;

    /// Search notes semantically (or by substring when `text_only` is true) across `bases`.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] on transport or API failures.
    fn search(&self, query: &str, bases: &[String], limit: usize, text_only: bool)
    -> Result<Value>;

    /// Fetch a single note in full.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] or [`Error::NotFound`].
    fn get_note(&self, base: &str, id: &str) -> Result<Value>;

    /// Add a note to `base`.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] on transport or API failures.
    fn add_note(
        &self,
        base: &str,
        title: &str,
        body: &str,
        tags: &[String],
        source: Option<&str>,
    ) -> Result<Value>;

    /// Edit an existing note in `base`.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] on transport or API failures.
    fn edit_note(
        &self,
        base: &str,
        id: &str,
        title: Option<&str>,
        body: Option<&str>,
        tags: Option<&[String]>,
        source: Option<&str>,
    ) -> Result<Value>;
}

/// Knowledge client that calls `adi-app`'s `/api/knowledge/*` endpoints over loopback HTTP.
#[derive(Debug, Clone)]
pub struct AppKnowledgeClient {
    transport_url: Option<String>,
    app_host: String,
}

impl Default for AppKnowledgeClient {
    fn default() -> Self {
        Self::new()
    }
}

impl AppKnowledgeClient {
    /// Target the current ADI installation's `adi-app` loopback port (read dynamically from the
    /// `app`/`http` ports-manager lease, or `ADI_APP_URL` if set).
    #[must_use]
    pub fn new() -> Self {
        Self {
            transport_url: None,
            app_host: service::app_host(),
        }
    }

    /// Target an explicit transport URL and `Host` header (useful for tests or custom setups).
    #[must_use]
    pub fn with_endpoint(transport_url: impl Into<String>, app_host: impl Into<String>) -> Self {
        Self {
            transport_url: Some(transport_url.into()),
            app_host: app_host.into(),
        }
    }

    fn resolved_transport_url(&self) -> String {
        self.transport_url
            .clone()
            .unwrap_or_else(service::app_transport_url)
    }

    fn http_client() -> Result<&'static reqwest::blocking::Client> {
        static CLIENT: OnceLock<std::result::Result<reqwest::blocking::Client, String>> =
            OnceLock::new();
        let res = CLIENT.get_or_init(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
            reqwest::blocking::Client::builder()
                .no_proxy()
                .connect_timeout(CONNECT_TIMEOUT)
                .timeout(REQUEST_TIMEOUT)
                .build()
                .map_err(|e| e.to_string())
        });
        res.as_ref().map_err(|e| Error::Upstream(e.clone()))
    }

    fn request(&self, method: reqwest::Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let client = Self::http_client()?;
        let base_url = self.resolved_transport_url();
        let url = format!("{}{}", base_url.trim_end_matches('/'), path);
        let mut req = client
            .request(method, &url)
            .header(reqwest::header::HOST, &self.app_host);
        if let Some(payload) = body {
            req = req.json(payload);
        }
        let resp = req
            .send()
            .map_err(|e| Error::Upstream(format!("calling {} at {url}: {e}", self.app_host)))?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| Error::Upstream(format!("reading response from {path}: {e}")))?;
        if status.as_u16() == 404 {
            return Err(Error::NotFound(text));
        }
        if !status.is_success() {
            return Err(Error::Upstream(format!("{path} returned {status}: {text}")));
        }
        serde_json::from_str(&text)
            .map_err(|e| Error::Upstream(format!("invalid JSON from {path}: {e}")))
    }
}

impl KnowledgeClient for AppKnowledgeClient {
    fn list_bases(&self) -> Result<Vec<Value>> {
        let state = self.request(reqwest::Method::GET, "/api/knowledge", None)?;
        Ok(state
            .get("bases")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default())
    }

    fn list_notes(
        &self,
        base: &str,
        tags: Option<&[String]>,
        limit: Option<usize>,
    ) -> Result<Value> {
        self.request(
            reqwest::Method::POST,
            "/api/knowledge/notes",
            Some(&json!({
                "base": base,
                "tags": tags.unwrap_or(&[]),
                "limit": limit,
            })),
        )
    }

    fn search(
        &self,
        query: &str,
        bases: &[String],
        limit: usize,
        text_only: bool,
    ) -> Result<Value> {
        self.request(
            reqwest::Method::POST,
            "/api/knowledge/search",
            Some(&json!({
                "query": query,
                "bases": bases,
                "limit": limit,
                "text": text_only,
            })),
        )
    }

    fn get_note(&self, base: &str, id: &str) -> Result<Value> {
        self.request(
            reqwest::Method::POST,
            "/api/knowledge/note/get",
            Some(&json!({
                "base": base,
                "id": id,
            })),
        )
    }

    fn add_note(
        &self,
        base: &str,
        title: &str,
        body: &str,
        tags: &[String],
        source: Option<&str>,
    ) -> Result<Value> {
        self.request(
            reqwest::Method::POST,
            "/api/knowledge/note/add",
            Some(&json!({
                "base": base,
                "title": title,
                "body": body,
                "tags": tags,
                "source": source,
            })),
        )
    }

    fn edit_note(
        &self,
        base: &str,
        id: &str,
        title: Option<&str>,
        body: Option<&str>,
        tags: Option<&[String]>,
        source: Option<&str>,
    ) -> Result<Value> {
        self.request(
            reqwest::Method::POST,
            "/api/knowledge/note/edit",
            Some(&json!({
                "base": base,
                "id": id,
                "title": title,
                "body": body,
                "tags": tags,
                "source": source,
            })),
        )
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    use super::*;

    #[test]
    fn app_transport_url_does_not_target_hive_supervisor() {
        let app_url = service::app_transport_url();
        let hive_url = service::transport_url();
        assert_ne!(
            app_url, hive_url,
            "adi-app is not served by the user Hive supervisor"
        );
    }

    #[test]
    fn app_knowledge_client_sends_host_header_and_parses_bases() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).expect("read request");
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = r#"{"bases":[{"id":"project:adi/practices","notes":12}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).expect("write response");
            req
        });

        let client = AppKnowledgeClient::with_endpoint(format!("http://{addr}"), "app.adi");
        let bases = client.list_bases().expect("list_bases");
        assert_eq!(bases.len(), 1);
        assert_eq!(
            bases[0].get("id").and_then(Value::as_str),
            Some("project:adi/practices")
        );
        assert_eq!(bases[0].get("notes").and_then(Value::as_u64), Some(12));

        let raw_req = handle.join().expect("server thread");
        let lower = raw_req.to_ascii_lowercase();
        assert!(raw_req.starts_with("GET /api/knowledge HTTP/1.1"));
        assert!(lower.contains("host: app.adi\r\n"), "raw req: {raw_req}");
    }
}
