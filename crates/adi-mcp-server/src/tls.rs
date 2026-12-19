//! `wss://` TLS connector for the outbound `mcp-router` WebSocket using `tokio-rustls` +
//! `webpki-roots` (matching `adi-channels/src/tls.rs` — zero system OpenSSL or C toolchain).

use std::sync::{Arc, OnceLock};

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

use crate::error::{Error, Result};

fn ensure_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Whether `url` uses TLS (`wss://` or `https://`).
#[must_use]
pub(crate) fn wants_tls(url: &str) -> bool {
    let scheme = url.split_once("://").map_or("", |(s, _)| s);
    scheme.eq_ignore_ascii_case("wss") || scheme.eq_ignore_ascii_case("https")
}

fn default_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            ensure_provider();
            let roots = RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            };
            Arc::new(
                ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth(),
            )
        })
        .clone()
}

/// Wrap `stream` in TLS verified against `host`.
///
/// # Errors
/// Returns [`Error::Protocol`] if `host` is invalid or the TLS handshake fails.
pub(crate) async fn connect(stream: TcpStream, host: &str) -> Result<TlsStream<TcpStream>> {
    let name = ServerName::try_from(host.to_string())
        .map_err(|_| Error::Protocol(format!("{host} is not a valid TLS server name")))?;
    Ok(TlsConnector::from(default_config())
        .connect(name, stream)
        .await?)
}
